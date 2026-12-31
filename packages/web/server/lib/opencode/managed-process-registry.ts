
import { randomBytes, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { renameWithRetry } from '../shared/atomic-rename.js';
import { readBoundedFile, readBoundedFileSync } from '../shared/bounded-file-read.js';
import os from 'node:os';
import path from 'node:path';
import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { errorCodeOf, isString } from '../shared/object-guards.js';
import type {} from './dependency-options.js';
import { linuxManagedProcessRecovery } from './linux-managed-process.js';
import { createDarwinManagedProcessRecovery } from './darwin-managed-process.js';
import { isManagedInstanceId } from './instance-dir.js';
import { captureWindowsLaunch, reapWindowsLaunch, windowsLaunchProofSchema } from './windows-process-identity.js';
import type { ProcessEnvironment } from '../environment/variables.js';

const defaultExecFileAsync = promisify(execFile);
type SpawnedChild = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>;

export interface ManagedProcessRegistration {
  pid?: number | undefined;
  child?: SpawnedChild;
  ownerPid?: number;
  port?: number | null;
  binary?: unknown;
  runtime?: unknown;
  launchFingerprint?: string | null;
  appVersion?: string | undefined;
  instanceId?: string | undefined;
  callbackUrl?: string | undefined;
  darwinLease?: boolean;
  darwinDirect?: boolean;
}

export interface ReapOptions {
  log?: ((message: string) => void) | undefined;
  signal?: AbortSignal;
}

export interface StoredProcessEntry {
  pid: number;
  scope?: unknown;
  ownerPid?: unknown;
  port?: unknown;
  identity?: unknown;
  ownerIdentity?: unknown;
  startedAt?: unknown;
  launchId?: unknown;
  binary?: unknown;
  launchFingerprint?: unknown;
  appVersion?: unknown;
  instanceId?: unknown;
  callbackUrl?: unknown;
  darwinLease?: unknown;
  darwinDirect?: unknown;
}

export interface ManagedProcessCandidate {
  pid: number;
  port: number;
  launchFingerprint: string;
  appVersion: string | undefined;
  instanceId: string | undefined;
}

export type ManagedProcessRecovery = {
  readWorker: (pid: number, port: number, cwd: string, bindHost: string, binary: string) => Promise<{ env: ProcessEnvironment; origin: string } | null>;
  withLock: <T>(directory: string, run: () => Promise<T>) => Promise<T>;
} & (
  | { platform: 'linux'; readIdentity: (pid: number) => ProcessBirth | null }
  | { platform: 'darwin'; readIdentity: (pid: number) => Promise<ProcessBirth | null> }
);

interface ProcessBirth {
  id: string;
  exited: boolean;
}

const matchesBirth = (birth: ProcessBirth | null, identity: string) => birth?.id === identity && !birth.exited;

const hasFields = (value: unknown): value is { pid?: unknown; code?: unknown; message?: unknown } => value != null;
const isInteger = (value: unknown): value is number => Number.isInteger(value);
const isProcessPid = (value: unknown): value is number => isInteger(value) && value > 1 && value <= 0x7fffffff;
const isStoredEntry = (value: unknown): value is StoredProcessEntry => Boolean(value) && hasFields(value) && isProcessPid(value.pid);
const launchIdSchema = z.uuid();
const missingFileSchema = z.object({ code: z.literal('ENOENT') });
const launchRecordName = (entry: StoredProcessEntry) => {
  const suffix = launchIdSchema.safeParse(entry.launchId).data ?? Date.parse(String(entry.startedAt));
  return `${entry.pid}-${suffix}.json`;
};

const resolveRegistryDir = () => {
  const override = process.env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY;
  if (override && override.trim()) return override.trim();
  return path.join(os.homedir(), '.config', 'openchamber', 'managed-opencode');
};

// Entries are small fixed-shape records (pid, ownerPid, port, binary path,
// runtime, timestamp); claim files hold one pid integer. Both are read
// through the shared bounded reader (#1736) under caps sized for those
// shapes, so a FIFO or a grown file at a registry path is refused promptly
// to the existing safe defaults instead of freezing the sync launch
// decision, wedging the async reaper, or being buffered whole.
const MANAGED_PROCESS_ENTRY_MAX_BYTES = 64 * 1024;
const MANAGED_PROCESS_CLAIM_MAX_BYTES = 1024;

const readBoundedTextSync = (filePath: string, maxBytes: number) => {
  const result = readBoundedFileSync(filePath, maxBytes);
  if (!result.ok) return null;
  return result.buffer.toString('utf8');
};

// A scoped registry names each launch `<pid>-<launch>.json`; legacy and
// recovery records are `<pid>.json`.
const recordNamePattern = (pid: number) => new RegExp(`^${pid}(?:-[0-9a-f-]+)?\\.json$`);

/**
 * The OpenChamber process that registered OpenCode `pid`, or null when the
 * registry has no readable entry for it. The latest registration wins.
 * Synchronous, for the launch decision.
 */
export const readManagedProcessOwner = (pid: number, directory = resolveRegistryDir()): number | null => {
  if (!Number.isInteger(pid)) return null;
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return null;
  }
  const pattern = recordNamePattern(pid);
  let owner: number | null = null;
  let newest = Number.NEGATIVE_INFINITY;
  for (const name of names) {
    if (!pattern.test(name)) continue;
    try {
      const raw = readBoundedTextSync(path.join(directory, name), MANAGED_PROCESS_ENTRY_MAX_BYTES);
      if (raw === null) continue;
      const entry = JSON.parse(raw);
      if (!Number.isInteger(entry?.ownerPid)) continue;
      const startedAt = Date.parse(String(entry.startedAt)) || 0;
      if (startedAt <= newest) continue;
      newest = startedAt;
      owner = entry.ownerPid;
    } catch {
      // An unreadable record names no owner.
    }
  }
  return owner;
};

