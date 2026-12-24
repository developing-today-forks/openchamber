import crypto from 'node:crypto';
import type fs from 'node:fs/promises';
import type pathModule from 'node:path';
import { z } from 'zod';

import { hasErrorCode } from '../contracts.js';

const FILE_NAME = 'workflow-triggers.json';
const CLAIMS_DIRECTORY = 'workflow-trigger-claims';
const FILE_VERSION = 1;
const CLAIM_RETENTION_MS = 24 * 60 * 60_000;

const lastFireSchema = z.object({
  at: z.number(),
  index: z.number().int().nonnegative(),
  outcome: z.enum(['started', 'skipped', 'failed', 'queued']),
  runId: z.string().optional(),
  reason: z.string().optional(),
});

const entrySchema = z.object({
  key: z.string().min(1),
  directory: z.string().min(1),
  name: z.string().min(1),
  approved: z.string().nullable(),
  lastFire: lastFireSchema.optional(),
  queue: z.array(z.object({
    id: z.string().default(''),
    fingerprint: z.string().default(''),
    index: z.number().int().nonnegative(),
    payload: z.record(z.string(), z.json()),
    at: z.number(),
  })).default([]),
});

const fileSchema = z.object({ version: z.literal(FILE_VERSION), workflows: z.array(z.unknown()) });

export type TriggerEntry = z.infer<typeof entrySchema>;
export type TriggerFire = z.infer<typeof lastFireSchema>;

export const triggerKeyOf = (directory: string, name: string) => crypto.createHash('sha256').update(`${directory}\0${name}`).digest('hex').slice(0, 24);

const hashed = (text: string) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);

