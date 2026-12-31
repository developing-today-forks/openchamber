import { z } from 'zod';
import type { FileTextEncoding } from './files-api';

export type FilesystemErrorReason =
  | 'os-permission'
  | 'already-exists'
  | 'not-found'
  | 'not-directory'
  | 'too-large'
  | 'outside-workspace'
  | 'invalid-response'
  | 'unencodable'
  | 'unknown-encoding'
  | 'encoding-changed'
  | 'interrupted'
  | 'no-space'
  | 'unsupported'
  | 'unknown';

export class FilesystemError extends Error {
  readonly reason: FilesystemErrorReason;
  readonly status?: number;
  readonly maxBytes?: number;
  readonly character?: string;
  readonly encoding?: FileTextEncoding;
  readonly receivedBytes?: number;
  readonly totalBytes?: number | null;

  constructor(message: string, options: {
    reason?: FilesystemErrorReason;
    status?: number;
    maxBytes?: number;
    character?: string;
    encoding?: FileTextEncoding;
    receivedBytes?: number;
    totalBytes?: number | null;
  } = {}) {
    super(message);
    this.name = 'FilesystemError';
    this.reason = options.reason ?? 'unknown';
    this.status = options.status;
    this.maxBytes = options.maxBytes;
    this.character = options.character;
    this.encoding = options.encoding;
    this.receivedBytes = options.receivedBytes;
    this.totalBytes = options.totalBytes;
  }
}

export const isFilesystemError = (cause: unknown): cause is FilesystemError => (
  cause instanceof FilesystemError
  || Boolean(
    cause
    && typeof cause === 'object'
    && 'reason' in cause
    && typeof cause.reason === 'string'
  )
);

export const parseFilesystemErrorReason = (cause: unknown): FilesystemErrorReason => {
  switch (cause) {
    case 'os-permission':
    case 'already-exists':
    case 'not-found':
    case 'not-directory':
    case 'too-large':
    case 'outside-workspace':
    case 'invalid-response':
    case 'unencodable':
    case 'unknown-encoding':
    case 'encoding-changed':
      return cause;
    default:
      return 'unknown';
  }
};

const messageCarrierSchema = z.object({ message: z.string() });

export const isFileMissingError = (cause: unknown): boolean => {
  if (isFilesystemError(cause) && cause.reason === 'not-found') {
    return true;
  }
  const carrier = messageCarrierSchema.safeParse(cause);
  const message = cause instanceof Error ? cause.message : carrier.success ? carrier.data.message : String(cause ?? '');
  const normalized = message.toLowerCase();
  return normalized.includes('file not found')
    || normalized.includes('enoent')
    || normalized.includes('no such file')
    || normalized.includes('does not exist');
};