/**
 * Claims OpenCode `pid` after its registered owner `fromOwner` is gone. Two
 * servers on one data dir can find the same orphan at once; the claim file is
 * named after the owner it is taken from and created exclusively, so only one
 * of them can take it from that owner (the winner then re-registers itself,
 * so the next handover has another name). Returns the server holding the
 * claim: `claimant` when it won or already held it, another pid otherwise, or
 * null when the claim could not be read.
 */
export const claimManagedProcess = (pid: number, fromOwner: number, claimant: number = process.pid, directory = resolveRegistryDir()): number | null => {
  const claimPath = path.join(directory, `${pid}.claim-from-${fromOwner}`);
  const readHolder = (holderPath = claimPath) => {
    try {
      const raw = readBoundedTextSync(holderPath, MANAGED_PROCESS_CLAIM_MAX_BYTES);
      if (raw === null) return null;
      const holder = Number.parseInt(raw.trim(), 10);
      return Number.isInteger(holder) ? holder : null;
    } catch {
      return null;
    }
  };
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(claimPath, String(claimant), { flag: 'wx' });
    return claimant;
  } catch (error) {
    if (errorCodeOf(error) !== 'EEXIST') return null;
  }
  const holder = readHolder();
  if (holder === null || holder === claimant || isPidAlive(holder)) return holder;
  // The recorded holder is gone: its claim has no end of life of its own, so
  // it must not answer ownership questions (or block adoption) forever.
  // Supersede it — but never by blindly removing the file: two servers can
  // read the same dead holder, and the loser's remove would delete the
  // winner's freshly created live claim, letting both adopt the process.
  // Move the file aside instead (rename is atomic, so only one superseder
  // moves it), verify the moved file still names the dead holder, and only
  // then drop it and re-run the exclusive create. A moved file naming
  // anyone else is a live claim caught in the race: put it back untouched
  // and report its holder.
  const asidePath = `${claimPath}.superseding-${claimant}`;
  try {
    renameSync(claimPath, asidePath);
  } catch {
    return readHolder();
  }
  let movedHolder = null;
  try {
    const raw = readBoundedTextSync(asidePath, MANAGED_PROCESS_CLAIM_MAX_BYTES);
    const moved = raw === null ? Number.NaN : Number.parseInt(raw.trim(), 10);
    movedHolder = Number.isInteger(moved) ? moved : null;
  } catch {
    movedHolder = null;
  }
  if (movedHolder !== holder) {
    try {
      renameSync(asidePath, claimPath);
    } catch {
      // The slot was taken while restoring: recreate the displaced claim if
      // it is still the best record available, otherwise leave the winner's.
      try {
        writeFileSync(claimPath, String(movedHolder), { flag: 'wx' });
      } catch {
        // A newer claim owns the slot now; it wins.
      }
    }
    return movedHolder ?? readHolder();
  }
  rmSync(asidePath, { force: true });
  try {
    writeFileSync(claimPath, String(claimant), { flag: 'wx' });
    return claimant;
  } catch (error) {
    if (errorCodeOf(error) !== 'EEXIST') return null;
    return readHolder();
  }
};

