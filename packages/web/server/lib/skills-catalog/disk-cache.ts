import { randomBytes } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { renameSyncWithRetry } from '../shared/atomic-rename.js';
import { readBoundedFileSync } from '../shared/bounded-file-read.js';
import { openChamberDataDir } from '../shared/data-dir.js';

// Generous cap for the bounded read below (#1627): a persisted scan cache
// holds at most MAX_CACHED_SCANS scan values (~57 KB each, cache.js) and
// the github-meta cache is smaller still, so legitimate cache files fit
// in a fraction of this.
export const DISK_CACHE_MAX_BYTES = 32 * 1024 * 1024;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface PersistedCacheEntry {
  expiresAt: number;
  value: object;
}

export const isPersistedCacheEntry = (value: unknown): value is PersistedCacheEntry =>
  value !== null && typeof value === 'object'
    && 'expiresAt' in value && typeof value.expiresAt === 'number'
    && 'value' in value && value.value !== null && typeof value.value === 'object';

const isDiskCache = (value: JsonValue): value is Record<string, JsonValue> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const readJsonFile = (filePath: string) => {
  // Bounded read (#1627): missing, malformed, over-cap and non-regular
  // files all answer null, exactly as an unreadable file did before —
  // but an oversized file is refused after at most cap + 1 bytes, and a
  // FIFO is refused from the opened handle instead of freezing this
  // synchronous read (and the server event loop with it).
  try {
    const result = readBoundedFileSync(filePath, DISK_CACHE_MAX_BYTES);
    if (!result.ok) return null;
    const parsed = JSON.parse(result.buffer.toString('utf8'));
    return isDiskCache(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const readDiskCache = (fileName: string) => {
  try {
    return readJsonFile(path.join(openChamberDataDir(), fileName));
  } catch {
    return null;
  }
};

export const writeDiskCache = (fileName: string, data: Record<string, PersistedCacheEntry>) => {
  const filePath = path.join(openChamberDataDir(), fileName);
  // Create the temp file exclusively ('wx') under an unpredictable name,
  // then rename it over the cache file. A symlink or file planted at the
  // old predictable <file>.<pid>.<timestamp>.tmp path is never followed,
  // renamed or removed: the write either creates a fresh temp file of its
  // own or retries under another name, and only a temp file this call
  // created is renamed or cleaned up (#2761; same planted-symlink class
  // as #2744).
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch {
    return false;
  }
  const body = JSON.stringify(data);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const tempPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tempPath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (error) {
      // SAFETY: error is the throw of the writeFileSync above, a Node
      // ErrnoException whose `code` is a string; the assertion only reads
      // `code`, and anything that is not EEXIST returns false below.
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
      return false;
    }
    try {
      renameSyncWithRetry((from, to) => fs.renameSync(from, to), tempPath, filePath);
      return true;
    } catch {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        return false;
      }
      return false;
    }
  }
  return false;
};

export const createDiskBackedEntries = (fileName: string) => {
  const entries = new Map<string, PersistedCacheEntry>();
  let loaded = false;
  let writeTimer: ReturnType<typeof setTimeout> | null = null;

  return {
    entries,
    load: () => {
      if (loaded) return;
      loaded = true;
      const now = Date.now();
      for (const [key, entry] of Object.entries(readDiskCache(fileName) ?? {})) {
        if (isPersistedCacheEntry(entry) && entry.expiresAt > now) entries.set(key, entry);
      }
    },
    ignoreDisk: () => { loaded = true; },
    scheduleWrite: () => {
      if (writeTimer) return;
      writeTimer = setTimeout(() => {
        writeTimer = null;
        const now = Date.now();
        writeDiskCache(fileName, Object.fromEntries(Array.from(entries).filter(([, entry]) => entry.expiresAt > now)));
      }, 1000);
      writeTimer.unref();
    },
  };
};
