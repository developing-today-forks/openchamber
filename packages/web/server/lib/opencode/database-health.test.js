import { describe, expect, it, vi } from 'vitest';

import { createOpenCodeDatabaseHealth, namesDatabaseError } from './database-health.js';

const create = () => {
  const onFailing = vi.fn();
  const onRecovered = vi.fn();
  const health = createOpenCodeDatabaseHealth({ onFailing, onRecovered, now: () => Date.UTC(2026, 11, 15, 2, 50) });
  return { health, onFailing, onRecovered };
};

describe('OpenCode database health', () => {
  it('fails at once on a database error and announces it once', () => {
    const { health, onFailing } = create();
    health.report('session-list', { ok: false, detail: '/api/session?limit=500 answered 400: database disk image is malformed' });
    health.report('session-list', { ok: false, detail: '/api/session?limit=500 answered 400: database disk image is malformed' });
    expect(health.snapshot()).toMatchObject({ state: 'failing', since: '2026-12-15T02:50:00.000Z', reason: expect.stringContaining('malformed') });
    expect(onFailing).toHaveBeenCalledTimes(1);
  });

  it('stays quiet for a failure or two without a database error, and fails on the third in a row', () => {
    const { health, onFailing } = create();
    health.report('health-check', { ok: false, detail: 'timeout' });
    health.report('health-check', { ok: false, detail: 'timeout' });
    expect(health.snapshot()).toEqual({ state: 'ok' });
    health.report('health-check', { ok: true });
    health.report('health-check', { ok: false, detail: 'timeout' });
    health.report('health-check', { ok: false, detail: 'timeout' });
    expect(health.snapshot()).toEqual({ state: 'ok' });
    health.report('health-check', { ok: false, detail: 'timeout' });
    expect(health.snapshot()).toMatchObject({ state: 'failing', reason: expect.stringContaining('3 times in a row') });
    expect(onFailing).toHaveBeenCalledTimes(1);
  });

  it('recovers only once every failing source reads again', () => {
    const { health, onRecovered } = create();
    for (let i = 0; i < 3; i += 1) health.report('session-list', { ok: false, detail: 'answered 400' });
    health.report('health-check', { ok: false, detail: 'SQLITE_IOERR' });
    health.report('session-list', { ok: true });
    expect(health.snapshot().state).toBe('failing');
    expect(onRecovered).not.toHaveBeenCalled();
    health.report('health-check', { ok: true });
    expect(health.snapshot()).toEqual({ state: 'ok' });
    expect(onRecovered).toHaveBeenCalledTimes(1);
  });

  it('recognizes SQLite corruption and I/O failures, not ordinary errors', () => {
    for (const detail of ['database disk image is malformed', 'SQLITE_CORRUPT: x', 'SqliteError: disk I/O error', 'file is not a database', 'SQLITE_IOERR_SHORT_READ', 'SQLITE_NOTADB']) {
      expect(namesDatabaseError(detail)).toBe(true);
    }
    for (const detail of ['answered 400', 'fetch failed', 'The operation was aborted due to timeout', 'session not found']) {
      expect(namesDatabaseError(detail)).toBe(false);
    }
  });
});
