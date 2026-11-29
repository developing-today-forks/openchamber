import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTrackedItemsPersistence } from './persistence.js';
import { promises as fs } from 'node:fs';


describe('tracked-items persistence', () => {
  let dataDir;
  let fsMock;

  beforeEach(async () => {
    dataDir = join(tmpdir(), `tracked-items-test-${Date.now()}`);
    await fs.mkdir(dataDir, { recursive: true });
    fsMock = fs;
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it('returns empty array when file is missing', async () => {
    const persistence = createTrackedItemsPersistence({ dataDir, fs: fsMock });
    const result = await persistence.load();
    expect(result).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('returns empty array when file is a FIFO', async () => {
    const filePath = join(dataDir, 'tracked-items.json');
    execFileSync('mkfifo', [filePath]);

    const persistence = createTrackedItemsPersistence({ dataDir, fs: fsMock });
    await expect(persistence.load()).resolves.toEqual([]);
  });

  it('returns empty array when file is oversized (> 8 MiB)', async () => {
    const filePath = join(dataDir, 'tracked-items.json');
    // Create a file larger than 8 MiB
    const largeContent = 'x'.repeat(9 * 1024 * 1024); // 9 MiB
    await fs.writeFile(filePath, largeContent, 'utf8');
    
    const persistence = createTrackedItemsPersistence({ dataDir, fs: fsMock });
    const result = await persistence.load();
    expect(result).toEqual([]);
  });

  it('throws when the file does not parse, so the caller logs the corruption', async () => {
    const filePath = join(dataDir, 'tracked-items.json');
    await fs.writeFile(filePath, 'not valid json', 'utf8');

    const persistence = createTrackedItemsPersistence({ dataDir, fs: fsMock });
    await expect(persistence.load()).rejects.toThrow(/does not parse as JSON/);
  });

  it('uses the injected filesystem for both bounded reads and atomic writes', async () => {
    const filePath = join(dataDir, 'tracked-items.json');
    const original = [
      {
        item: { owner: 'owner', repo: 'repo', number: 1, provider: 'github', kind: 'issue' },
        state: { state: 'open' },
        fetchedAt: 1,
      },
    ];
    const updated = [
      {
        item: { owner: 'owner', repo: 'repo', number: 2, provider: 'github', kind: 'issue' },
        state: { state: 'closed' },
        fetchedAt: 2,
      },
    ];
    const files = new Map([[filePath, JSON.stringify({ version: 1, items: original })]]);
    const fakeFs = createFakeFs(files);
    const persistence = createTrackedItemsPersistence({ dataDir, fs: fakeFs });

    expect(await persistence.load()).toEqual(original);
    await persistence.save(updated);
    expect(await persistence.load()).toEqual(updated);
    expect([...files.keys()]).toEqual([filePath]);
  });

  it('returns empty array when file has wrong version', async () => {
    const filePath = join(dataDir, 'tracked-items.json');
    await fs.writeFile(filePath, JSON.stringify({ version: 999, items: [] }), 'utf8');
    
    const persistence = createTrackedItemsPersistence({ dataDir, fs: fsMock });
    const result = await persistence.load();
    expect(result).toEqual([]);
  });

  it('returns empty array when items is not an array', async () => {
    const filePath = join(dataDir, 'tracked-items.json');
    await fs.writeFile(filePath, JSON.stringify({ version: 1, items: 'not an array' }), 'utf8');
    
    const persistence = createTrackedItemsPersistence({ dataDir, fs: fsMock });
    const result = await persistence.load();
    expect(result).toEqual([]);
  });

  it('restores valid tracked items correctly', async () => {
    const filePath = join(dataDir, 'tracked-items.json');
    const validData = {
      version: 1,
      items: [
        {
          item: { owner: 'owner', repo: 'repo', number: 1, provider: 'github', kind: 'issue' },
          state: { state: 'open' },
          fetchedAt: Date.now(),
        },
      ],
    };
    await fs.writeFile(filePath, JSON.stringify(validData), 'utf8');
    
    const persistence = createTrackedItemsPersistence({ dataDir, fs: fsMock });
    const result = await persistence.load();
    expect(result).toHaveLength(1);
    expect(result[0].item).toEqual(validData.items[0].item);
    expect(result[0].state).toEqual(validData.items[0].state);
    expect(result[0].fetchedAt).toEqual(validData.items[0].fetchedAt);
  });

  it('filters out items with invalid structure', async () => {
    const filePath = join(dataDir, 'tracked-items.json');
    const data = {
      version: 1,
      items: [
        {
          item: { owner: 'owner', repo: 'repo', number: 1, provider: 'github', kind: 'issue' },
          state: { state: 'open' },
          fetchedAt: Date.now(),
        },
        {
          // Invalid item - missing required fields
          item: null,
          state: null,
          fetchedAt: Date.now(),
        },
        {
          // Invalid item - missing fetchedAt
          item: { owner: 'owner2', repo: 'repo2', number: 2, provider: 'github', kind: 'pull' },
          state: { state: 'open' },
          fetchedAt: 'not a number',
        },
      ],
    };
    await fs.writeFile(filePath, JSON.stringify(data), 'utf8');
    
    const persistence = createTrackedItemsPersistence({ dataDir, fs: fsMock });
    const result = await persistence.load();
    // Should only have the valid item
    expect(result).toHaveLength(1);
  });

  it('filters out items with non-plain state', async () => {
    const filePath = join(dataDir, 'tracked-items.json');
    const data = {
      version: 1,
      items: [
        {
          item: { owner: 'owner', repo: 'repo', number: 1, provider: 'github', kind: 'issue' },
          state: { state: 'open' },
          fetchedAt: Date.now(),
        },
        {
          item: { owner: 'owner2', repo: 'repo2', number: 2, provider: 'github', kind: 'pull' },
          state: 'not a plain object', // Invalid state
          fetchedAt: Date.now(),
        },
      ],
    };
    await fs.writeFile(filePath, JSON.stringify(data), 'utf8');
    
    const persistence = createTrackedItemsPersistence({ dataDir, fs: fsMock });
    const result = await persistence.load();
    // Should have both items, but the second one has state set to null
    expect(result).toHaveLength(2);
    expect(result[0].state).toEqual({ state: 'open' });
    expect(result[1].state).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('ignores a symlink pre-planted at the legacy predictable tmp path', async () => {
    const filePath = join(dataDir, 'tracked-items.json');
    const targetPath = join(dataDir, 'attacker.txt');
    const prior = JSON.stringify({ version: 1, items: [] });
    await fs.writeFile(filePath, prior, 'utf8');
    await fs.writeFile(targetPath, 'attacker-owned', 'utf8');
    await fs.symlink(targetPath, `${filePath}.${process.pid}.tmp`);

    const persistence = createTrackedItemsPersistence({ dataDir, fs: fsMock });
    // The temp name is unpredictable now (#2806), so the planted link is
    // never used: the save succeeds through a temp of its own instead of
    // failing closed against the predictable name.
    await persistence.save([]);

    // No payload bytes reached the link target, the store path was not
    // replaced by the symlink, the planted link itself is untouched, and
    // the saved envelope is what the next load reads.
    expect(await fs.readFile(targetPath, 'utf8')).toBe('attacker-owned');
    expect((await fs.lstat(filePath)).isSymbolicLink()).toBe(false);
    expect((await fs.lstat(`${filePath}.${process.pid}.tmp`)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(filePath, 'utf8')).toBe(JSON.stringify({ version: 1, items: [] }));
    await expect(persistence.load()).resolves.toEqual([]);
  });
});

function createFakeFs(files) {
  return {
    async open(filePath) {
      const content = files.get(filePath);
      if (content === undefined) {
        const error = new Error('File not found');
        error.code = 'ENOENT';
        throw error;
      }
      const buffer = Buffer.from(content);
      return {
        async stat() {
          return { isFile: () => true, size: buffer.length };
        },
        async read(target, offset, length, position) {
          const chunk = buffer.subarray(position, position + length);
          chunk.copy(target, offset);
          return { bytesRead: chunk.length };
        },
        async close() {},
      };
    },
    async writeFile(filePath, contents) {
      files.set(filePath, contents);
    },
    async rename(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
    },
  };
}

// ---- upstream tests ----

const item = { provider: 'linear', kind: 'work-item', identifier: 'OPE-1' };

// The store reads through the bounded reader, which opens the file and reads
// it in chunks; this handle serves `contents` that way.
const handleFor = (contents) => {
  const bytes = Buffer.from(contents);
  return {
    stat: async () => ({ isFile: () => true, size: bytes.length }),
    read: async (buffer, offset, length, position) => ({ bytesRead: bytes.copy(buffer, offset, position, position + length) }),
    close: async () => {},
  };
};

const persistenceWith = (contents) => createTrackedItemsPersistence({
  dataDir: '/data',
  fs: {
    open: vi.fn(async () => handleFor(contents)),
    writeFile: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
  },
});

describe('tracked item persistence', () => {
  it('keeps arbitrary cached state and drops invalid records independently', async () => {
    const state = { state: { type: 'completed' }, checks: 'legacy', future: { flag: true } };
    const persistence = persistenceWith(JSON.stringify({
      version: 1,
      items: [
        { item, state, fetchedAt: 123 },
        null,
        { item: null, state, fetchedAt: 124 },
        { item, state, fetchedAt: '125' },
        { item: { provider: 'missing', kind: 'pull' }, state, fetchedAt: 126 },
        { item, state: [], fetchedAt: 127 },
        { item, fetchedAt: 128 },
      ],
    }));
    await expect(persistence.load()).resolves.toEqual([
      { item, state, fetchedAt: 123 },
      { item, state: null, fetchedAt: 127 },
      { item, state: null, fetchedAt: 128 },
    ]);
  });

  it('returns no records for unsupported files and propagates malformed JSON', async () => {
    for (const value of [null, [], 1, { version: 2, items: [] }, { version: 1, items: {} }]) {
      await expect(persistenceWith(JSON.stringify(value)).load()).resolves.toEqual([]);
    }
    await expect(persistenceWith('{').load()).rejects.toThrow('does not parse as JSON');
  });

  it('treats only a missing file as an empty cache', async () => {
    const open = vi.fn();
    const persistence = createTrackedItemsPersistence({ dataDir: '/data', fs: { open } });
    open.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    await expect(persistence.load()).resolves.toEqual([]);
    const failure = Object.assign(new Error('denied'), { code: 'EACCES' });
    open.mockRejectedValueOnce(failure);
    await expect(persistence.load()).rejects.toBe(failure);
  });

  it('writes the unchanged envelope through a sibling temporary file', async () => {
    const fs = { writeFile: vi.fn(async () => {}), rename: vi.fn(async () => {}) };
    const persistence = createTrackedItemsPersistence({ dataDir: '/data', fs });
    const items = [{ key: 'linear|OPE-1', item, state: { future: true }, fetchedAt: 123 }];
    await persistence.save(items);
    expect(fs.writeFile).toHaveBeenCalledTimes(1);
    const [temporary, payload, options] = fs.writeFile.mock.calls[0];
    // The temp name is the store path plus a pid and an unpredictable
    // suffix (#2806): never the predictable <file>.<pid>.tmp shape.
    expect(temporary.startsWith(`/data/tracked-items.json.${process.pid}.`)).toBe(true);
    expect(temporary.endsWith('.tmp')).toBe(true);
    const suffix = temporary.slice(`/data/tracked-items.json.${process.pid}.`.length, -'.tmp'.length);
    expect(suffix).toMatch(/^[0-9a-f]{16}$/);
    expect(payload).toBe(JSON.stringify({ version: 1, items }));
    expect(options).toEqual({ encoding: 'utf8', flag: 'wx' });
    expect(fs.rename).toHaveBeenCalledWith(temporary, '/data/tracked-items.json');
  });

  it('removes its temp file when the rename fails, so the next save still succeeds (#2806)', async () => {
    const dataDir = await fs.mkdtemp(join(tmpdir(), 'tracked-items-rename-failure-'));
    try {
      const persistence = createTrackedItemsPersistence({ dataDir, fs });
      const items = [{ item, state: null, fetchedAt: 1 }];
      const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('no space left'), { code: 'ENOSPC' }));
      try {
        await expect(persistence.save(items)).rejects.toThrow('no space left');
      } finally {
        renameSpy.mockRestore();
      }
      const leftovers = (await fs.readdir(dataDir)).filter((name) => name.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
      await persistence.save(items);
      await expect(persistence.load()).resolves.toEqual(items);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
