import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { renameSyncWithRetry } from '../shared/atomic-rename.js';
import { readBoundedFileSync } from '../shared/bounded-file-read.js';
import { getLinearAuth, getLinearAuthFilePath, getLinearSessionCommentsEnabled } from './auth.js';
import { createLinearIssueComment } from './issues.js';
import { isPlainObject, isString, readTrimmedString } from './parse.js';
import { buildSessionOpenUrl, buildSessionStatusComment, isPublicSessionOrigin, readSessionOrigin } from '../trackers/session-origin.js';
import type { TrackerSessionStatusKind, TrackerSessionStatusResult } from '../trackers/tracker-contract.js';

interface LinearSessionStatusInput {
  kind?: unknown;
  sessionId?: unknown;
  issueIdentifier?: unknown;
  sessionOrigin?: unknown;
  organizationId?: unknown;
}

interface LinearSessionStatusRecord {
  issueIdentifier: string;
  sessionOrigin: string | null;
  organizationId: string | null;
  started: boolean;
  completed: boolean;
  failure: boolean;
}

type LinearSessionStatusRecords = Record<string, LinearSessionStatusRecord>;

interface LinearRawStatusRecord extends LinearSessionStatusInput {
  started?: unknown;
  completed?: unknown;
  failure?: unknown;
}

function isSessionStatusKind(value: string): value is TrackerSessionStatusKind {
  return LINEAR_SESSION_STATUS_KINDS.includes(value);
}

const LINEAR_SESSION_STATUS_KINDS = ['started', 'completed', 'failure'];
const MAX_SESSION_STATUS_RECORDS = 500;

// Records are pruned to MAX_SESSION_STATUS_RECORDS = 500 on every write,
// each a few dozen bytes, so 1 MiB is more than 10x headroom while
// refusing an oversized or non-regular file (e.g. a FIFO, which would
// otherwise block the synchronous read and freeze the server) instead
// of buffering it whole.
const MAX_LINEAR_SESSION_STATUS_BYTES = 1 * 1024 * 1024;

export class LinearSessionStatusError extends Error {
  declare code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'LinearSessionStatusError';
    this.code = code;
  }
}

const inflight = new Map<string, Promise<TrackerSessionStatusResult>>();

function statusFile() {
  return path.join(path.dirname(getLinearAuthFilePath()), 'linear-session-status.json');
}