const isPidAlive = (pid: number) => {
  if (!isProcessPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(hasFields(error) && error.code === 'ESRCH');
  }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const orphanSweepSignal = (signal?: AbortSignal) => {
  const budget = AbortSignal.timeout(10_000);
  return signal ? AbortSignal.any([signal, budget]) : budget;
};

export async function waitForOrphanSweep<T>(signal: AbortSignal, run: () => Promise<T>, snapshot: () => T | Promise<T>): Promise<T> {
  if (signal.aborted) return snapshot();
  let onAbort: () => void = () => {};
  const interrupted = new Promise<T>((resolve) => {
    onAbort = () => resolve(snapshot());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([run(), interrupted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

// Exported for the managed-servers read (managed-servers.js via
// lifecycle.js), which must make the same identity judgement as the
// reaper before it presents a recorded pid as a live server.
export const commandIdentifiesOurServer = (command: string | undefined, entry: StoredProcessEntry) => {
  if (command === undefined) return false;
  const lower = command.toLowerCase();
  if (!lower.includes('opencode') || !lower.includes('serve')) return false;
  // The port is parsed from the `--port` argument, never substring-matched:
  // a command serving port 50010 must not satisfy a record for port 5001.
  if (Number.isInteger(entry.port)) {
    const portMatch = command.match(/--port(?:=|\s+)(\d+)/);
    if (!portMatch || Number.parseInt(portMatch[1] ?? '', 10) !== entry.port) return false;
  }
  return true;
};

export const createManagedProcessRegistry = ({ directory, fs = fsp, execFileAsync = defaultExecFileAsync, boundedRead = fs === fsp ? readBoundedFile : undefined, recovery, installationScoped = false }: {
  directory?: string;
  fs?: typeof fsp;
  execFileAsync?: typeof defaultExecFileAsync;
  boundedRead?: typeof readBoundedFile | undefined;
  recovery?: ManagedProcessRecovery | undefined;
  installationScoped?: boolean;
} = {}) => {
  const dir = path.resolve(directory ?? resolveRegistryDir());
  let claimInFlight = false;
  let claimToRestore: { previous: StoredProcessEntry; claimed: StoredProcessEntry } | undefined;
  const entryFilePath = (pid: number) => path.join(dir, `${pid}.json`);
  // Async spelling of readBoundedTextSync for the injected-fs seam: a
  // non-ok bounded result (missing / not-regular / too-large) throws a
  // coded error so each caller's existing corrupt-file handling applies.
  // An injected filesystem without a bounded reader is read through its own
  // readFile.
  const readBoundedText = async (filePath: string, maxBytes: number, signal?: AbortSignal) => {
    if (!boundedRead) return String(await fs.readFile(filePath, signal ? { encoding: 'utf8', signal } : 'utf8'));
    const result = await boundedRead(filePath, maxBytes);
    if (!result.ok) {
      throw Object.assign(new Error(result.code ?? 'BOUNDED_FILE_READ_FAILED'), { code: result.code });
    }
    return result.buffer.toString('utf8');
  };
  // Claim files (`<pid>.claim-from-<owner>`, written by claimManagedProcess)
  // are the handover record between servers. They get an end of life here:
  // unregister drops the claimed pid's files, and the reaper sweeps files
  // whose recorded holder is dead.
  const claimFilePattern = /^(\d+)\.claim-from-(\d+)$/;
  const listClaimFiles = async () => {
    let names = [];
    try {
      const listed = await fs.readdir(dir);
      names = Array.isArray(listed) ? listed : [];
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      const match = claimFilePattern.exec(name);
      if (match) {
        out.push({ pid: Number.parseInt(match[1] ?? '', 10), filePath: path.join(dir, name) });
      }
    }
    return out;
  };

  const removeClaimFilesForPid = async (pid: number) => {
    for (const claim of await listClaimFiles()) {
      if (claim.pid !== pid) continue;
      try {
        await fs.rm(claim.filePath, { force: true });
      } catch {
        // Best-effort: a stuck claim file is swept by the reaper later.
      }
    }
  };

  // Bounded-read outcomes that can never succeed on a later sweep: the
  // file is not a regular file, or it is over the claim cap. Every other
  // failure (a vanished file, EACCES/EIO) is transient and keeps the
  // leave-for-a-later-sweep behaviour.
  const PERMANENT_CLAIM_READ_CODES = new Set(['BOUNDED_FILE_NOT_REGULAR', 'BOUNDED_FILE_TOO_LARGE']);

  const sweepDeadHolderClaims = async ({ log, signal }: ReapOptions = {}) => {
    let reapedClaims = 0;
    let unreadableClaims = 0;
    for (const claim of await listClaimFiles()) {
      if (signal?.aborted) break;
      let holder;
      try {
        holder = Number.parseInt((await readBoundedText(claim.filePath, MANAGED_PROCESS_CLAIM_MAX_BYTES)).trim(), 10);
      } catch (error) {
        if (!PERMANENT_CLAIM_READ_CODES.has(String(errorCodeOf(error)))) {
          // Transiently unreadable claim files are left for a later sweep,
          // never guessed at.
          continue;
        }
        unreadableClaims += 1;
        // The claim's content can never be read, so judge it by the pid
        // its filename encodes (#1822): a claim for a dead pid hands over
        // nothing, whatever its unreadable content says. A live filename
        // pid keeps its claim - the content may be a live holder's record
        // in a shape this reader rejects.
        if (isPidAlive(claim.pid)) {
          log?.(`[lifecycle] permanently unreadable claim for live pid ${claim.pid} left in place (${String(errorCodeOf(error))})`);
          continue;
        }
        // Same move-aside caution as the readable path: a claimant may
        // have replaced the unreadable file with a readable claim since
        // the read above. Reap only when the moved file is still
        // permanently unreadable; restore anything else untouched.
        const asidePath = `${claim.filePath}.sweeping-${process.pid}`;
        try {
          await fs.rename(claim.filePath, asidePath);
        } catch {
          continue;
        }
        let stillUnreadable = false;
        try {
          await readBoundedText(asidePath, MANAGED_PROCESS_CLAIM_MAX_BYTES);
        } catch (movedError) {
          stillUnreadable = PERMANENT_CLAIM_READ_CODES.has(String(errorCodeOf(movedError)));
        }
        if (!stillUnreadable || isPidAlive(claim.pid)) {
          try {
            await fs.rename(asidePath, claim.filePath);
          } catch {
            // Slot taken while restoring; the newer claim wins.
            await fs.rm(asidePath, { force: true }).catch(() => {});
          }
          continue;
        }
        await fs.rm(asidePath, { force: true });
        reapedClaims += 1;
        log?.(`[lifecycle] reaped permanently unreadable claim for dead pid ${claim.pid} (${String(errorCodeOf(error))})`);
        continue;
      }
      try {
        if (!Number.isInteger(holder) || isPidAlive(holder)) continue;
        // Same race as claim supersession: a claimant may have replaced the
        // stale file with a live claim since the read above. Move the file
        // aside (atomic), verify the moved file still names the dead
        // holder, and restore it untouched when it does not.
        const asidePath = `${claim.filePath}.sweeping-${process.pid}`;
        await fs.rename(claim.filePath, asidePath);
        let movedHolder = null;
        try {
          const moved = Number.parseInt((await readBoundedText(asidePath, MANAGED_PROCESS_CLAIM_MAX_BYTES)).trim(), 10);
          movedHolder = Number.isInteger(moved) ? moved : null;
        } catch {
          movedHolder = null;
        }
        if (movedHolder !== holder) {
          try {
            await fs.rename(asidePath, claim.filePath);
          } catch {
            // Slot taken while restoring; the newer claim wins.
            await fs.rm(asidePath, { force: true }).catch(() => {});
          }
          continue;
        }
        await fs.rm(asidePath, { force: true });
        reapedClaims += 1;
      } catch {
        // Unreadable claim files are left for a later sweep, never guessed at.
      }
    }
    if (unreadableClaims > 0) {
      log?.(`[lifecycle] claim sweep: ${unreadableClaims} permanently unreadable claim(s) seen, ${reapedClaims} dead-holder claim(s) reaped`);
    }
    return { reapedClaims, unreadableClaims };
  };

  // Legacy unscoped registries and process recovery keep one `<pid>.json`.
  const recordFilePath = (entry: StoredProcessEntry) => recovery || !directory
    ? entryFilePath(entry.pid)
    : path.join(dir, launchRecordName(entry));
  const registered = new Map<number | SpawnedChild, string>();
  const writeEntryFile = async (entry: StoredProcessEntry, signal?: AbortSignal) => {
    const filePath = recordFilePath(entry);
    let tmp = '';
    try {
      signal?.throwIfAborted();
      await fs.mkdir(dir, { recursive: true });
      // The temp file is created exclusively ('wx') under an unpredictable
      // suffix, then renamed over the entry file: a pre-planted symlink at
      // the old pid-only path is never followed (#2769; same
      // planted-symlink class as #2720).
      const payload = JSON.stringify(entry, null, 2);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        tmp = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
        try {
          await fs.writeFile(tmp, payload, { mode: 0o600, flag: 'wx', ...(signal && { signal }) });
        } catch (error) {
          if (errorCodeOf(error) !== 'EEXIST') throw error;
          tmp = '';
          continue;
        }
        signal?.throwIfAborted();
        await renameWithRetry((from, to) => fs.rename(from, to), tmp, filePath);
        return true;
      }
      return false;
    } catch {
      if (tmp) await fs.rm(tmp, { force: true }).catch(() => {});
      return false;
    }
  };

  const listRecordFiles = async (pid: number) => {
    const pattern = recordNamePattern(pid);
    try {
      const names = await fs.readdir(dir);
      return Array.isArray(names) ? names.filter((name) => pattern.test(name)).map((name) => path.join(dir, name)) : [];
    } catch {
      return [];
    }
  };

  const readAllEntries = async ({ signal, pruneInvalid = true, throwOnDirError = false }: { signal?: AbortSignal; pruneInvalid?: boolean; throwOnDirError?: boolean } = {}) => {
    let names = [];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      // A missing registry directory is an empty registry; any other failure
      // is a failed read, and read-only consumers asked to hear about it
      // instead of mistaking it for "no servers".
      if (throwOnDirError && errorCodeOf(error) !== 'ENOENT') throw error;
      return [];
    }
    const out: Array<{ entry: StoredProcessEntry; filePath: string; raw: string }> = [];
    // Only entry-named files are entries. The registry directory is shared:
    // it also holds the managed OpenCode store (store.json, #2423) and the
    // managed log, and those files are not this registry's to prune — an
    // earlier version of this loop deleted store.json at successor
    // bootstrap because it is not a valid entry, which cost the successor
    // the adoption record it was started to inherit.
    for (const name of names.filter((value) => /^\d+(?:-[0-9a-f-]+)?\.json$/.test(value))) {
      if (signal?.aborted) break;
      const filePath = path.join(dir, name);
      try {
        const raw = await readBoundedText(filePath, MANAGED_PROCESS_ENTRY_MAX_BYTES, signal);
        if (signal?.aborted) break;
        const entry: unknown = JSON.parse(raw);
        if (isStoredEntry(entry)) {
          // Legacy unscoped APIs keep their existing records; runtime-scoped
          // registries only consume records from their own directory.
          if ((entry.scope === dir || (!directory && entry.scope === undefined)) && (filePath === entryFilePath(entry.pid) || filePath === recordFilePath(entry))) {
            out.push({ entry, filePath, raw });
          }
        } else if (pruneInvalid) {
          await fs.rm(filePath, { force: true });
        }
      } catch (error) {
        // Corrupt and unreadable-by-shape files are dropped by the reaper; a
        // transient read failure keeps the record, and a read-only read
        // (pruneInvalid false) never deletes another instance's file.
        if (pruneInvalid && (error instanceof SyntaxError || PERMANENT_CLAIM_READ_CODES.has(String(errorCodeOf(error))))) {
          await fs.rm(filePath, { force: true }).catch(() => {});
        }
      }
    }
    return out;
  };

  const readBirth = async (pid: number): Promise<ProcessBirth | null> => {
    return process.platform === 'linux' ? linuxManagedProcessRecovery.readIdentity(pid) : null;
  };

  const registerManagedProcess = async ({ child, pid = child?.pid, ownerPid, port, binary, runtime, launchFingerprint, appVersion, instanceId, callbackUrl, darwinLease, darwinDirect }: ManagedProcessRegistration = {}) => {
    if (!isProcessPid(pid) || (child && child.pid !== pid)) return;
    const owner = isProcessPid(ownerPid) ? ownerPid : process.pid;
    const windowsLaunch = process.platform === 'win32' ? await captureWindowsLaunch(child, pid, owner) : null;
    const birth = recovery ? await recovery.readIdentity(pid) : await readBirth(pid);
    const identity = birth && !birth.exited && (!child || (child.exitCode === null && child.signalCode === null)) ? birth.id : null;
    const entry = {
      pid,
      scope: dir,
      ownerPid: owner,
      port: Number.isInteger(port) ? port : null,
      binary: isString(binary) ? binary : null,
      runtime: isString(runtime) ? runtime : 'web',
      startedAt: new Date().toISOString(),
      ...(!recovery && directory && { launchId: randomUUID() }),
      ...(darwinLease === true && { darwinLease: true }),
      ...(darwinDirect === true && { darwinDirect: true }),
      ...(recovery ? {
        identity: identity ?? undefined,
        ownerIdentity: (await recovery.readIdentity(owner))?.id,
        launchFingerprint,
        appVersion,
        instanceId,
        callbackUrl,
      } : { identity, ...windowsLaunch }),
    };
    if (recovery) {
      await recovery.withLock(dir, () => writeEntryFile(entry));
    } else if (await writeEntryFile(entry)) {
      const filePath = recordFilePath(entry);
      registered.set(child ?? pid, filePath);
      // Without a child this re-registers a running process under a new
      // owner; its older records would still name the previous one.
      if (!child) {
        for (const other of await listRecordFiles(pid)) {
          if (other !== filePath) await fs.rm(other, { force: true }).catch(() => {});
        }
      }
    }
  };

  const removeEntryFile = async (pid: number, filePath = entryFilePath(pid)) => {
    try {
      await fs.rm(filePath, { force: true });
    } catch {
      void 0;
    }
    // The pid is gone from the registry, so its handover claims are over:
    // leaving them would leak a file per handover and let a dead holder
    // keep answering ownership questions for this pid.
    await removeClaimFilesForPid(pid);
  };

  const unregisterManagedProcess = async (pid?: number, child?: SpawnedChild) => {
    if (!isProcessPid(pid)) return;
    if (!recovery) {
      if (child) {
        const filePath = registered.get(child);
        if (!filePath) return;
        registered.delete(child);
        return removeEntryFile(pid, filePath);
      }
      const files = new Set(await listRecordFiles(pid));
      const own = registered.get(pid);
      if (own) files.add(own);
      if (!directory) files.add(entryFilePath(pid));
      registered.delete(pid);
      for (const filePath of files) await fs.rm(filePath, { force: true }).catch(() => {});
      return removeClaimFilesForPid(pid);
    }
    await recovery.withLock(dir, async () => {
      const birth = await recovery.readIdentity(pid);
      if (birth?.exited || !isPidAlive(pid)) {
        await removeEntryFile(pid);
      }
    });
  };

  const readUnixProcInfo = async (pid: number) => {
    try {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'ppid=,pgid=,command='], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
      });
      const line = (stdout || '').trim();
      if (!line) return null;
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      if (!match) return null;
      return { ppid: Number(match[1]), pgid: Number(match[2]), command: match[3] };
    } catch {
      return null;
    }
  };

  const killOrphan = async (pid: number, isAlive: () => boolean | Promise<boolean>, groupLeader = true) => {
    const signalTree = async (signal: NodeJS.Signals) => {
      if (!await isAlive()) return false;
      if (groupLeader) {
        try { process.kill(-pid, signal); } catch { void 0; }
        if (!await isAlive()) return true;
      }
      try { process.kill(pid, signal); } catch { void 0; }
      return true;
    };

    if (!await signalTree('SIGTERM')) return false;
    for (let waited = 0; waited < 1500 && await isAlive(); waited += 150) {
      await sleep(150);
    }
    if (await isAlive()) {
      await signalTree('SIGKILL');
      await sleep(300);
    }
    return true;
  };

  const processEntry = async (entry: StoredProcessEntry, { log, signal }: ReapOptions) => {
    if (!isPidAlive(entry.pid)) return false;

    const ownerGone = isProcessPid(entry.ownerPid) && !isPidAlive(entry.ownerPid);

    if (process.platform === 'darwin' && entry.darwinLease === true && ownerGone) {
      while (!signal?.aborted && isPidAlive(entry.pid)) await sleep(100);
      return false;
    }

    if (process.platform === 'win32') {
      const result = await reapWindowsLaunch(entry.pid, windowsLaunchProofSchema.safeParse(entry).data, signal);
      if (result === 'stopped') {
        log?.(`[lifecycle] reaped orphaned OpenCode pid ${entry.pid}`);
        return true;
      }
      if (result === 'unknown' && ownerGone && !signal?.aborted) {
        log?.(`[lifecycle] left pid ${entry.pid} alone: cannot verify the recorded OpenCode process instance`);
      }
      return false;
    }
    if (process.platform !== 'linux') {
      if (ownerGone) log?.(`[lifecycle] left pid ${entry.pid} alone: cannot verify the recorded OpenCode process instance${isInteger(entry.port) ? ` on port ${entry.port}` : ''}`);
      return false;
    }

    const { identity } = entry;
    if (!isString(identity)) return false;
    const startedByUs = async () => !signal?.aborted && matchesBirth(await readBirth(entry.pid), identity) && !signal?.aborted;
    if (!await startedByUs()) return false;

    const info = await readUnixProcInfo(entry.pid);
    if (!info || !commandIdentifiesOurServer(info.command, entry)) return false;

    const orphaned = info.ppid === 1 || ownerGone;
    if (!orphaned) return false;

    if (!await killOrphan(entry.pid, startedByUs, info.pgid === entry.pid)) return false;
    if (isPidAlive(entry.pid)) {
      const birth = await readBirth(entry.pid);
      if (!birth || matchesBirth(birth, identity)) return false;
    }
    log?.(`[lifecycle] reaped orphaned OpenCode pid ${entry.pid} (owner ${entry.ownerPid}, registry ${dir}, reaper ${process.pid})`);
    return true;
  };

  const reapOrphanedProcesses = async (options: ReapOptions & { keepPids?: readonly number[] } = {}) => {
    const { log, keepPids = [] } = options;
    const signal = orphanSweepSignal(options.signal);
    let inspected = 0;
    let reaped = 0;
    const snapshot = () => ({ inspected, reaped });
    await waitForOrphanSweep(signal, async () => { await sweepDeadHolderClaims({ log, signal }); }, () => {});
    if (recovery) {
      const result = await recoverOrphanedProcess<never>(async () => null, { log, signal, keepPids });
      return { inspected: result.inspected, reaped: result.reaped };
    }
    return waitForOrphanSweep(signal, async () => {
      const records = await readAllEntries({ signal });
      for (const { entry, filePath, raw } of records) {
        if (signal.aborted) break;
        inspected += 1;
        if (keepPids.includes(entry.pid)) continue;
        let drop = false;
        try {
          const wasReaped = await processEntry(entry, { log, signal });
          if (signal.aborted) break;
          if (wasReaped) reaped += 1;
          const unverifiedDarwinCleanup = process.platform === 'darwin'
            && (entry.darwinLease === true || entry.darwinDirect === true);
          drop = !unverifiedDarwinCleanup && (wasReaped || !isPidAlive(entry.pid));
        } catch (error) {
          log?.(`[lifecycle] reap check failed for pid ${entry.pid}: ${(hasFields(error) ? error.message : undefined) ?? error}`);
        }
        if (drop) {
          try {
            if (await readBoundedText(filePath, MANAGED_PROCESS_ENTRY_MAX_BYTES, signal) === raw && !signal.aborted) await fs.rm(filePath, { force: true });
          } catch {
            void 0;
          }
        }
      }
      return snapshot();
    }, snapshot);
  };

  const recoverOrphanedProcess = async <T>(
    accept: (candidate: ManagedProcessCandidate) => Promise<T | null>,
    { log, signal = orphanSweepSignal(), callbackUrl, requestedPort, keepPids = [] }: ReapOptions & { callbackUrl?: string | undefined; requestedPort?: number | null; keepPids?: readonly number[] } = {},
  ) => {
    if (!recovery) throw new Error('Managed OpenCode recovery is unavailable');
    if (claimInFlight) throw new Error('The previous OpenCode ownership change is still settling');
    let inspected = 0;
    let reaped = 0;
    let portOwnedByAnotherListener = false;
    let legacyPortPid: number | undefined;
    let adopted: { value: T; pid: number; isAlive: () => boolean; verifyAlive?: () => Promise<boolean>; close: () => Promise<void> } | null = null;
    const snapshot = () => ({ inspected, reaped, adopted, portOwnedByAnotherListener, legacyPortPid, timedOut: signal.aborted && !adopted });
    return waitForOrphanSweep(signal, () => recovery.withLock(dir, async () => {
      if (signal.aborted) return snapshot();
      if (claimToRestore) {
        const { previous, claimed } = claimToRestore;
        let current: string | null = null;
        try {
          current = await readBoundedText(entryFilePath(previous.pid), MANAGED_PROCESS_ENTRY_MAX_BYTES, signal);
        } catch (error) {
          if (!missingFileSchema.safeParse(error).success) throw error;
        }
        if (signal.aborted) return snapshot();
        if (current === JSON.stringify(claimed, null, 2) && !await writeEntryFile(previous, signal)) {
          if (signal.aborted) return snapshot();
          throw new Error('Could not restore the previous OpenCode registry owner');
        }
        claimToRestore = undefined;
        if (signal.aborted) return snapshot();
      }
      const records = await readAllEntries({ signal });
      for (const { entry } of records) {
        if (signal.aborted) break;
        inspected += 1;
        const { pid, ownerPid, ownerIdentity, identity, binary, port, launchFingerprint, appVersion, instanceId } = entry;
        if (keepPids.includes(pid)) continue;
        if (!isPidAlive(pid)) {
          await removeEntryFile(pid);
          continue;
        }
        if (!isString(identity) || !identity) {
          if (requestedPort && port === requestedPort) legacyPortPid = pid;
          continue;
        }
        const birth = await recovery.readIdentity(pid);
        if (signal.aborted) break;
        if (birth ? !matchesBirth(birth, identity) : !isPidAlive(pid)) {
          await removeEntryFile(pid);
          continue;
        }
        const callbackChanged = callbackUrl && isString(entry.callbackUrl) && callbackUrl !== entry.callbackUrl;
        if (callbackChanged && !installationScoped) {
          if (birth && requestedPort && port === requestedPort) portOwnedByAnotherListener = true;
          continue;
        }
        if (!isProcessPid(ownerPid) || !isString(ownerIdentity)) continue;
        const currentOwner = await recovery.readIdentity(ownerPid);
        if (signal.aborted) break;
        if (currentOwner ? !currentOwner.exited && currentOwner.id === ownerIdentity : isPidAlive(ownerPid)) continue;

        const stillMatches = async () => {
          const birth = await recovery.readIdentity(pid);
          if (!birth && isPidAlive(pid)) throw new Error('Could not verify the surviving OpenCode process identity');
          return matchesBirth(birth, identity);
        };
        if (!birth) throw new Error('Could not verify the surviving OpenCode process identity');
        const stopWorker = async (stopSignal?: AbortSignal) => {
          await killOrphan(pid, async () => !stopSignal?.aborted && await stillMatches() && !stopSignal?.aborted);
          if (stopSignal?.aborted) throw stopSignal.reason;
          if (await stillMatches()) throw new Error('Could not stop the surviving OpenCode process');
        };
        if (!callbackChanged && isString(binary) && isInteger(port) && port > 0 && port <= 65535 && isString(launchFingerprint)) {
          let value: T | null = null;
          try {
            value = await accept({
              pid, port, launchFingerprint,
              appVersion: isString(appVersion) ? appVersion : undefined,
              instanceId: isManagedInstanceId(instanceId) ? instanceId : undefined,
            });
          } catch (error) {
            if (signal.aborted) break;
            if (await stillMatches()) throw error;
          }
          if (signal.aborted) break;
          if (value !== null) {
            const newOwner = await recovery.readIdentity(process.pid);
            const sameWorker = await stillMatches();
            if (signal.aborted) break;
            if (!sameWorker) {
              await removeEntryFile(pid);
              continue;
            }
            if (!newOwner) throw new Error('Could not claim managed OpenCode process in registry');
            const claimed = { ...entry, ownerPid: process.pid, ownerIdentity: newOwner.id };
            claimInFlight = true;
            try {
              if (!await writeEntryFile(claimed, signal)) {
                if (signal.aborted) break;
                throw new Error('Could not claim managed OpenCode process in registry');
              }
              if (signal.aborted) {
                claimToRestore = { previous: entry, claimed };
                if (await writeEntryFile(entry)) claimToRestore = undefined;
                break;
              }
              adopted = {
                value, pid,
                isAlive: recovery.platform === 'linux'
                  ? () => matchesBirth(recovery.readIdentity(pid), identity)
                  : () => isPidAlive(pid),
                ...(recovery.platform === 'darwin' && { verifyAlive: stillMatches }),
                close: async () => {
                  await stopWorker();
                  await unregisterManagedProcess(pid).catch(() => log?.(`[lifecycle] could not clear the stopped OpenCode registry record for pid ${pid}`));
                },
              };
            } finally {
              claimInFlight = false;
            }
            break;
          }
        }
        const sameWorker = await stillMatches();
        if (signal.aborted) break;
        if (sameWorker) {
          await stopWorker(signal);
          if (signal.aborted) break;
          reaped += 1;
          log?.(`[lifecycle] reaped orphaned OpenCode pid ${pid}`);
        }
        if (!isPidAlive(pid)) await removeEntryFile(pid);
      }
      return snapshot();
    }), snapshot);
  };

  return {
    directory: dir,
    registerManagedProcess,
    unregisterManagedProcess,
    reapOrphanedProcesses,
    // The validated reader exposed for read-only consumers (the
    // managed-servers read): entries only, never the file paths, never a
    // deletion, and a failed directory read propagates instead of posing
    // as an empty registry.
    readAllEntries: async () =>
      (await readAllEntries({ pruneInvalid: false, throwOnDirError: true })).map(({ entry }) => entry),
    recovery,
    supportsRecovery: !!recovery,
    recoverOrphanedProcess,
  };
};

export type ManagedProcessRegistry = ReturnType<typeof createManagedProcessRegistry>;

// The unscoped registry resolves OPENCHAMBER_MANAGED_PROCESS_REGISTRY on
// every call, like readManagedProcessOwner and claimManagedProcess do, so a
// writer and those readers always agree on the directory.
const defaultRegistry = () => createManagedProcessRegistry();

export const registerManagedProcess: ManagedProcessRegistry['registerManagedProcess'] = (entry) => defaultRegistry().registerManagedProcess(entry);
export const unregisterManagedProcess: ManagedProcessRegistry['unregisterManagedProcess'] = (pid, child) => defaultRegistry().unregisterManagedProcess(pid, child);
export const reapOrphanedProcesses: ManagedProcessRegistry['reapOrphanedProcesses'] = (options) => defaultRegistry().reapOrphanedProcesses(options);
export const readManagedProcessEntries: ManagedProcessRegistry['readAllEntries'] = () => defaultRegistry().readAllEntries();

const desktopProcess: NodeJS.Process & { resourcesPath?: string } = process;

export const createWebManagedProcessRegistry = (dataDir: string, env: NodeJS.ProcessEnv = process.env, {
  resourcesPath = desktopProcess.resourcesPath,
  readDarwinProcess,
}: {
  resourcesPath?: string;
  readDarwinProcess?: Parameters<typeof createDarwinManagedProcessRecovery>[1];
} = {}) => {
  const desktopRegistryId = env.OPENCHAMBER_DESKTOP_REGISTRY_ID;
  const desktopScope = desktopRegistryId && /^[a-f0-9]{64}$/.test(desktopRegistryId)
    ? `desktop-${desktopRegistryId}` : 'desktop';
  const desktop = env.OPENCHAMBER_RUNTIME === 'desktop';
  const scope = desktop ? desktopScope : 'web';
  let recovery: ManagedProcessRecovery | undefined;
  if (process.platform === 'linux') recovery = linuxManagedProcessRecovery;
  if (process.platform === 'darwin' && desktop && resourcesPath) {
    const isDev = env.OPENCHAMBER_ELECTRON_DEV === '1';
    const helperDirectory = isDev && env.OPENCHAMBER_BUNDLED_OPENCODE_SERVER_DIR
      ? env.OPENCHAMBER_BUNDLED_OPENCODE_SERVER_DIR : path.join(resourcesPath, 'opencode-server');
    const helper = path.join(helperDirectory, 'opencode-process-probe');
    if (!isDev || existsSync(helper)) recovery = createDarwinManagedProcessRecovery(helper, readDarwinProcess);
  }
  return createManagedProcessRegistry({
    directory: path.join(dataDir, 'managed-opencode', scope),
    recovery,
    installationScoped: desktop && desktopScope !== 'desktop',
  });
};

const parseStoredEntry = (raw: string): StoredProcessEntry | null => {
  try {
    const parsed: StoredProcessEntry | null = JSON.parse(raw);
    return isStoredEntry(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const protectedManagedInstanceIds = async (dataDir: string) => {
  const root = path.join(dataDir, 'managed-opencode');
  const directories = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  const protectedIds = new Set<string>();
  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    const dir = path.join(root, directory.name);
    for (const file of await fsp.readdir(dir).catch(() => [])) {
      if (!/^\d+(?:-[0-9a-f-]+)?\.json$/.test(file)) continue;
      const read = await readBoundedFile(path.join(dir, file), MANAGED_PROCESS_ENTRY_MAX_BYTES).catch(() => null);
      const entry = read?.ok ? parseStoredEntry(read.buffer.toString('utf8')) : null;
      if (!entry || entry.scope !== dir || !isPidAlive(entry.pid)) continue;
      if (file !== `${entry.pid}.json` && file !== launchRecordName(entry)) continue;
      if (isManagedInstanceId(entry.instanceId)) protectedIds.add(entry.instanceId);
      else if (isProcessPid(entry.ownerPid)) protectedIds.add(String(entry.ownerPid));
    }
  }
  return protectedIds;
};
