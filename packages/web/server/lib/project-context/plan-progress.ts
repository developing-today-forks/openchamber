import type fsPromisesModule from 'node:fs/promises';
import fs from 'node:fs';
import { PLAN_FILE_MAX_BYTES, readPlanHandle, withPlanFile, type PlanFiles } from './plan-file.js';

export interface PlanProgress {
  done: number;
  total: number;
}

interface PlanSummary {
  title: string;
  progress: PlanProgress | null;
  mtimeMs: number;
  // Set when the plan is past the read cap: listed, but not read.
  tooLarge?: boolean;
}

// The read side of fs/promises this module uses; open is optional so a test
// double with readFile alone still reads (unbounded beyond the size check).
type BoundedReadFs = Pick<typeof fsPromisesModule, 'stat' | 'readFile'> & Partial<Pick<typeof fsPromisesModule, 'open'>>;

interface PlanSummaryCacheDependencies {
  fsPromises: PlanFiles;
  parseTitle: (raw: string) => string;
}

const STEPS_HEADING = /^##\s+steps\s*$/i;
const SECTION_END = /^#{1,2}\s/;
const CHECKLIST_ITEM = /^\s*[-*+]\s+\[([ xX])\]\s/;

/** The shared plan-file limit also bounds legacy read callers. */
export const PLAN_FILE_READ_MAX_BYTES = PLAN_FILE_MAX_BYTES;

/**
 * Read a file as UTF-8 reading at most `maxBytes + 1` bytes from one open
 * handle, so a file that grows after its `stat` can never be buffered
 * whole. Returns the text, or null when the file holds more than
 * `maxBytes` bytes at read time. Falls back to a plain read when the
 * injected fs has no `open` (test doubles); the fallback still refuses an
 * over-cap result, it just cannot bound the transient buffer.
 *
 * The open carries O_NONBLOCK on POSIX and the entry is judged a regular
 * file from the opened handle — the bound-and-judge contract of
 * lib/shared/bounded-file-read.js — so a FIFO at a plan path is refused
 * promptly (error code BOUNDED_FILE_NOT_REGULAR) instead of blocking at
 * open forever. A handle with no `stat` (a test double) cannot be judged
 * and is read as before.
 */

// O_NONBLOCK keeps open() itself from blocking on a FIFO with no writer
// before the handle stat can reject it as non-regular.
const PLAN_READ_OPEN_FLAGS = process.platform === 'win32'
  ? 'r'
  : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
export const readBoundedUtf8 = async (fsPromises: BoundedReadFs, filePath: string, maxBytes: number) => {
  if (!fsPromises.open) {
    const raw = await fsPromises.readFile(filePath, 'utf8');
    return Buffer.byteLength(raw, 'utf8') > maxBytes ? null : raw;
  }
  const handle = await fsPromises.open(filePath, PLAN_READ_OPEN_FLAGS);
  try {
    const stat = await handle.stat();
    if (stat && !stat.isFile()) {
      throw Object.assign(new Error(`plan file is not a regular file: ${filePath}`), { code: 'BOUNDED_FILE_NOT_REGULAR' });
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset > maxBytes ? null : buffer.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
};

export const parsePlanProgress = (raw: string): PlanProgress | null => {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((line) => STEPS_HEADING.test(line));
  if (start === -1) return null;
  let done = 0;
  let total = 0;
  for (const line of lines.slice(start + 1)) {
    if (SECTION_END.test(line)) break;
    const item = line.match(CHECKLIST_ITEM);
    if (!item) continue;
    total += 1;
    if (item[1] !== ' ') done += 1;
  }
  return total === 0 ? null : { done, total };
};

/**
 * Most plan summaries the cache holds at once.
 *
 * The cache is one server-lifetime instance shared by every project, and the
 * list flow only ever queries paths a listing just returned, so an entry for
 * a deleted or renamed plan is never queried again and nothing else would
 * ever remove it. The cap matches the sibling plan-metrics cache: past it,
 * the least recently used entry goes first, which is exactly the orphaned
 * entries - live plans are re-listed (and so refreshed) constantly.
 */
export const PLAN_SUMMARY_CACHE_MAX_ENTRIES = 500;


export const createPlanSummaryCache = ({ fsPromises, parseTitle }: PlanSummaryCacheDependencies) => {
  type Entry = { mtimeNs: bigint; size: bigint; dev: bigint; ino: bigint; summary: PlanSummary };
  const entries = new Map<string, Entry>();

  /** Remember one entry, evicting least recently used entries past the cap. */
  const remember = (filePath: string, entry: Entry) => {
    entries.delete(filePath);
    while (entries.size >= PLAN_SUMMARY_CACHE_MAX_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    entries.set(filePath, entry);
  };

  const summaryOf = async (filePath: string): Promise<PlanSummary | null> => {
    const summary = await withPlanFile(fsPromises, filePath, 'read', async (handle, { mtimeNs, size, dev, ino }) => {
      const cached = entries.get(filePath);
      if (cached && cached.mtimeNs === mtimeNs && cached.size === size && cached.dev === dev && cached.ino === ino) {
        // Re-listing a live plan refreshes its recency at the shared cache cap.
        entries.delete(filePath);
        entries.set(filePath, cached);
        return cached.summary;
      }
      const mtimeMs = Number(mtimeNs / 1_000_000n);
      const { text, complete } = await readPlanHandle(handle);
      const read = { title: parseTitle(text), progress: complete ? parsePlanProgress(text) : null, mtimeMs, ...(!complete && { tooLarge: true }) };
      remember(filePath, { mtimeNs, size, dev, ino, summary: read });
      return read;
    });
    if (!summary) entries.delete(filePath);
    return summary;
  };

  return { summaryOf };
};
