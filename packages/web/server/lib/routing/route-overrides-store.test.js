import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { createRouteFeedbackLog, resolveOpenCodeDataDir } from './route-overrides-store.js';

const isWindows = process.platform === 'win32';
const FEEDBACK_MAX_BYTES = 4 * 1024 * 1024;

// Overrides now live behind the server-owned API (route-overrides-api.js; their
// file semantics are covered by opencode's core tests, since the server owns
// route-overrides.json). This module is only the route-feedback log.

describe('route feedback log', () => {
  it('keeps feedback as lines and skips a line it cannot read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-feedback-'));
    const log = createRouteFeedbackLog({ dataDir: dir, now: () => 5_000 });
    log.recordFeedback({ key: 'claude', option: 'A', accepted: 'corrected' });
    fs.appendFileSync(log.feedbackFile, 'not json\n');
    log.recordFeedback({ key: 'claude', option: 'A', accepted: false });
    expect(log.readFeedback()).toEqual([
      { time: 5_000, key: 'claude', option: 'A', accepted: 'corrected' },
      { time: 5_000, key: 'claude', option: 'A', accepted: false },
    ]);
  });

  it('keeps missing feedback empty without warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-feedback-'));
      const log = createRouteFeedbackLog({ dataDir: dir, now: () => 5_000 });
      expect(log.readFeedback()).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('warns and returns no learned feedback for an over-cap log', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-feedback-'));
      const log = createRouteFeedbackLog({ dataDir: dir, now: () => 5_000 });
      fs.writeFileSync(log.feedbackFile, Buffer.alloc(FEEDBACK_MAX_BYTES + 1, 0x20));

      expect(log.readFeedback()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('exceeds the 4194304-byte limit'));
    } finally {
      warn.mockRestore();
    }
  });

  it.skipIf(isWindows)('warns and refuses a FIFO feedback log without blocking', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-feedback-'));
      const log = createRouteFeedbackLog({ dataDir: dir, now: () => 5_000 });
      execFileSync('mkfifo', [log.feedbackFile]);

      expect(log.readFeedback()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('is not a regular file'));
    } finally {
      warn.mockRestore();
    }
  });

  it('enforces the 3 MiB per-entry limit on recorded feedback', () => {
    // Oracle: the 3 MiB per-entry limit documented in packages/web/server/lib/routing/DOCUMENTATION.md.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-feedback-'));
    const log = createRouteFeedbackLog({ dataDir: dir, now: () => 5_000 });
    const retainBytes = 3 * 1024 * 1024;

    expect(() => {
      log.recordFeedback({ key: 'oversized', note: 'x'.repeat(retainBytes) });
    }).toThrow(RangeError);
    expect(() => {
      log.recordFeedback({ key: 'oversized', note: 'x'.repeat(retainBytes) });
    }).toThrow(`Route feedback entries must fit within ${retainBytes} bytes`);

    const overhead = Buffer.byteLength(JSON.stringify({ time: 5_000, key: 'exact', note: '' }) + '\n');
    log.recordFeedback({ key: 'exact', note: 'x'.repeat(retainBytes - overhead) });

    const feedback = log.readFeedback();
    expect(feedback).toHaveLength(1);
    expect(feedback[0].key).toBe('exact');
  });

  it('keeps the newest complete feedback lines when the log reaches its cap', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-feedback-'));
      const log = createRouteFeedbackLog({ dataDir: dir, now: () => 5_000 });
      const oldest = `${JSON.stringify({ time: 1, key: 'oldest', note: 'x'.repeat(1024) })}\n`;
      const prior = `${JSON.stringify({ time: 2, key: 'prior', note: 'y'.repeat(1024) })}\n`;
      const copies = Math.ceil((FEEDBACK_MAX_BYTES + 1 - Buffer.byteLength(oldest)) / Buffer.byteLength(prior));
      fs.writeFileSync(log.feedbackFile, oldest + prior.repeat(copies));
      if (!isWindows) fs.chmodSync(log.feedbackFile, 0o640);

      log.recordFeedback({ key: 'newest', option: 'A', accepted: false });

      expect(fs.statSync(log.feedbackFile).size).toBeLessThanOrEqual(FEEDBACK_MAX_BYTES);
      if (!isWindows) expect(fs.statSync(log.feedbackFile).mode & 0o777).toBe(0o640);
      const feedback = log.readFeedback();
      expect(feedback.at(-1)).toMatchObject({ key: 'newest', accepted: false });
      expect(feedback.some((entry) => entry.key === 'oldest')).toBe(false);
      expect(feedback.some((entry) => entry.key === 'prior')).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('preserves an append that lands during compaction from a second writer', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-feedback-'));
      const log = createRouteFeedbackLog({ dataDir: dir, now: () => 5_000 });
      const oldest = `${JSON.stringify({ time: 1, key: 'oldest', note: 'x'.repeat(1024) })}\n`;
      const prior = `${JSON.stringify({ time: 2, key: 'prior', note: 'y'.repeat(1024) })}\n`;
      const copies = Math.ceil((FEEDBACK_MAX_BYTES + 1 - Buffer.byteLength(oldest)) / Buffer.byteLength(prior));
      fs.writeFileSync(log.feedbackFile, oldest + prior.repeat(copies));

      let appended = false;
      const originalWriteFileSync = fs.writeFileSync;
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        originalWriteFileSync(file, data, options);
        if (String(file).includes('.tmp') && !appended) {
          appended = true;
          // Simulate second writer appending to feedbackFile before rename
          fs.appendFileSync(
            log.feedbackFile,
            `${JSON.stringify({ time: 5_000, key: 'concurrent', option: 'B', accepted: true })}\n`,
          );
        }
      });

      try {
        log.recordFeedback({ key: 'newest', option: 'A', accepted: false });
      } finally {
        writeSpy.mockRestore();
      }

      const feedback = log.readFeedback();
      expect(feedback.some((entry) => entry.key === 'concurrent')).toBe(true);
      expect(feedback.some((entry) => entry.key === 'newest')).toBe(true);
      expect(feedback.at(-1)).toMatchObject({ key: 'concurrent', accepted: true });
      expect(feedback.at(-2)).toMatchObject({ key: 'newest', accepted: false });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('does not overwrite a file that was concurrently compacted by another process', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-feedback-'));
      const log = createRouteFeedbackLog({ dataDir: dir, now: () => 5_000 });
      const oldest = `${JSON.stringify({ time: 1, key: 'oldest', note: 'x'.repeat(1024) })}\n`;
      const prior = `${JSON.stringify({ time: 2, key: 'prior', note: 'y'.repeat(1024) })}\n`;
      const copies = Math.ceil((FEEDBACK_MAX_BYTES + 1 - Buffer.byteLength(oldest)) / Buffer.byteLength(prior));
      fs.writeFileSync(log.feedbackFile, oldest + prior.repeat(copies));

      let compacted = false;
      const originalWriteFileSync = fs.writeFileSync;
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        originalWriteFileSync(file, data, options);
        if (String(file).includes('.tmp') && !compacted) {
          compacted = true;
          // Simulate another process compacting the file first to a small size
          fs.writeFileSync(
            log.feedbackFile,
            `${JSON.stringify({ time: 4_500, key: 'compacted-by-other', option: 'C', accepted: true })}\n`,
          );
        }
      });

      try {
        log.recordFeedback({ key: 'newest', option: 'A', accepted: false });
      } finally {
        writeSpy.mockRestore();
      }

      const feedback = log.readFeedback();
      expect(feedback.some((entry) => entry.key === 'compacted-by-other')).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('places the data under XDG_DATA_HOME', () => {
    expect(resolveOpenCodeDataDir({ XDG_DATA_HOME: '/x/data' })).toBe(path.join('/x/data', 'opencode'));
  });
});
