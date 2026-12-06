import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createWebhookStore } from './store.js';

const directories = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

const hook = (key = 'test') => ({
  key,
  directory: '/repo',
  name: 'test hook',
  id: 'A'.repeat(22),
  secret: 'REPRO-SECRET',
  createdAt: 1,
  log: [],
  seen: {},
});

const setup = async (overrides = {}) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'webhook-store-'));
  directories.push(dataDir);
  const store = createWebhookStore({ fsPromises: { ...fs, ...overrides }, path, dataDir });
  const reload = () => createWebhookStore({ fsPromises: fs, path, dataDir });
  return { store, reload, dataDir, file: path.join(dataDir, 'workflow-webhooks.json') };
};

describe('webhook store registry publication (#3203)', () => {
  it.skipIf(process.platform === 'win32')('does not follow a planted symlink at the old predictable temp path', async () => {
    const { store, reload, dataDir, file } = await setup();
    const victim = path.join(dataDir, 'victim.txt');
    await fs.writeFile(victim, 'CANARY');
    // The pre-#3203 writer staged through exactly this predictable path;
    // plant the trap there.
    const planted = `${file}.${process.pid}.tmp`;
    await fs.symlink(victim, planted);

    await store.update('test', () => ({ hook: hook(), result: 'saved' }));

    // Oracle: the victim is untouched, the registry is a regular file
    // holding the update, and the planted link was never consumed.
    expect(await fs.readFile(victim, 'utf8')).toBe('CANARY');
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(false);
    expect((await fs.lstat(planted)).isSymbolicLink()).toBe(true);
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(stored.hooks).toHaveLength(1);
    expect(stored.hooks[0].secret).toBe('REPRO-SECRET');
    expect((await reload().get('test'))?.key).toBe('test');

    // A subsequent update still succeeds and leaves the trap in place.
    await store.update('test', (current) => ({ hook: { ...current, name: 'renamed' }, result: 'saved' }));
    expect((await reload().get('test'))?.name).toBe('renamed');
    expect(await fs.readFile(victim, 'utf8')).toBe('CANARY');
    expect((await fs.lstat(planted)).isSymbolicLink()).toBe(true);
  });

  it('publishes the registry with mode 0600', async () => {
    const { store, file } = await setup();
    await store.update('test', () => ({ hook: hook(), result: 'saved' }));
    if (process.platform !== 'win32') {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(await fs.readFile(file, 'utf8')).hooks).toHaveLength(1);
  });

  it('cleans up its owned temp when rename fails and keeps serializing later writes', async () => {
    let failRename = true;
    const failure = new Error('rename failed');
    const { store, reload, dataDir } = await setup({
      rename: async (source, target) => {
        if (failRename) throw failure;
        await fs.rename(source, target);
      },
    });

    await expect(store.update('test', () => ({ hook: hook(), result: 'saved' }))).rejects.toBe(failure);
    // No staged temp is left behind and nothing was published.
    expect((await fs.readdir(dataDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(await reload().list()).toEqual([]);

    failRename = false;
    await store.update('test', () => ({ hook: hook(), result: 'saved' }));
    expect((await reload().get('test'))?.key).toBe('test');
    expect((await fs.readdir(dataDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
