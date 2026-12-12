import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { createTriggerStore, triggerKeyOf } from './store.js';

const entry = () => ({
  key: triggerKeyOf('/repo', 'nightly'),
  directory: '/repo',
  name: 'nightly',
  approved: 'fingerprint',
  queue: [],
});

describe('createTriggerStore update publication', () => {
  it('never follows a symlink planted at the staging temp path', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-trigger-store-'));
    try {
      const target = path.join(dataDir, 'attacker-target');
      await fs.writeFile(target, 'original');
      let planted = false;
      const fsPromises = {
        ...fs,
        writeFile: async (file, contents, options) => {
          // Plant a symlink at the first staging name the store picks,
          // simulating an attacker who guessed/observed the temp path.
          if (!planted && String(file).endsWith('.tmp')) {
            planted = true;
            await fs.symlink(target, file);
          }
          return fs.writeFile(file, contents, options);
        },
      };
      const store = createTriggerStore({ fsPromises, path, dataDir });
      await store.update(entry(), () => {});
      expect(planted).toBe(true);
      // The symlink target was not overwritten with registry contents...
      expect(await fs.readFile(target, 'utf8')).toBe('original');
      // ...and the registry itself is a regular file, not the symlink.
      const registry = path.join(dataDir, 'workflow-triggers.json');
      expect((await fs.lstat(registry)).isSymbolicLink()).toBe(false);
      const stored = JSON.parse(await fs.readFile(registry, 'utf8'));
      expect(stored.workflows).toHaveLength(1);
      expect(stored.workflows[0].approved).toBe('fingerprint');
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('removes only its own temp and preserves the error when rename fails', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-trigger-store-'));
    try {
      const failure = Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' });
      const fsPromises = { ...fs, rename: async () => { throw failure; } };
      const store = createTriggerStore({ fsPromises, path, dataDir });
      await expect(store.update(entry(), () => {})).rejects.toBe(failure);
      expect(await fs.readdir(dataDir)).toEqual([]);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
