import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createTriggerStore } from './store.js';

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

const entry = (name, extra = {}) => ({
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

describe('trigger store cross-process transactions (#3233)', () => {
  it('an overlapping fire record never restores a disabled approval', async () => {
    const { seed, a, b } = await setup();
    await seed.update(entry('nightly'), () => {});
    await Promise.all([
      a.update(entry('nightly'), (stored) => { stored.approved = null; stored.queue = []; }),
      b.update(entry('nightly'), (stored) => { stored.lastFire = { at: 123, index: 0, outcome: 'started' }; }),
    ]);
    const final = await seed.get('key-nightly');
    // Oracle: the persisted-state invariant — once disabled, approval stays
    // null, and the concurrent fire record is not lost either.
    expect(final.approved).toBeNull();
    expect(final.lastFire).toMatchObject({ at: 123, outcome: 'started' });
  });

  it('concurrent updates to different entries and queue additions all survive', async () => {
    const { seed, a, b } = await setup();
    await seed.update(entry('nightly'), () => {});
    await seed.update(entry('on-merge'), () => {});
    await Promise.all([
      a.update(entry('nightly'), (stored) => {
        stored.queue = [...stored.queue, { id: 'q1', fingerprint: 'fp-nightly', index: 0, payload: {}, at: 5 }];
      }),
      b.update(entry('on-merge'), (stored) => { stored.lastFire = { at: 9, index: 1, outcome: 'queued' }; }),
    ]);
    expect((await seed.get('key-nightly')).queue.map((item) => item.id)).toEqual(['q1']);
    expect((await seed.get('key-on-merge')).lastFire).toMatchObject({ at: 9, outcome: 'queued' });
  });
});
