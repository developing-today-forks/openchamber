import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createReplayStore,
  MAX_PENDING_REPLAY_BYTES,
  MAX_PENDING_REPLAY_RECORDS,
  MAX_REPLAY_FILE_BYTES,
  resolveGlobalReplayFilePath,
} from './replay-store.js';

const directories = [];
const tempFile = () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'openchamber-replay-'));
  directories.push(directory);
  return path.join(directory, 'global-replay.jsonl');
};

const entry = (position, upstream = '', now = 1_000) => ({
  position,
  upstream,
  eventId: `local-${position}`,
  serializedFrame: JSON.stringify({ type: 'event', eventId: `occ1.global.${position}.${upstream}` }),
  bytes: 10,
  committedAt: now,
});

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('replay store', () => {
  it('accepts the byte limit and rejects an oversized file without changing it', () => {
    const filePath = tempFile();
    const record = '{"v":1,"t":"head","p":7,"u":"cursor"}\n';
    writeFileSync(filePath, record + ' '.repeat(MAX_REPLAY_FILE_BYTES - Buffer.byteLength(record)));
    expect(createReplayStore({ filePath }).load().head.position).toBe(7);
    writeFileSync(filePath, record + ' '.repeat(MAX_REPLAY_FILE_BYTES - Buffer.byteLength(record) + 1));
    const warnings = [];
    const store = createReplayStore({ filePath, warn: (message) => warnings.push(message), compactAfterRecords: 1 });
    expect(store.load().head.position).toBe(0);
    store.appendHead({ position: 1, upstream: '' });
    expect(readFileSync(filePath).length).toBe(MAX_REPLAY_FILE_BYTES + 1);
    expect(warnings).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('rejects a FIFO without blocking on load or later writes', () => {
    const filePath = tempFile();
    execFileSync('mkfifo', [filePath]);
    const moduleUrl = new URL('./replay-store.js', import.meta.url).href;
    execFileSync(process.execPath, ['--import', new URL('../../../scripts/register-server-sources.mjs', import.meta.url).href, '--input-type=module', '-e', `
      import { createReplayStore } from ${JSON.stringify(moduleUrl)};
      const warnings = [];
      const store = createReplayStore({ filePath: ${JSON.stringify(filePath)}, warn: (message) => warnings.push(message), compactAfterRecords: 1 });
      if (store.load().head.position !== 0) throw new Error('unexpected head');
      store.appendHead({ position: 1, upstream: '' });
      if (warnings.length !== 1) throw new Error('expected warning');
    `], { timeout: 3000 });
  });

  it('repairs a malformed middle record before appending and survives restart', () => {
    const filePath = tempFile();
    writeFileSync(filePath, '{"t":"head","p":1}\ninvalid\n{"t":"head","p":99}\n');
    const warnings = [];
    const store = createReplayStore({ filePath, compactAfterRecords: 3, warn: (message) => warnings.push(message) });
    expect(store.load().head.position).toBe(1);
    store.appendHead({ position: 2, upstream: '' });
    expect(createReplayStore({ filePath }).load().head.position).toBe(2);
    expect(warnings).toHaveLength(1);
  });

  it('repairs a valid final record without a newline before appending', () => {
    const filePath = tempFile();
    writeFileSync(filePath, '{"t":"head","p":1}');
    const store = createReplayStore({ filePath });
    store.load();
    store.appendHead({ position: 2, upstream: '' });
    expect(createReplayStore({ filePath }).load().head.position).toBe(2);
  });

  it('counts accepted UTF-8 bytes rather than characters for compaction', () => {
    const filePath = tempFile();
    const line = '{"t":"head","p":1,"u":"é"}\n';
    const appended = '{"v":1,"t":"head","p":2,"u":""}\n';
    writeFileSync(filePath, line);
    const store = createReplayStore({ filePath, compactAfterBytes: Buffer.byteLength(line + appended), warn: () => {} });
    store.load();
    store.appendHead({ position: 2, upstream: '' });
    expect(JSON.parse(readFileSync(filePath, 'utf8')).t).toBe('snapshot');
  });

  it('round-trips local frames, the head and a trim through the file', () => {
    const filePath = tempFile();
    const first = createReplayStore({ filePath });
    first.load();
    first.appendLocal(entry(2, 'inst-a:1'));
    first.appendHead({ position: 3, upstream: 'inst-a:2' });
    first.appendTrim(1);

    const second = createReplayStore({ filePath });
    const state = second.load();
    expect(state.head).toEqual({ position: 3, upstream: 'inst-a:2' });
    expect(state.entries).toEqual([entry(2, 'inst-a:1')]);
    expect(state.droppedLocalThroughPosition).toBe(1);
  });

  it('drops the entries a later reset forbids replaying', () => {
    const filePath = tempFile();
    const first = createReplayStore({ filePath });
    first.load();
    first.appendLocal(entry(2, 'inst-a:1'));
    first.appendReset({ position: 4, upstream: 'inst-b:0' });

    const state = createReplayStore({ filePath }).load();
    expect(state.head).toEqual({ position: 4, upstream: 'inst-b:0' });
    expect(state.entries).toEqual([]);
    expect(state.droppedLocalThroughPosition).toBe(4);
  });

  it('ignores a torn final record, as a killed process leaves it', () => {
    const filePath = tempFile();
    const store = createReplayStore({ filePath });
    store.load();
    store.appendLocal(entry(2, 'inst-a:1'));
    writeFileSync(filePath, `${readFileSync(filePath, 'utf8')}{"v":1,"t":"local","entry":{"position":`);

    const restarted = createReplayStore({ filePath });
    const state = restarted.load();
    expect(state.entries).toEqual([entry(2, 'inst-a:1')]);
    expect(state.head).toEqual({ position: 2, upstream: 'inst-a:1' });
    restarted.appendHead({ position: 3, upstream: 'inst-a:2' });
    expect(createReplayStore({ filePath }).load().head.position).toBe(3);
  });

  it('does not accumulate records on repeated loads', () => {
    const filePath = tempFile();
    writeFileSync(filePath, '{"t":"head","p":1}\n');
    const store = createReplayStore({ filePath, compactAfterRecords: 3 });
    store.load();
    store.load();
    store.appendHead({ position: 2, upstream: '' });
    expect(readFileSync(filePath, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('compacts the append log into a snapshot and still reloads it', () => {
    const filePath = tempFile();
    const store = createReplayStore({ filePath, compactAfterRecords: 2 });
    store.load();
    store.appendLocal(entry(2, 'inst-a:1'));
    store.appendHead({ position: 3, upstream: 'inst-a:2' });
    store.appendLocal(entry(4, 'inst-a:3'));

    const lines = readFileSync(filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(lines.at(-1).t).toBe('snapshot');
    const state = createReplayStore({ filePath }).load();
    expect(state.head).toEqual({ position: 4, upstream: 'inst-a:3' });
    expect(state.entries.map((item) => item.position)).toEqual([2, 4]);
  });

  it('does not advance durable state past a failed append, and lands the failed frame first on recovery (#2111)', () => {
    const filePath = tempFile();
    const warnings = [];
    const store = createReplayStore({ filePath, warn: (message) => warnings.push(message) });
    store.load();
    expect(store.appendLocal(entry(1, 'inst-a:0'))).toBe(true);

    // Break appends deterministically, root-proof: the store file becomes
    // a directory, so appendFileSync fails with EISDIR. (The injection
    // replaces the file, so entry 1 is lost with it — that is the
    // injection's doing, not the store's. The invariant under test: the
    // persisted head may never claim a position past the failed frame.)
    rmSync(filePath);
    mkdirSync(filePath);
    expect(store.appendLocal(entry(2, 'inst-a:1'))).toBe(false);
    expect(store.state().entries.map((item) => item.position)).toEqual([1]);
    expect(store.state().head.position).toBe(1);
    // A later head write is refused too, and does not advance in memory.
    expect(store.appendHead({ position: 3, upstream: 'inst-a:2' })).toBe(false);
    expect(store.state().head.position).toBe(1);
    expect(warnings.length).toBeGreaterThan(0);

    // Recovery: the queued frame lands before the head that follows it.
    rmSync(filePath, { recursive: true, force: true });
    expect(store.appendHead({ position: 3, upstream: 'inst-a:2' })).toBe(true);
    const state = createReplayStore({ filePath }).load();
    expect(state.head).toEqual({ position: 3, upstream: 'inst-a:2' });
    expect(state.entries.map((item) => item.position)).toEqual([2]);
  });

  it('bounds failed writes by record count and requires a durable reset after overflow', () => {
    const filePath = tempFile();
    const warnings = [];
    const store = createReplayStore({ filePath, warn: (message) => warnings.push(message) });
    store.load();
    writeFileSync(filePath, '');
    rmSync(filePath);
    mkdirSync(filePath);

    // The status snapshot is the oracle for both caps and reset-required degradation.
    for (let position = 1; position <= MAX_PENDING_REPLAY_RECORDS + 1; position += 1) {
      expect(store.appendHead({ position, upstream: '' })).toBe(false);
    }

    expect(store.pendingWriteStatus()).toMatchObject({
      pendingRecords: MAX_PENDING_REPLAY_RECORDS,
      resetRequired: true,
    });
    expect(store.pendingWriteStatus().pendingBytes).toBeLessThanOrEqual(MAX_PENDING_REPLAY_BYTES);
    expect(store.state().head.position).toBe(0);
    expect(warnings.some((message) => message.includes('replay persistence degraded')
      && message.includes('durable reset'))).toBe(true);

    rmSync(filePath, { recursive: true, force: true });
    expect(store.appendHead({ position: MAX_PENDING_REPLAY_RECORDS + 2, upstream: '' })).toBe(false);
    expect(store.state().head.position).toBe(0);
    expect(store.appendReset({ position: MAX_PENDING_REPLAY_RECORDS + 2, upstream: 'inst-a:514' })).toBe(true);
    expect(store.pendingWriteStatus()).toEqual({ pendingRecords: 0, pendingBytes: 0, resetRequired: false });
    expect(createReplayStore({ filePath }).load()).toMatchObject({
      head: { position: MAX_PENDING_REPLAY_RECORDS + 2, upstream: 'inst-a:514' },
      entries: [],
      droppedLocalThroughPosition: MAX_PENDING_REPLAY_RECORDS + 2,
    });
    expect(store.appendHead({ position: MAX_PENDING_REPLAY_RECORDS + 3, upstream: 'inst-a:515' })).toBe(true);
  });

  it('refuses one failed record larger than the pending write byte limit', () => {
    const filePath = tempFile();
    const warnings = [];
    const store = createReplayStore({ filePath, warn: (message) => warnings.push(message) });
    store.load();
    writeFileSync(filePath, '');
    rmSync(filePath);
    mkdirSync(filePath);

    const oversized = entry(1);
    oversized.serializedFrame = 'x'.repeat(MAX_PENDING_REPLAY_BYTES);
    // The status snapshot and warning are the oracle for an oversized rejected record.
    expect(store.appendLocal(oversized)).toBe(false);
    expect(store.pendingWriteStatus()).toEqual({ pendingRecords: 0, pendingBytes: 0, resetRequired: true });
    expect(store.state().head.position).toBe(0);
    expect(warnings.some((message) => message.includes('replay persistence degraded'))).toBe(true);
  });

  it('does not advance the durable drop marker past a failed trim (#2509)', () => {
    const filePath = tempFile();
    const store = createReplayStore({ filePath, warn: () => {} });
    store.load();
    expect(store.appendLocal(entry(1, 'inst-a:0'))).toBe(true);
    expect(store.appendLocal(entry(2, 'inst-a:1'))).toBe(true);
    expect(store.appendLocal(entry(3, 'inst-a:2'))).toBe(true);

    // Same EISDIR injection as the #2111 test above: appends fail while
    // the store file is a directory.
    rmSync(filePath);
    mkdirSync(filePath);
    expect(store.appendTrim(2)).toBe(false);
    expect(store.state().droppedLocalThroughPosition).toBe(0);
    expect(store.state().entries.map((item) => item.position)).toEqual([1, 2, 3]);

    rmSync(filePath, { recursive: true, force: true });
    expect(store.appendTrim(2)).toBe(true);
    expect(store.state().droppedLocalThroughPosition).toBe(2);
    expect(store.state().entries.map((item) => item.position)).toEqual([3]);
    // The injection replaced the file, so the reload sees only the trim
    // records — but the marker they carry is exactly the one that landed.
    expect(createReplayStore({ filePath }).load().droppedLocalThroughPosition).toBe(2);
  });

  it('keeps the writes queued behind a failed reset queued, ahead of the reset itself (#2509)', () => {
    const filePath = tempFile();
    const store = createReplayStore({ filePath, warn: () => {} });
    store.load();
    expect(store.appendLocal(entry(1, 'inst-a:0'))).toBe(true);

    rmSync(filePath);
    mkdirSync(filePath);
    expect(store.appendHead({ position: 9, upstream: 'inst-a:8' })).toBe(false);
    expect(store.appendReset({ position: 3, upstream: 'inst-b:0' })).toBe(false);
    // Neither failure advanced the store's own state.
    expect(store.state().head).toEqual({ position: 1, upstream: 'inst-a:0' });
    expect(store.state().entries.map((item) => item.position)).toEqual([1]);

    // Recovery: the queued head lands first, then the reset, then the new
    // head — the persisted sequence never skips the failed frame.
    rmSync(filePath, { recursive: true, force: true });
    expect(store.appendHead({ position: 10, upstream: 'inst-b:1' })).toBe(true);
    const state = createReplayStore({ filePath }).load();
    expect(state.head).toEqual({ position: 10, upstream: 'inst-b:1' });
    expect(state.entries).toEqual([]);
    // The reset's drop marker reaches the queued head's position (9). Had
    // the failed reset discarded the queue, the marker would stop at the
    // reset's own position (3).
    expect(state.droppedLocalThroughPosition).toBe(9);
  });

  it('keeps in-memory-only stores committing without a persistence path (#2111)', () => {
    const store = createReplayStore();
    store.load();
    expect(store.appendLocal(entry(2, 'inst-a:1'))).toBe(true);
    expect(store.appendHead({ position: 3, upstream: 'inst-a:2' })).toBe(true);
    const state = store.state();
    expect(state.head).toEqual({ position: 3, upstream: 'inst-a:2' });
    expect(state.entries.map((item) => item.position)).toEqual([2]);
  });

  it('uses OPENCHAMBER_DATA_DIR for the global stream file', () => {
    expect(resolveGlobalReplayFilePath({ OPENCHAMBER_DATA_DIR: '/tmp/oc-data' }, '/home/me'))
      .toBe('/tmp/oc-data/event-stream/global-replay.jsonl');
    expect(resolveGlobalReplayFilePath({}, '/home/me'))
      .toBe('/home/me/.config/openchamber/event-stream/global-replay.jsonl');
  });

  it.skipIf(process.platform === 'win32')('does not follow a planted symlink at the old predictable snapshot temp path on compact (#2744)', () => {
    const filePath = tempFile();
    const victimPath = path.join(path.dirname(filePath), 'victim.txt');
    writeFileSync(victimPath, 'victim\n');
    // The pre-#2744 writers used exactly this path; plant the trap there.
    symlinkSync(victimPath, `${filePath}.${process.pid}.tmp`);
    const store = createReplayStore({ filePath, compactAfterRecords: 2 });
    store.load();
    expect(store.appendLocal(entry(2, 'inst-a:1'))).toBe(true);
    expect(store.appendLocal(entry(3, 'inst-a:2'))).toBe(true);
    // Oracle: the victim is untouched, the store is a real file holding a
    // reloadable snapshot, and the planted link was never consumed.
    expect(readFileSync(victimPath, 'utf8')).toBe('victim\n');
    expect(lstatSync(filePath).isSymbolicLink()).toBe(false);
    expect(lstatSync(`${filePath}.${process.pid}.tmp`).isSymbolicLink()).toBe(true);
    expect(createReplayStore({ filePath }).load().head).toEqual({ position: 3, upstream: 'inst-a:2' });
  });

  it.skipIf(process.platform === 'win32')('does not follow a planted symlink at the old predictable snapshot temp path on a durable reset (#2744)', () => {
    const filePath = tempFile();
    const warnings = [];
    const store = createReplayStore({ filePath, warn: (message) => warnings.push(message) });
    store.load();
    // Degrade the store (writes failing + one oversized record that cannot
    // be queued) so appendReset must take the writeResetSnapshot path.
    writeFileSync(filePath, '');
    rmSync(filePath);
    mkdirSync(filePath);
    const oversized = entry(1);
    oversized.serializedFrame = 'x'.repeat(MAX_PENDING_REPLAY_BYTES);
    expect(store.appendLocal(oversized)).toBe(false);
    expect(store.pendingWriteStatus().resetRequired).toBe(true);
    rmSync(filePath, { recursive: true, force: true });
    const victimPath = path.join(path.dirname(filePath), 'victim.txt');
    writeFileSync(victimPath, 'victim\n');
    symlinkSync(victimPath, `${filePath}.${process.pid}.tmp`);
    expect(store.appendReset({ position: 5, upstream: 'inst-b:0' })).toBe(true);
    expect(readFileSync(victimPath, 'utf8')).toBe('victim\n');
    expect(lstatSync(filePath).isSymbolicLink()).toBe(false);
    expect(createReplayStore({ filePath }).load().head).toEqual({ position: 5, upstream: 'inst-b:0' });
  });
});
