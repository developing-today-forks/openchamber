import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameSyncWithRetry } from '../shared/atomic-rename.js';
import { readBoundedFileSync } from '../shared/bounded-file-read.js';
import { z } from 'zod';
import type { JsonValue } from '../shared/json-values.js';
import { openChamberDataDir } from '../shared/data-dir.js';

const VERSION = 1;
const FILE_NAME = 'skills-installed-sources.json';

// Generous cap for the bounded reads below (#1627): legitimate provenance
// is a few small fields per install, so even thousands of recorded installs
// fit in a fraction of this; anything larger is not a file these readers
// can trust.
export const INSTALLED_SOURCES_MAX_BYTES = 8 * 1024 * 1024;

export interface InstalledSourceEntry {
  skillName: string;
  skillDir: string;
  sourceId: string;
  scope?: unknown;
  source?: unknown;
  sourceRef?: unknown;
  commit?: string;
  installationId?: string;
  directory?: string | undefined;
  contentDigest?: string;
}

const isInstalledSourceEntry = (value: unknown): value is InstalledSourceEntry =>
  value !== null && typeof value === 'object'
    && 'skillName' in value && typeof value.skillName === 'string' && Boolean(value.skillName.trim())
    && 'sourceId' in value && typeof value.sourceId === 'string' && Boolean(value.sourceId.trim())
    && 'skillDir' in value && typeof value.skillDir === 'string' && Boolean(value.skillDir.trim());


const installedSourcesPath = () => path.join(openChamberDataDir(), FILE_NAME);

const entryKey = (entry: InstalledSourceEntry) => JSON.stringify([entry.sourceId, entry.skillDir, entry.scope, entry.source, entry.directory]);

// The provenance file: this format's version and a list; entries are judged one by one below.
const installedSourcesFileSchema = z.object({ version: z.literal(VERSION), entries: z.array(z.unknown()) });

const malformedFileError = (target: string) => {
  // No parse error is attached: the refusal is about the file's state, and
  // callers log this message as-is.
  return Object.assign(new Error(
    `${target} is malformed. Fix or move it before saving; refusing to overwrite it.`,
  ), { code: 'MALFORMED' });
};

/**
 * All recorded installs keyed by skill name.
 *
 * Without `strict`, a missing or malformed file is "no provenance", never an
 * error: the badge falls back to name matching rather than losing its state
 * because one write was interrupted.
 *
 * Write paths read `strict` (#936, following the #907 Linear pattern): only a
 * missing file reads as empty. A malformed, over-cap or non-regular file, or an
 * entry without its identity, throws MALFORMED, and any other read failure
 * propagates, so a writer never seeds its merge from contents it could not see
 * and the file is preserved byte-identical for the user to fix or move.
 */
export const readInstalledSources = (target = installedSourcesPath(), strict = false) => {
  const byName = new Map<string, InstalledSourceEntry[]>();
  const refuse = () => {
    if (strict) throw malformedFileError(target);
    return new Map<string, InstalledSourceEntry[]>();
  };
  // Bounded read (#1627): an oversized file is refused after at most cap + 1
  // bytes, and a FIFO is refused from the opened handle instead of freezing
  // this synchronous read (and the server event loop with it).
  let result;
  try {
    result = readBoundedFileSync(target, INSTALLED_SOURCES_MAX_BYTES);
  } catch (error) {
    if (strict) throw error;
    return byName;
  }
  if (!result.ok) return result.reason === 'missing' ? byName : refuse();
  let payload: JsonValue;
  try {
    payload = JSON.parse(result.buffer.toString('utf8'));
  } catch {
    return refuse();
  }
  const file = installedSourcesFileSchema.safeParse(payload);
  if (!file.success) return refuse();
  for (const entry of file.data.entries) {
    if (!isInstalledSourceEntry(entry)) {
      if (strict) throw malformedFileError(target);
      continue;
    }
    const skillName = entry.skillName.trim();
    const list = byName.get(skillName) ?? [];
    list.push(entry);
    byName.set(skillName, list);
  }
  return byName;
};

/**
 * Records provenance for freshly installed skills. Dedupes on source, repo
 * subpath and scope so a reinstall refreshes nothing and a second source for
 * the same name adds its own entry. Refuses (throws MALFORMED) rather than
 * overwrite a malformed provenance file.
 */
export const appendInstalledSources = (entries: InstalledSourceEntry[], target = installedSourcesPath()) => {
  const valid = (Array.isArray(entries) ? entries : []).filter(isInstalledSourceEntry);
  if (valid.length === 0) return;

  const existing = readInstalledSources(target, true);
  const byName = new Map<string, InstalledSourceEntry[]>();
  for (const [name, list] of existing) byName.set(name, [...list]);

  for (const entry of valid) {
    const list = byName.get(entry.skillName) ?? [];
    const index = list.findIndex((held) => entryKey(held) === entryKey(entry)
      || (entry.commit && held.scope === entry.scope && held.source === entry.source
        && (entry.scope === 'user' || (entry.directory && held.directory === entry.directory))));
    if (index < 0) list.push(entry);
    else if (entry.commit) list[index] = entry;
    byName.set(entry.skillName, list);
  }

  writeEntries(target, [...byName.values()].flat());
};

/**
 * Forgets the recorded installs of a deleted skill, so a later install from
 * another source is not narrowed by a stale entry. Without entries the name
 * falls back to the plain name match. Refuses (throws MALFORMED) rather than
 * silently no-op or overwrite when the provenance file is malformed.
 */
export const removeInstalledSources = (skillName: string, target = installedSourcesPath(), keep?: (entry: InstalledSourceEntry) => boolean) => {
  const existing = readInstalledSources(target, true);
  const entries = existing.get(skillName);
  if (!entries) return;
  const kept = keep ? entries.filter(keep) : [];
  if (kept.length) existing.set(skillName, kept);
  else existing.delete(skillName);
  writeEntries(target, [...existing.values()].flat());
};

const writeEntries = (target: string, entries: InstalledSourceEntry[]) => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, entries }, null, 2), { mode: 0o600 });
    renameSyncWithRetry((from, to) => fs.renameSync(from, to), tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
};

export const isInstalledFromSource = <Directory>(provenanceByName: Map<string, InstalledSourceEntry[]>, skillName: string, sourceId: string, skillDir: Directory) => {
  const provenance = provenanceByName.get(skillName);
  return !provenance || provenance.length === 0
    || provenance.some((entry) => entry.sourceId === sourceId && entry.skillDir === skillDir);
};
