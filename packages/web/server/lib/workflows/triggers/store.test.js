import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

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

const folders = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })));
});

// Delay registry reads so two store instances (two servers sharing one data
// folder) are forced to overlap their read-modify-publish transactions
// instead of merely racing by timing luck.
const delayedFs = {
  ...fs,
  readFile: async (file, ...rest) => {
    if (String(file).endsWith('workflow-triggers.json')) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return fs.readFile(file, ...rest);
  },
};

const namedEntry = (name, extra = {}) => ({
  key: `key-${name}`, directory: '/repo', name, approved: `fp-${name}`, queue: [], ...extra,
});

const setup = async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-trigger-store-'));
  folders.push(dataDir);
  const seed = createTriggerStore({ fsPromises: fs, path, dataDir });
  const a = createTriggerStore({ fsPromises: delayedFs, path, dataDir });
  const b = createTriggerStore({ fsPromises: delayedFs, path, dataDir });
  return { dataDir, seed, a, b };
};

describe('trigger store stale-lock reclamation (#3271)', () => {
  it('two waiters that both observe the stale owner never hold the lock together', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-trigger-store-'));
    folders.push(dataDir);
    const lockPath = path.join(dataDir, 'workflow-triggers.json.lock');
    const staleSince = 1_000_000;
    const clock = () => staleSince + 31_000;
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(path.join(lockPath, 'owner'), String(staleSince));

    // Force the interleaving from the report: both waiters read the
    // stale owner before either is allowed to reclaim it (the first two
    // owner reads rendezvous), and the second waiter's reclaim removal
    // is held until the first waiter has re-acquired the lock and
    // written its owner — the exact moment the old remove-and-retry
    // deleted the fresh lock. A reclaim that cannot remove a lock it
    // did not claim never reaches that removal, so the gate is inert
    // for it (and a later release removal finds the gate already open).
    let ownerReads = 0;
    let releaseReads;
    const bothRead = new Promise((resolve) => { releaseReads = resolve; });
    let ownerWritten;
    const freshOwnerWritten = new Promise((resolve) => { ownerWritten = resolve; });
    let lockRemovals = 0;
    const barrierFs = {
      ...delayedFs,
      readFile: async (file, ...rest) => {
        if (String(file).endsWith(path.join('workflow-triggers.json.lock', 'owner'))) {
          ownerReads += 1;
          if (ownerReads === 2) releaseReads();
          if (ownerReads <= 2) await bothRead;
        }
        return delayedFs.readFile(file, ...rest);
      },
      rm: async (file, ...rest) => {
        if (String(file) === lockPath) {
          lockRemovals += 1;
          if (lockRemovals === 2) await freshOwnerWritten;
        }
        return fs.rm(file, ...rest);
      },
      writeFile: async (file, ...rest) => {
        const result = await fs.writeFile(file, ...rest);
        if (String(file) === path.join(lockPath, 'owner')) ownerWritten();
        return result;
      },
    };

    const seed = createTriggerStore({ fsPromises: fs, path, dataDir, now: clock });
    const a = createTriggerStore({ fsPromises: barrierFs, path, dataDir, now: clock });
    const b = createTriggerStore({ fsPromises: barrierFs, path, dataDir, now: clock });
    await Promise.all([
      a.update(namedEntry('nightly'), (stored) => { stored.approved = null; }),
      b.update(namedEntry('on-merge'), (stored) => { stored.lastFire = { at: 9, index: 1, outcome: 'queued' }; }),
    ]);

    // Oracle: serialized transactions — both changes survive. If both
    // waiters had entered together, each would have read the same
    // empty registry and the later publish would have erased the
    // other's entry.
    expect((await seed.get('key-nightly'))?.approved).toBeNull();
    expect((await seed.get('key-on-merge'))?.lastFire).toMatchObject({ at: 9, outcome: 'queued' });
    // The crashed owner's lock was reclaimed and the final release
    // left no lock behind.
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a single waiter still recovers a lock abandoned by a crashed owner', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-trigger-store-'));
    folders.push(dataDir);
    const lockPath = path.join(dataDir, 'workflow-triggers.json.lock');
    const staleSince = 1_000_000;
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(path.join(lockPath, 'owner'), String(staleSince));

    const store = createTriggerStore({ fsPromises: fs, path, dataDir, now: () => staleSince + 31_000 });
    await store.update(namedEntry('nightly'), () => {});
    expect((await store.get('key-nightly'))?.name).toBe('nightly');
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('trigger store cross-process transactions (#3233)', () => {
  it('an overlapping fire record never restores a disabled approval', async () => {
    const { seed, a, b } = await setup();
    await seed.update(namedEntry('nightly'), () => {});
    await Promise.all([
      a.update(namedEntry('nightly'), (stored) => { stored.approved = null; stored.queue = []; }),
      b.update(namedEntry('nightly'), (stored) => { stored.lastFire = { at: 123, index: 0, outcome: 'started' }; }),
    ]);
    const final = await seed.get('key-nightly');
    // Oracle: the persisted-state invariant — once disabled, approval stays
    // null, and the concurrent fire record is not lost either.
    expect(final.approved).toBeNull();
    expect(final.lastFire).toMatchObject({ at: 123, outcome: 'started' });
  });

  it('concurrent updates to different entries and queue additions all survive', async () => {
    const { seed, a, b } = await setup();
    await seed.update(namedEntry('nightly'), () => {});
    await seed.update(namedEntry('on-merge'), () => {});
    await Promise.all([
      a.update(namedEntry('nightly'), (stored) => {
        stored.queue = [...stored.queue, { id: 'q1', fingerprint: 'fp-nightly', index: 0, payload: {}, at: 5 }];
      }),
      b.update(namedEntry('on-merge'), (stored) => { stored.lastFire = { at: 9, index: 1, outcome: 'queued' }; }),
    ]);
    expect((await seed.get('key-nightly')).queue.map((item) => item.id)).toEqual(['q1']);
    expect((await seed.get('key-on-merge')).lastFire).toMatchObject({ at: 9, outcome: 'queued' });
  });
});