export const createTriggerStore = ({ fsPromises, path, dataDir, now = Date.now }: {
  fsPromises: Pick<typeof fs, 'readFile' | 'writeFile' | 'rename' | 'mkdir' | 'readdir' | 'rm'>;
  path: Pick<typeof pathModule, 'join'>;
  dataDir: string;
  now?: () => number;
}) => {
  const filePath = path.join(dataDir, FILE_NAME);
  const claimsPath = path.join(dataDir, CLAIMS_DIRECTORY);
  const lockPath = path.join(dataDir, `${FILE_NAME}.lock`);
  let writes = Promise.resolve();

  // The registry is shared by every server using this data folder, so the
  // read-modify-publish transaction must be serialized across processes,
  // not just within this store instance (#3233). mkdir is the atomic
  // test-and-set; the owner file's timestamp lets a later writer break a
  // lock abandoned by a crashed holder.
  const LOCK_STALE_MS = 30_000;
  const LOCK_WAIT_MS = 30_000;
  const ownerPath = path.join(lockPath, 'owner');
  // The owner file carries the acquisition time and a per-acquisition
  // token (`<since>:<token>`; locks taken before tokens existed carry
  // the bare timestamp). The token lets a holder tell its own lock from
  // a successor's when releasing, and lets a stale-lock claimant verify
  // the owner file it claimed is the stale one it observed.
  let heldToken: string | null = null;
  const parseOwner = (raw: string) => {
    const [stamp, token] = raw.trim().split(':');
    const heldSince = Number(stamp);
    return { heldSince: Number.isFinite(heldSince) ? heldSince : 0, token: token ?? null };
  };

  // Break a stale lock without ever removing a live one (#3271). The
  // old remove-and-retry raced: two waiters could both judge the owner
  // stale, the first re-acquired, and the second's removal then
  // deleted the fresh lock, letting both writers into the transaction.
  // Instead, the stale owner file is claimed by renaming it to a
  // private path — rename is atomic, so exactly one waiter wins — and
  // only that waiter removes the lock directory. If the claimed file
  // is not the stale owner this waiter observed (a fresh holder wrote
  // it in between), it is put back untouched.
  const reclaimStaleLock = async (observedRaw: string) => {
    const claimed = `${lockPath}.reclaim-${process.pid}-${crypto.randomUUID()}`;
    try {
      await fsPromises.rename(ownerPath, claimed);
    } catch {
      return;
    }
    const claimedRaw = await fsPromises.readFile(claimed, 'utf8').catch(() => '');
    if (claimedRaw !== observedRaw) {
      await fsPromises.rename(claimed, ownerPath).catch(async () => {
        await fsPromises.rm(claimed, { force: true }).catch(() => undefined);
      });
      return;
    }
    await fsPromises.rm(claimed, { force: true }).catch(() => undefined);
    await fsPromises.rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
  };

  const acquireLock = async () => {
    await fsPromises.mkdir(dataDir, { recursive: true });
    const deadline = now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await fsPromises.mkdir(lockPath);
        heldToken = crypto.randomUUID();
        await fsPromises.writeFile(ownerPath, `${now()}:${heldToken}`, { encoding: 'utf8', mode: 0o600 }).catch(() => undefined);
        return;
      } catch (error) {
        if (!hasErrorCode(error) || error.code !== 'EEXIST') throw error;
      }
      const observedRaw = await fsPromises.readFile(ownerPath, 'utf8').catch(() => '0');
      const { heldSince } = parseOwner(observedRaw);
      if (heldSince > 0 && now() - heldSince > LOCK_STALE_MS) {
        await reclaimStaleLock(observedRaw);
        continue;
      }
      if (now() >= deadline) throw new Error('[workflow-triggers] timed out waiting for the trigger-store lock');
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };
  const releaseLock = async () => {
    // Remove only the lock this store acquired: if it went stale while
    // held and a successor broke it and re-acquired, the directory now
    // belongs to the successor and must survive our release (#3271).
    if (heldToken !== null) {
      const { token } = parseOwner(await fsPromises.readFile(ownerPath, 'utf8').catch(() => ''));
      const tokenHeld = heldToken;
      heldToken = null;
      if (token !== tokenHeld) return;
    }
    await fsPromises.rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
  };

  const read = async () => {
    const entries = new Map<string, TriggerEntry>();
    let raw;
    try {
      raw = await fsPromises.readFile(filePath, 'utf8');
    } catch (error) {
      if (hasErrorCode(error) && error.code === 'ENOENT') return entries;
      throw error;
    }
    let stored;
    try {
      stored = fileSchema.safeParse(JSON.parse(raw)).data;
    } catch {
      stored = undefined;
    }
    if (!stored) {
      const aside = `${filePath}.corrupt-${now()}`;
      await fsPromises.rename(filePath, aside).catch(() => undefined);
      console.warn(`[workflow-triggers] ${FILE_NAME} was unreadable and moved to ${aside}`);
      return entries;
    }
    for (const value of stored.workflows) {
      const entry = entrySchema.safeParse(value);
      if (entry.success) entries.set(entry.data.key, entry.data);
    }
    return entries;
  };

  const update = (fallback: TriggerEntry, change: (entry: TriggerEntry) => void) => {
    const write = writes.then(async () => {
      await acquireLock();
      try {
        const entries = await read();
        const entry = entries.get(fallback.key) ?? { ...fallback };
        change(entry);
        entries.set(entry.key, entry);
        await fsPromises.mkdir(dataDir, { recursive: true });
        const contents = JSON.stringify({ version: FILE_VERSION, workflows: [...entries.values()] });
        // Stage under an unpredictable name created exclusively ('wx') so a
        // planted symlink at a guessed temp path is never followed and the
        // registry is never replaced by that symlink. A collision retries
        // with a fresh name; other failures remove only our own temp.
        for (let attempt = 0; ; attempt += 1) {
          const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
          try {
            await fsPromises.writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          } catch (error) {
            if (hasErrorCode(error) && error.code === 'EEXIST' && attempt < 4) continue;
            throw error;
          }
          try {
            await fsPromises.rename(temporary, filePath);
          } catch (error) {
            await fsPromises.rm(temporary, { force: true }).catch(() => undefined);
            throw error;
          }
          break;
        }
        return entry;
      } finally {
        await releaseLock();
      }
    });
    writes = write.then(() => undefined, (error) => console.warn('[workflow-triggers] could not save:', error instanceof Error ? error.message : error));
    return write;
  };

  const get = async (key: string) => (await writes.then(read)).get(key) ?? null;

  const list = async () => [...(await writes.then(read)).values()];

  const claim = async (slot: string, occurrence: string) => {
    const prefix = `${hashed(slot)}-`;
    const file = `${prefix}${hashed(occurrence)}`;
    await fsPromises.mkdir(claimsPath, { recursive: true, mode: 0o700 });
    try {
      await fsPromises.writeFile(path.join(claimsPath, file), String(now()), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (hasErrorCode(error) && error.code === 'EEXIST') return false;
      throw error;
    }
    const names = await fsPromises.readdir(claimsPath).catch(() => []);
    await Promise.all(names.filter((name) => name.startsWith(prefix) && name !== file).map(async (name) => {
      const claimedAt = Number(await fsPromises.readFile(path.join(claimsPath, name), 'utf8').catch(() => '0'));
      if (now() - claimedAt > CLAIM_RETENTION_MS) await fsPromises.rm(path.join(claimsPath, name), { force: true }).catch(() => undefined);
    }));
    return true;
  };

  const unclaim = (slot: string, occurrence: string) => fsPromises.rm(path.join(claimsPath, `${hashed(slot)}-${hashed(occurrence)}`), { force: true });

  return { update, get, list, claim, unclaim };
};

export type TriggerStore = ReturnType<typeof createTriggerStore>;
