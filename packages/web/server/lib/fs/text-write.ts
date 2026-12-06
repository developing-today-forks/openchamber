import { constants as nodeFsConstants } from 'node:fs';
import type nodeFsPromises from 'node:fs/promises';

import { renameWithRetry } from '../shared/atomic-rename.js';
import { decodeText, detectTextEncoding, encodeText, resolveWriteEncoding, type TextEncoding } from './text-encoding.js';

type FsPromises = typeof nodeFsPromises;

// Flags for opens that must not block on a FIFO before the handle stat
// can judge the file non-regular: O_NONBLOCK (POSIX only) keeps open()
// itself from blocking on a FIFO with no writer (#1533) - the same
// pattern as shared/bounded-file-read.js's openFlags. Used by the
// save's read of the existing file and the /api/fs/raw stream open
// (#2298).
export const nonBlockingOpenFlags = (platform: NodeJS.Platform) =>
  platform === 'win32' || nodeFsConstants.O_NONBLOCK === undefined
    ? 'r'
    : nodeFsConstants.O_RDONLY | nodeFsConstants.O_NONBLOCK;

// A path swapped for a FIFO after the read above must not hang the save:
// O_NONBLOCK makes that open fail at once (ENXIO) instead of waiting for a
// reader. It changes nothing for a regular file.
const nonBlockingWriteFlags = (platform: NodeJS.Platform) =>
  platform === 'win32' || nodeFsConstants.O_NONBLOCK === undefined
    ? nodeFsConstants.O_WRONLY
    : nodeFsConstants.O_WRONLY | nodeFsConstants.O_NONBLOCK;

type TextFileWriterOptions = {
  platform: NodeJS.Platform;
  maxReadBytes: number;
};

type ExistingFile =
  | { kind: 'unknown' }
  | { kind: 'not-a-file' }
  | { kind: 'file'; bytes: Buffer };

export class DanglingLinkError extends Error {}

export class FileExistsError extends Error {}

const hasErrorCode = (value: unknown): value is { code?: unknown } => (
  value !== null && value !== undefined && 'code' in Object(value)
);

const overwriteOpenFile = async (handle: Awaited<ReturnType<FsPromises['open']>>, data: Buffer) => {
  try {
    await handle.writeFile(data);
    await handle.truncate(data.length);
  } finally {
    await handle.close();
  }
};

const createFile = async (fsPromises: FsPromises, filePath: string, data: Buffer, platform: NodeJS.Platform) => {
  try {
    await fsPromises.writeFile(filePath, data, { flag: 'wx' });
  } catch (error) {
    if (!hasErrorCode(error) || error.code !== 'EEXIST') throw error;
    if ((await fsPromises.lstat(filePath)).isSymbolicLink()) throw new DanglingLinkError(filePath);
    await overwriteOpenFile(await fsPromises.open(filePath, nonBlockingWriteFlags(platform)), data);
  }
};

// The existing file is read from one open handle (design #1254): the open
// fixes the file, its fstat judges it, and at most one byte past its size is
// read, so a file that is not regular, is over the cap or grows meanwhile is
// never buffered whole (#1127, #1410). Any open failure leaves the file
// unknown and the save goes on: a missing file is the ordinary case, and a
// write-only file the process cannot read back must still save (#1534). A
// socket cannot be opened at all, so a failed open still asks stat whether
// the path is a regular file.
const readExisting = async (fsPromises: FsPromises, filePath: string, { platform, maxReadBytes }: TextFileWriterOptions): Promise<ExistingFile> => {
  let handle: Awaited<ReturnType<FsPromises['open']>>;
  try {
    handle = await fsPromises.open(filePath, nonBlockingOpenFlags(platform));
  } catch {
    const stat = await fsPromises.stat(filePath).catch(() => null);
    return stat && !stat.isFile() && !stat.isDirectory() ? { kind: 'not-a-file' } : { kind: 'unknown' };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { kind: 'not-a-file' };
    if (stat.size > maxReadBytes) return { kind: 'unknown' };
    const buffer = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    return total === stat.size ? { kind: 'file', bytes: buffer.subarray(0, total) } : { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  } finally {
    await handle.close();
  }
};

// A FIFO, socket or device at the path has no bytes to overwrite in place, so
// the save puts a regular file there instead. The temporary name is created
// exclusively, so a link planted at it is never followed.
const replaceWithFile = async (fsPromises: FsPromises, filePath: string, data: Buffer) => {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsPromises.writeFile(tmp, data, { flag: 'wx' });
    await renameWithRetry((from, to) => fsPromises.rename(from, to), tmp, filePath);
  } catch (error) {
    // Clean up the temp on every failure after its exclusive creation,
    // including a write that fails part-way (#3199): the temp is ours.
    // An EEXIST failure means the name was already taken by an entry we
    // never created, so that entry is left alone.
    if (!hasErrorCode(error) || error.code !== 'EEXIST') {
      await fsPromises.unlink(tmp).catch(() => {});
    }
    throw error;
  }
};

const writeInPlace = async (fsPromises: FsPromises, options: TextFileWriterOptions, filePath: string, content: string, expectedEncoding?: TextEncoding) => {
  const existing = await readExisting(fsPromises, filePath, options);
  const existingBytes = existing.kind === 'file' ? existing.bytes : null;
  if (existingBytes && decodeText(existingBytes, detectTextEncoding(existingBytes)) === content) return;
  const data = encodeText(content, resolveWriteEncoding(existingBytes, expectedEncoding));
  if (existing.kind === 'not-a-file') {
    await replaceWithFile(fsPromises, filePath, data);
    return;
  }
  let handle: Awaited<ReturnType<FsPromises['open']>>;
  try {
    handle = await fsPromises.open(filePath, nonBlockingWriteFlags(options.platform));
  } catch (error) {
    if (!hasErrorCode(error) || error.code !== 'ENOENT') throw error;
    await createFile(fsPromises, filePath, data, options.platform);
    return;
  }
  await overwriteOpenFile(handle, data);
};

const createNewFile = async (fsPromises: FsPromises, filePath: string) => {
  try {
    await fsPromises.writeFile(filePath, '', { flag: 'wx' });
  } catch (error) {
    if (hasErrorCode(error) && error.code === 'EEXIST') throw new FileExistsError(filePath);
    throw error;
  }
};

export const createKeyedSerializer = () => {
  const pending = new Map<string, Promise<void>>();

  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = pending.get(key) ?? Promise.resolve();
    const run = previous.then(task);
    const settled = run.then(() => {}, () => {});
    pending.set(key, settled);
    void settled.then(() => {
      if (pending.get(key) === settled) pending.delete(key);
    });
    return run;
  };
};

export const createTextFileWriter = (fsPromises: FsPromises, options: TextFileWriterOptions) => {
  const serialize = createKeyedSerializer();
  return {
    write: (filePath: string, content: string, expectedEncoding?: TextEncoding) => serialize(filePath, () => writeInPlace(fsPromises, options, filePath, content, expectedEncoding)),
    create: (filePath: string) => serialize(filePath, () => createNewFile(fsPromises, filePath)),
  };
};
