import { randomBytes } from 'node:crypto';

// Renaming a temp file over its destination fails transiently on Windows
// when another process has the destination open for reading: the rename
// throws EPERM (also seen as EACCES or EBUSY) and an atomic write that gives
// up on the first attempt loses the update. These helpers retry only those
// codes with the backoff the VS Code bridge uses for the same hazard
// (10/25/50/100 ms); every other error throws on the first attempt, and a
// rename that keeps failing surfaces its last error after the final delay.

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100];

const isTransientRenameError = (error: unknown): error is { code: string } => (
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && TRANSIENT_RENAME_CODES.has(error.code)
);

const waitSync = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** Async rename: `rename(source, destination)` is the caller's rename function (for example `fsPromises.rename`). */
export const renameWithRetry = async (rename: (from: string, to: string) => Promise<void>, source: string, destination: string): Promise<void> => {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientRenameError(error)) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
};

/** Sync rename: waits between attempts with `Atomics.wait`, so callers stay synchronous. */
export const renameSyncWithRetry = (renameSync: (from: string, to: string) => void, source: string, destination: string): void => {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(source, destination);
      return;
    } catch (error) {
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientRenameError(error)) throw error;
      waitSync(delay);
    }
  }
};

// A temp file created at a predictable name lets a planted symlink at
// that name redirect the write: the payload lands in the link's target
// and the rename then replaces the store path itself with the link
// (#2720, #2744, #2760, #2761). This helper creates the temp file exclusively
// ('wx' = O_CREAT|O_EXCL) under an unpredictable name (pid + random
// suffix), so a pre-existing entry is never followed, renamed or
// removed: creation either lands in a fresh file this call made or
// retries under another name, and only the file this call created is
// handed back for the caller's rename. Every other error throws on
// the first attempt; a name that stays taken surfaces its EEXIST
// after the final attempt.
const TEMP_CREATE_ATTEMPTS = 8;

const isExistsError = (error: unknown): error is { code: string } => (
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST'
);

type ExclusiveTempOptions = { encoding: 'utf8'; mode?: number; flag: 'wx' };

// The creation mode defaults to the 0600 the stores in this codebase
// write with; a caller whose writer set no creation mode passes null
// and keeps the filesystem default (#2761).
const exclusiveTempOptions = (mode: number | null): ExclusiveTempOptions => (
  mode === null ? { encoding: 'utf8', flag: 'wx' } : { encoding: 'utf8', mode, flag: 'wx' }
);

/** Sync exclusive temp create: `writeFileSync` is the caller's write function (for example `fs.writeFileSync`). Returns the temp path created. */
export const writeFileSyncExclusiveTemp = (
  writeFileSync: (target: string, contents: string, options: ExclusiveTempOptions) => void,
  filePath: string,
  contents: string,
  mode: number | null = 0o600,
): string => {
  let lastExistsError: unknown;
  for (let attempt = 0; attempt < TEMP_CREATE_ATTEMPTS; attempt++) {
    const temporary = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      writeFileSync(temporary, contents, exclusiveTempOptions(mode));
      return temporary;
    } catch (error) {
      if (!isExistsError(error)) throw error;
      lastExistsError = error;
    }
  }
  throw lastExistsError;
};

/** Async exclusive temp create: the promise twin of writeFileSyncExclusiveTemp, for writers on the promise filesystem API. Returns the temp path created. */
export const writeFileExclusiveTemp = async (
  writeFile: (target: string, contents: string, options: ExclusiveTempOptions) => Promise<void>,
  filePath: string,
  contents: string,
  mode: number | null = 0o600,
): Promise<string> => {
  let lastExistsError: unknown;
  for (let attempt = 0; attempt < TEMP_CREATE_ATTEMPTS; attempt++) {
    const temporary = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, contents, exclusiveTempOptions(mode));
      return temporary;
    } catch (error) {
      if (!isExistsError(error)) throw error;
      lastExistsError = error;
    }
  }
  throw lastExistsError;
};

// A plain rename replaces an existing destination on POSIX and Windows
// alike, so checking the destination first and renaming second still
// destroys a destination created between the check and the commit
// (#2375). This helper commits the destination name with a primitive
// that fails when the name is already taken at commit time, then removes
// the source name: link(2) for a regular file (CreateHardLink on Windows
// also refuses an existing destination), symlink(2) for a symbolic
// link, whose target is recreated at the destination, and the native
// no-replace directory rename (#2573: renameat2(RENAME_NOREPLACE) on
// Linux, renamex_np(RENAME_EXCL) on macOS, MoveFile without
// MOVEFILE_REPLACE_EXISTING on Windows) for a directory. Two cases keep
// the plain rename: a rename whose destination is the source itself
// (a case-only rename), which replaces a file with itself and destroys
// nothing. If removing the source name fails after the destination is
// committed, the destination is removed again when it still names what
// this call created, so a failed commit leaves the source as the only
// name. A directory rename without the native helper fails closed with
// ENOSYS instead of falling back to check-then-rename.

type NoReplaceRenameOps = {
  link: (from: string, to: string) => Promise<void>;
  unlink: (target: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  readlink: (target: string) => Promise<string>;
  symlink: (target: string, targetPath: string) => Promise<void>;
  lstat: (target: string) => Promise<{ dev: number; ino: number }>;
  renameDirNoReplace?: (from: string, to: string) => Promise<void> | void;
};

const noReplaceDirUnavailable = (): Error & { code: string } => (
  Object.assign(
    new Error('atomic no-replace directory rename is unavailable on this platform'),
    { code: 'ENOSYS' },
  )
);

export const renameWithoutReplace = async (
  ops: NoReplaceRenameOps,
  source: string,
  destination: string,
  sourceKind: { isDirectory: boolean; isSymbolicLink: boolean; destinationIsSource: boolean },
): Promise<void> => {
  if (sourceKind.isDirectory || sourceKind.destinationIsSource) {
    if (sourceKind.isDirectory && !sourceKind.destinationIsSource) {
      if (!ops.renameDirNoReplace) throw noReplaceDirUnavailable();
      await ops.renameDirNoReplace(source, destination);
      return;
    }
    await ops.rename(source, destination);
    return;
  }
  if (sourceKind.isSymbolicLink) {
    const target = await ops.readlink(source);
    await ops.symlink(target, destination);
    try {
      await ops.unlink(source);
    } catch (error) {
      const createdTarget = await ops.readlink(destination).catch(() => null);
      if (createdTarget === target) await ops.unlink(destination).catch(() => {});
      throw error;
    }
    return;
  }
  await ops.link(source, destination);
  try {
    await ops.unlink(source);
  } catch (error) {
    const [sourceStats, destinationStats] = await Promise.all([
      ops.lstat(source).catch(() => null),
      ops.lstat(destination).catch(() => null),
    ]);
    if (sourceStats && destinationStats && sourceStats.dev === destinationStats.dev && sourceStats.ino === destinationStats.ino) {
      await ops.unlink(destination).catch(() => {});
    }
    throw error;
  }
};
