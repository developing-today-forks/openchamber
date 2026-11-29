import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createGuestInstructions } from './instructions.js';

describe('extension instructions', () => {
  let dataDir;
  let store;
  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'guest-instructions-'));
    store = createGuestInstructions({ dataDir });
  });
  afterEach(() => fs.rm(dataDir, { recursive: true, force: true }));

  const allowed = new Set(['desk']);

  test('text for a project reaches sessions in it and its subfolders, and nowhere else', async () => {
    await store.set('desk', '/repo', 'in the repo');
    expect(await store.forDirectory('/repo/packages/ui', allowed)).toEqual([{ guestId: 'desk', text: 'in the repo' }]);
    expect(await store.forDirectory('/repo-two', allowed)).toEqual([]);
    expect(await store.forDirectory('/other', allowed)).toEqual([]);
  });

  test('global text comes first, then the widest folder', async () => {
    await store.set('desk', '/repo/app', 'narrow');
    await store.set('desk', '/repo', 'wide');
    await store.set('desk', null, 'everywhere');
    expect(await store.forDirectory('/repo/app', allowed)).toEqual([{ guestId: 'desk', text: 'everywhere\n\nwide\n\nnarrow' }]);
  });

  test('only extensions that hold the grant now are read', async () => {
    await store.set('desk', null, 'text');
    expect(await store.forDirectory('/repo', new Set())).toEqual([]);
    expect(await store.forDirectory('/repo', new Set(['other']))).toEqual([]);
  });

  test('the same text again does not rewrite the file', async () => {
    await store.set('desk', '/repo', 'text');
    const file = path.join(dataDir, 'guest-instructions.json');
    const before = (await fs.stat(file)).ino;
    await store.set('desk', '/repo', ' text ');
    await store.remove('absent');
    expect((await fs.stat(file)).ino).toBe(before);
    await store.set('desk', '/repo', 'other');
    expect((await fs.stat(file)).ino).not.toBe(before);
  });

  test('empty text removes it, and a removed extension leaves nothing', async () => {
    await store.set('desk', '/repo', 'text');
    await store.set('desk', '/repo', '   ');
    expect(await store.forDirectory('/repo', allowed)).toEqual([]);
    await store.set('desk', null, 'text');
    await store.remove('desk');
    expect(JSON.parse(await fs.readFile(path.join(dataDir, 'guest-instructions.json'), 'utf8'))).toEqual({});
  });

  test('writes in a row all land', async () => {
    await Promise.all(['a', 'b', 'c'].map((key) => store.set('desk', `/${key}`, key)));
    expect(await store.forDirectory('/b', allowed)).toEqual([{ guestId: 'desk', text: 'b' }]);
    expect(await store.forDirectory('/c', allowed)).toEqual([{ guestId: 'desk', text: 'c' }]);
  });
});

describe('extension instructions temp files', () => {
  let dataDir;
  let store;
  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'guest-instructions-'));
    store = createGuestInstructions({ dataDir });
  });
  afterEach(() => fs.rm(dataDir, { recursive: true, force: true }));

  test('never writes through a symlink planted at the predictable temp path', async () => {
    const file = path.join(dataDir, 'guest-instructions.json');
    const victim = path.join(dataDir, 'victim.txt');
    await fs.writeFile(victim, 'do not touch', 'utf8');
    // The writer used to name its temp file
    // <file>.tmp-<pid>-<Date.now()>, predictable enough to plant in
    // advance; pin the clock and plant the symlink that prediction
    // enables.
    const stamp = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(stamp);
    try {
      const planted = `${file}.tmp-${process.pid}-${stamp}`;
      await fs.symlink(victim, planted);
      await store.set('desk', '/repo', 'in the repo');
      expect(await fs.readFile(victim, 'utf8')).toBe('do not touch');
      expect((await fs.lstat(planted)).isSymbolicLink()).toBe(true);
      expect(await fs.readlink(planted)).toBe(victim);
      expect(await store.forDirectory('/repo', new Set(['desk']))).toEqual([{ guestId: 'desk', text: 'in the repo' }]);
      expect((await fs.readdir(dataDir)).sort()).toEqual(['guest-instructions.json', 'victim.txt', path.basename(planted)].sort());
    } finally {
      vi.restoreAllMocks();
    }
  });
});