function writeJsonFile(filePath: string, payload: Record<string, LinearSessionStatusRecord | undefined>) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const data = JSON.stringify(payload, null, 2);
  // Create the temp file exclusively ('wx') under an unpredictable name,
  // then rename it over the store file. The previous name
  // (`${filePath}.${pid}.${Date.now()}.tmp`) was predictable enough to
  // plant in advance: a symlink waiting there was followed, and the
  // rename then replaced the store path itself with the link (#2760;
  // same planted-symlink class as #2720 / #2744). Only a temp file this
  // call created is renamed, and a collision retries under a fresh name.
  let lastExistsError: unknown;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const tmpFile = `${filePath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpFile, data, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        lastExistsError = error;
        continue;
      }
      throw error;
    }
    // Best-effort only: the temp file is already created 0600 above, so a
    // chmod failure here cannot leave a world-readable status file.
    try {
      fs.chmodSync(tmpFile, 0o600);
    } catch {
      void 0;
    }
    renameSyncWithRetry((from, to) => fs.renameSync(from, to), tmpFile, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      void 0;
    }
    return;
  }
  throw lastExistsError;
}

export {
  isPublicSessionOrigin,
  readSessionOrigin,
  buildSessionOpenUrl as buildLinearSessionOpenUrl,
  buildSessionStatusComment as buildLinearSessionStatusComment,
} from '../trackers/session-origin.js';

function readRecord(value: LinearRawStatusRecord): LinearSessionStatusRecord | null {
  const issueIdentifier = readTrimmedString(value.issueIdentifier);
  if (!issueIdentifier) return null;
  const sessionOrigin = value.sessionOrigin;
  return {
    issueIdentifier,
    sessionOrigin: readSessionOrigin(isString(sessionOrigin) ? sessionOrigin : undefined) || null,
    organizationId: readTrimmedString(value.organizationId) || null,
    started: value.started === true,
    completed: value.completed === true,
    failure: value.failure === true,
  };
}

function readRecords() {
  const next: LinearSessionStatusRecords = {};
  const filePath = statusFile();
  // Bounded read: missing and empty files answer {} as before, while
  // malformed JSON, an over-cap file, and a non-regular file all throw
  // the existing MALFORMED error; unexpected I/O errors propagate.
  const result = readBoundedFileSync(filePath, MAX_LINEAR_SESSION_STATUS_BYTES);
  if (!result.ok) {
    if (result.reason === 'missing') {
      return next;
    }
    throw new LinearSessionStatusError('Linear session status file is malformed', 'MALFORMED');
  }
  const trimmed = result.buffer.toString('utf8').trim();
  if (!trimmed) {
    return next;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new LinearSessionStatusError('Linear session status file is malformed', 'MALFORMED');
  }
  if (!isPlainObject(parsed)) {
    throw new LinearSessionStatusError('Linear session status file is malformed', 'MALFORMED');
  }
  for (const key of Object.keys(parsed)) {
    const sessionId = readTrimmedString(key);
    const value = parsed[key];
    const record = isPlainObject(value) ? readRecord(value) : null;
    if (sessionId && record) {
      next[sessionId] = record;
    }
  }
  return next;
}

export function pruneSessionStatusRecords<Value>(records: Record<string, Value>, limit = MAX_SESSION_STATUS_RECORDS) {
  const keys = Object.keys(records);
  if (keys.length <= limit) {
    return records;
  }
  const kept: Record<string, Value | undefined> = {};
  for (const key of keys.slice(keys.length - limit)) {
    kept[key] = records[key];
  }
  return kept;
}

function writeRecords(records: Record<string, LinearSessionStatusRecord>) {
  writeJsonFile(statusFile(), pruneSessionStatusRecords(records));
}

async function postOnce(input: LinearSessionStatusInput | null | undefined): Promise<TrackerSessionStatusResult> {
  const kind = readTrimmedString(input?.kind);
  const sessionId = readTrimmedString(input?.sessionId);
  if (!isSessionStatusKind(kind) || !sessionId) {
    throw new LinearSessionStatusError('kind and sessionId are required', 'INVALID');
  }

  if (!getLinearAuth()) {
    return { connected: false };
  }
  if (!getLinearSessionCommentsEnabled()) {
    return { connected: true, posted: false, skipped: 'disabled' };
  }

  const records = readRecords();
  const existing = records[sessionId] || null;
  if (existing?.[kind] === true) {
    return { connected: true, posted: false, skipped: 'already-posted' };
  }
  if (kind !== 'started' && existing?.started !== true) {
    return { connected: true, posted: false, skipped: 'not-started' };
  }

  const issueIdentifier = readTrimmedString(input?.issueIdentifier)
    || readTrimmedString(existing?.issueIdentifier);
  if (!issueIdentifier) {
    throw new LinearSessionStatusError('issueIdentifier is required', 'INVALID');
  }

  const rawSessionOrigin = input?.sessionOrigin;
  const sessionOrigin = readSessionOrigin(isString(rawSessionOrigin) ? rawSessionOrigin : undefined)
    || readTrimmedString(existing?.sessionOrigin);
  if (!isPublicSessionOrigin(sessionOrigin)) {
    return { connected: true, posted: false, skipped: 'origin-not-public' };
  }
  const sessionUrl = buildSessionOpenUrl(sessionId, sessionOrigin);
  const organizationId = readTrimmedString(input?.organizationId)
    || readTrimmedString(existing?.organizationId)
    || readTrimmedString(getLinearAuth()?.workspaceId);
  const body = buildSessionStatusComment({ kind, sessionUrl });
  const commentResult = await createLinearIssueComment({
    issueId: issueIdentifier,
    body,
    organizationId,
  });
  if (commentResult.connected === false) {
    return { connected: false };
  }
  if (!commentResult.comment) {
    return { connected: true, posted: false, skipped: 'issue-not-found' };
  }

  records[sessionId] = {
    issueIdentifier,
    sessionOrigin: sessionOrigin || null,
    organizationId: organizationId || null,
    started: existing?.started === true || kind === 'started',
    completed: existing?.completed === true || kind === 'completed',
    failure: existing?.failure === true || kind === 'failure',
  };
  writeRecords(records);
  return {
    connected: true,
    posted: true,
    commentId: commentResult.comment.id,
  };
}

export async function postLinearSessionStatus(input: LinearSessionStatusInput | null | undefined) {
  const kind = readTrimmedString(input?.kind);
  const sessionId = readTrimmedString(input?.sessionId);
  const key = `${sessionId}:${kind}`;
  const pending = inflight.get(key);
  if (pending) {
    return pending;
  }
  const promise = postOnce(input).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}
