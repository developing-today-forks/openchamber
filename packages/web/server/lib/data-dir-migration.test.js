import { describe, expect, it } from 'vitest';
import os from 'os';
import path from 'path';
import fsPromises from 'fs/promises';

import { ensureChatsDir, migrateLegacyUserDirs } from './data-dir-migration.js';

const setup = async () => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'oc-data-dir-'));
  const legacyRoot = path.join(root, 'legacy');
  const dataDir = path.join(root, 'custom');
  await fsPromises.mkdir(path.join(legacyRoot, 'projects'), { recursive: true });
  await fsPromises.writeFile(path.join(legacyRoot, 'projects', 'p.json'), '{"a":1}');
  await fsPromises.mkdir(path.join(legacyRoot, 'themes'), { recursive: true });
  return { root, legacyRoot, dataDir, cleanup: () => fsPromises.rm(root, { recursive: true, force: true }) };
};

describe('migrateLegacyUserDirs', () => {
  it('copies the user folders once into a custom data dir and leaves the originals', async () => {
    const { legacyRoot, dataDir, cleanup } = await setup();
    try {
      const warnings = [];
      const moved = await migrateLegacyUserDirs({ fsPromises, path, dataDir, legacyRoot, warn: (message) => warnings.push(message) });
      expect(moved).toEqual(['projects', 'themes']);
      expect(warnings).toEqual([]);
      expect(await fsPromises.readFile(path.join(dataDir, 'projects', 'p.json'), 'utf8')).toBe('{"a":1}');
      // The default instance keeps its own copy: a second instance must not strip it.
      expect(await fsPromises.readFile(path.join(legacyRoot, 'projects', 'p.json'), 'utf8')).toBe('{"a":1}');
      // A second start copies nothing more.
      expect(await migrateLegacyUserDirs({ fsPromises, path, dataDir, legacyRoot })).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it('never merges into a folder that already exists in the data dir', async () => {
    const { legacyRoot, dataDir, cleanup } = await setup();
    try {
      await fsPromises.mkdir(path.join(dataDir, 'projects'), { recursive: true });
      await fsPromises.writeFile(path.join(dataDir, 'projects', 'q.json'), '{}');
      const moved = await migrateLegacyUserDirs({ fsPromises, path, dataDir, legacyRoot });
      expect(moved).toEqual(['themes']);
      expect(await fsPromises.readdir(path.join(dataDir, 'projects'))).toEqual(['q.json']);
      expect(await fsPromises.readdir(path.join(legacyRoot, 'projects'))).toEqual(['p.json']);
    } finally {
      await cleanup();
    }
  });


  it('retries after a partial copy whose cleanup also fails', async () => {
    const { legacyRoot, dataDir, cleanup } = await setup();
    try {
      await fsPromises.writeFile(path.join(legacyRoot, 'projects', 'r.json'), '{"b":2}');
      let failCopy = true;
      const flaky = {
        ...fsPromises,
        cp: async (from, to, options) => {
          if (failCopy && from.endsWith('projects')) {
            // Partial tree, then the copy dies; cleanup will fail too.
            await fsPromises.mkdir(to, { recursive: true });
            await fsPromises.writeFile(path.join(to, 'p.json'), '{"a":1}');
            throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
          }
          return fsPromises.cp(from, to, options);
        },
        rm: async (target, options) => {
          if (failCopy && String(target).includes('.migrating-')) {
            throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
          }
          return fsPromises.rm(target, options);
        },
      };
      const warnings = [];
      const first = await migrateLegacyUserDirs({ fsPromises: flaky, path, dataDir, legacyRoot, warn: (m) => warnings.push(m) });
      expect(first).toEqual(['themes']);
      expect(warnings).toHaveLength(1);
      // No partial destination was published, so the next startup retries
      // and completes the migration instead of skipping it forever.
      failCopy = false;
      const second = await migrateLegacyUserDirs({ fsPromises, path, dataDir, legacyRoot });
      expect(second).toEqual(['projects']);
      expect((await fsPromises.readdir(path.join(dataDir, 'projects'))).sort()).toEqual(['p.json', 'r.json']);
    } finally {
      await cleanup();
    }
  });

  it('is a no-op when the data dir is the default root', async () => {
    const { legacyRoot, cleanup } = await setup();
    try {
      expect(await migrateLegacyUserDirs({ fsPromises, path, dataDir: legacyRoot, legacyRoot })).toEqual([]);
      expect(await fsPromises.readdir(path.join(legacyRoot, 'projects'))).toEqual(['p.json']);
    } finally {
      await cleanup();
    }
  });
});

describe('ensureChatsDir', () => {
  it('creates a missing chats folder, parents included, and leaves an existing one as it is', async () => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'oc-chats-dir-'));
    try {
      const chatsDir = path.join(root, 'openchamber', 'chats');
      expect(await ensureChatsDir({ fsPromises, chatsDir })).toBe(true);
      expect((await fsPromises.stat(chatsDir)).isDirectory()).toBe(true);

      await fsPromises.writeFile(path.join(chatsDir, 'keep.txt'), 'kept');
      expect(await ensureChatsDir({ fsPromises, chatsDir })).toBe(true);
      expect(await fsPromises.readFile(path.join(chatsDir, 'keep.txt'), 'utf8')).toBe('kept');
    } finally {
      await fsPromises.rm(root, { recursive: true, force: true });
    }
  });

  it('reports a folder it cannot create and does not throw', async () => {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'oc-chats-dir-'));
    try {
      // A file where a parent folder should be makes the folder impossible to create.
      await fsPromises.writeFile(path.join(root, 'openchamber'), '');
      const warnings = [];
      const chatsDir = path.join(root, 'openchamber', 'chats');
      expect(await ensureChatsDir({ fsPromises, chatsDir, warn: (message) => warnings.push(message) })).toBe(false);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(chatsDir);
    } finally {
      await fsPromises.rm(root, { recursive: true, force: true });
    }
  });
});
