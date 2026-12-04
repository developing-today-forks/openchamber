/**
 * The route-feedback log the sentence interpreter learns from. It lives in
 * OpenCode's data directory beside `route-overrides.json`.
 *
 * The overrides half that used to live here moved to the server-owned API in
 * `route-overrides-api.js` (#2491 slice 1): OpenCode's server owns the
 * `route-overrides.json` store, and OpenChamber's duplicate writer is deleted.
 * The feedback log has no server API yet, so it stays here as the documented
 * next unit of the consolidation.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { renameSyncWithRetry } from '../shared/atomic-rename.js';
import { readBoundedFileSync } from '../shared/bounded-file-read.js';

const MAX_ROUTE_FEEDBACK_BYTES = 4 * 1024 * 1024;
const RETAIN_ROUTE_FEEDBACK_BYTES = 3 * 1024 * 1024;
const MAX_COMPACT_RETRIES = 3;
const ROUTE_FEEDBACK_OPEN_FLAGS = fs.constants.O_RDWR
  | fs.constants.O_APPEND
  | fs.constants.O_CREAT
  | (process.platform === 'win32' ? 0 : fs.constants.O_NONBLOCK);

const discardFeedbackSnapshot = (temporary) => {
  try {
    fs.unlinkSync(temporary);
  } catch {
    // The rename or another cleanup may already have consumed the temporary path.
  }
};

const writeFeedbackSnapshot = (file, initialBuffer, initialExpectedSize, mode) => {
  let buffer = initialBuffer;
  let expectedSize = initialExpectedSize;
  let currentMode = mode;

  for (let attempt = 0; attempt < MAX_COMPACT_RETRIES; attempt++) {
    if (buffer === null) {
      let fd;
      try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : fs.constants.O_NONBLOCK));
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.size <= MAX_ROUTE_FEEDBACK_BYTES) return;
          expectedSize = stat.size;
          buffer = feedbackTail(fd, expectedSize);
          currentMode = stat.mode & 0o777;
        } finally {
          fs.closeSync(fd);
        }
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw error;
      }
    }

    // The temp file is created exclusively ('wx') under an unpredictable
    // suffix: a pre-planted symlink at any predictable path is never
    // followed (#2765; same planted-symlink class as #2720). Only the
    // file this call itself created is ever renamed or discarded below.
    let temporary;
    let lastError;
    for (let attempt = 0; attempt < 8 && temporary === undefined; attempt += 1) {
      const candidate = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(candidate, buffer, { mode: currentMode, flag: 'wx' });
        temporary = candidate;
      } catch (error) {
        if (error?.code === 'EEXIST') {
          lastError = error;
          continue;
        }
        // The 'wx' write may have created the temp before failing (e.g. a
        // mid-write disk-full error); remove that self-created temp before
        // rethrowing, as the rename-failure path below does (#3178).
        try {
          fs.unlinkSync(candidate);
        } catch {
          // The write-error case matters, not the cleanup.
        }
        throw error;
      }
    }
    if (temporary === undefined) {
      throw lastError ?? new Error(`could not allocate a unique temp file for ${file}`);
    }
    try {

      let statBeforeRename;
      try {
        statBeforeRename = fs.statSync(file);
      } catch (error) {
        discardFeedbackSnapshot(temporary);
        if (error?.code === 'ENOENT') return;
        throw error;
      }

      if (!statBeforeRename.isFile() || statBeforeRename.size <= MAX_ROUTE_FEEDBACK_BYTES) {
        // The file was already compacted by another process, or is no longer a regular file.
        discardFeedbackSnapshot(temporary);
        return;
      }

      if (statBeforeRename.size !== expectedSize) {
        // Another process appended while the snapshot was prepared.
        // Discard this snapshot and retry so the newer append is retained.
        discardFeedbackSnapshot(temporary);
        buffer = null;
        continue;
      }

      renameSyncWithRetry((from, to) => fs.renameSync(from, to), temporary, file);
      return;
    } catch (error) {
      discardFeedbackSnapshot(temporary);
      throw error;
    }
  }
};

const feedbackTail = (fd, size) => {
  const start = Math.max(0, size - RETAIN_ROUTE_FEEDBACK_BYTES);
  const tail = Buffer.alloc(size - start);
  let total = 0;
  while (total < tail.length) {
    const bytesRead = fs.readSync(fd, tail, total, tail.length - total, start + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }

  let retained = tail.subarray(0, total);
  if (start > 0) {
    const firstLineEnd = retained.indexOf(0x0a);
    retained = firstLineEnd < 0 ? Buffer.alloc(0) : retained.subarray(firstLineEnd + 1);
  }
  return retained;
};

export const resolveOpenCodeDataDir = (env = process.env) => {
  const base = env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'opencode');
};

export const createRouteFeedbackLog = ({ dataDir = resolveOpenCodeDataDir(), now = () => Date.now() } = {}) => {
  const feedbackFile = path.join(dataDir, 'route-feedback.jsonl');

  const recordFeedback = (entry) => {
    fs.mkdirSync(dataDir, { recursive: true });
    const line = Buffer.from(`${JSON.stringify({ time: now(), ...entry })}\n`);
    // An entry larger than the compaction retention window cannot survive
    // compaction as a complete line.
    if (line.length > RETAIN_ROUTE_FEEDBACK_BYTES) {
      throw new RangeError(`Route feedback entries must fit within ${RETAIN_ROUTE_FEEDBACK_BYTES} bytes`);
    }

    const fd = fs.openSync(feedbackFile, ROUTE_FEEDBACK_OPEN_FLAGS, 0o666);
    let retained = null;
    let initialSize = 0;
    let mode = 0o666;
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error(`Route feedback file is not a regular file: ${feedbackFile}`);
      let written = 0;
      while (written < line.length) {
        const bytesWritten = fs.writeSync(fd, line, written, line.length - written, null);
        if (bytesWritten === 0) throw new Error(`Failed to append route feedback: ${feedbackFile}`);
        written += bytesWritten;
      }
      const stat = fs.fstatSync(fd);
      if (stat.size > MAX_ROUTE_FEEDBACK_BYTES) {
        retained = feedbackTail(fd, stat.size);
        initialSize = stat.size;
        mode = stat.mode & 0o777;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (retained !== null) {
      try {
        writeFeedbackSnapshot(feedbackFile, retained, initialSize, mode);
      } catch (error) {
        console.warn(`Failed to compact route feedback file: ${error?.code ?? 'I/O failure'}`);
      }
    }
  };

  const readFeedback = () => {
    let result;
    try {
      result = readBoundedFileSync(feedbackFile, MAX_ROUTE_FEEDBACK_BYTES);
    } catch (error) {
      console.warn(`Failed to read route feedback file: ${error?.code ?? 'I/O failure'}`);
      return [];
    }
    if (!result.ok) {
      if (result.reason === 'missing') return [];
      if (result.reason === 'too-large') {
        console.warn(`Route feedback file exceeds the ${MAX_ROUTE_FEEDBACK_BYTES}-byte limit: ${feedbackFile}`);
      } else {
        console.warn(`Route feedback file is not a regular file: ${feedbackFile}`);
      }
      return [];
    }
    const text = result.buffer.toString('utf8');
    return text
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
  };

  return { recordFeedback, readFeedback, feedbackFile };
};
