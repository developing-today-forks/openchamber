import { describe, expect, test } from 'bun:test';
import { readOpenCodeDatabaseFailure } from './openCodeDatabaseHealth';

describe('the OpenCode database banner', () => {
  test('appears only while the server reports the database as failing', () => {
    expect(readOpenCodeDatabaseFailure({ openCodeDatabase: { state: 'failing', since: '2026-12-15T02:50:00.000Z', reason: 'database disk image is malformed' } }))
      .toEqual({ since: '2026-12-15T02:50:00.000Z', reason: 'database disk image is malformed' });
    // Remote callers get no reason; the banner still shows.
    expect(readOpenCodeDatabaseFailure({ openCodeDatabase: { state: 'failing' } })).toEqual({ since: null, reason: null });
    expect(readOpenCodeDatabaseFailure({ openCodeDatabase: { state: 'ok' } })).toBeNull();
    expect(readOpenCodeDatabaseFailure({ openCodeDatabase: null })).toBeNull();
    expect(readOpenCodeDatabaseFailure({})).toBeNull();
  });
});
