import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createArchiveStore } from './archive-store.js';

const tempDirs = [];

const makeDataDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-archive-'));
  tempDirs.push(dir);
  return dir;
};

const readFile = (dataDir) => fs.readFileSync(path.join(dataDir, 'sessions-archive.json'), 'utf8');
const writeFile = (dataDir, entries) => fs.writeFileSync(path.join(dataDir, 'sessions-archive.json'), JSON.stringify(entries), 'utf8');

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe('createArchiveStore', () => {
  it('starts empty when the file does not exist', async () => {
    const store = createArchiveStore({ dataDir: makeDataDir() });
    await expect(store.getAll()).resolves.toEqual({});
    await expect(store.entry('ses_1')).resolves.toBeUndefined();
  });

  it('tells an archive from an explicit unarchive and from a session it does not mention', async () => {
    const dataDir = makeDataDir();
    writeFile(dataDir, { ses_1: 7, ses_3: null });
    const store = createArchiveStore({ dataDir });

    await expect(store.getAll()).resolves.toEqual({ ses_1: 7, ses_3: null });
    await expect(store.entry('ses_1')).resolves.toBe(7);
    await expect(store.entry('ses_3')).resolves.toBeNull();
    await expect(store.entry('ses_4')).resolves.toBeUndefined();
  });

  it('rejects an incomplete inventory overlay and reads the saved restore on retry', async () => {
    const dataDir = makeDataDir();
    writeFile(dataDir, { ses_restored: null });
    // Reads go through an injected readFile only when the store is given one
    // (see readBoundedRaw in shared/durable-json-store.js).
    const readFileOnce = vi.fn(fs.promises.readFile).mockRejectedValueOnce(new Error('archive is temporarily unreadable'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createArchiveStore({ dataDir, fsPromises: { ...fs.promises, readFile: readFileOnce } });
    await expect(store.getAll({ requireComplete: true })).rejects.toThrow('Could not read the legacy session archive overlay');
    await expect(store.getAll({ requireComplete: true })).resolves.toEqual({ ses_restored: null });
  });

  it('drops entries that are not positive timestamps', async () => {
    const dataDir = makeDataDir();
    writeFile(dataDir, { ses_ok: 5, ses_zero: 0, ses_text: 'yesterday', ses_float: 1.5 });
    const store = createArchiveStore({ dataDir });
    await expect(store.getAll()).resolves.toEqual({ ses_ok: 5 });
  });

  it('treats a malformed file as empty and keeps a backup', async () => {
    const dataDir = makeDataDir();
    fs.writeFileSync(path.join(dataDir, 'sessions-archive.json'), '{ not json', 'utf8');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const store = createArchiveStore({ dataDir, now: () => 11 });
    await expect(store.getAll()).resolves.toEqual({});
    expect(fs.readdirSync(dataDir).some((name) => name.startsWith('sessions-archive.json.corrupt'))).toBe(true);
  });

  it('forgets entries, ignoring blank and duplicate ids, and the file keeps the rest', async () => {
    const dataDir = makeDataDir();
    writeFile(dataDir, { ses_1: 7, ses_2: 7, ses_3: null });
    const store = createArchiveStore({ dataDir });

    await expect(store.forget(['ses_1', ' ses_1 ', '', null, 'ses_3', 'ses_4'])).resolves.toEqual({ failedIds: [] });
    expect(JSON.parse(readFile(dataDir))).toEqual({ ses_2: 7 });
    await expect(createArchiveStore({ dataDir }).getAll()).resolves.toEqual({ ses_2: 7 });
  });

  it('writes nothing to forget a session it does not hold, and restores entries when the write fails', async () => {
    const dataDir = makeDataDir();
    writeFile(dataDir, { ses_1: 7 });
    const store = createArchiveStore({ dataDir });
    await store.getAll();
    const writeSpy = vi.spyOn(fs.promises, 'writeFile');
    await expect(store.forget(['ses_9'])).resolves.toEqual({ failedIds: [] });
    expect(writeSpy).not.toHaveBeenCalled();

    writeSpy.mockRejectedValueOnce(new Error('disk full'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(store.forget(['ses_1'])).resolves.toEqual({ failedIds: ['ses_1'] });
    await expect(store.entry('ses_1')).resolves.toBe(7);
  });

  it.each([
    ['timestamp', { ses_a: 1700 }],
    ['explicit-null', { ses_a: null }],
  ])('reports a cold-store target as failed while its %s overlay is unreadable, and clears it after reads recover', async (_kind, entries) => {
    const dataDir = makeDataDir();
    writeFile(dataDir, entries);
    let failing = true;
    const fsPromises = {
      ...fs.promises,
      readFile: async (...args) => {
        if (failing) {
          const error = new Error('permission denied');
          error.code = 'EACCES';
          throw error;
        }
        return fs.promises.readFile(...args);
      },
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createArchiveStore({ dataDir, fsPromises });

    // Cold store: nothing is in memory yet, so the unreadable overlay must
    // not be mistaken for "nothing to clear".
    await expect(store.forget(['ses_a'])).resolves.toEqual({ failedIds: ['ses_a'] });
    expect(JSON.parse(readFile(dataDir))).toEqual(entries);

    failing = false;
    await expect(store.forget(['ses_a'])).resolves.toEqual({ failedIds: [] });
    await expect(createArchiveStore({ dataDir }).getAll()).resolves.toEqual({});
  });

  it('treats an empty file as missing: empty store, no preservation copy', async () => {
    const dataDir = makeDataDir();
    fs.writeFileSync(path.join(dataDir, 'sessions-archive.json'), '', 'utf8');
    const store = createArchiveStore({ dataDir, now: () => 5 });
    await expect(store.getAll()).resolves.toEqual({});
    expect(fs.readdirSync(dataDir)).toEqual(['sessions-archive.json']);
  });

  it('refuses to write when a malformed file cannot be preserved', async () => {
    const dataDir = makeDataDir();
    fs.writeFileSync(path.join(dataDir, 'sessions-archive.json'), '{ not json', 'utf8');
    const archivePath = path.join(dataDir, 'sessions-archive.json');
    const fsPromises = {
      ...fs.promises,
      readFile: async (target, encoding) => {
        if (target === archivePath) return '{ not json';
        return fs.promises.readFile(target, encoding);
      },
      rename: async () => { throw new Error('rename blocked'); },
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const store = createArchiveStore({ dataDir, fsPromises });
    // The overlay could not be read or preserved, so the target is a
    // failure: the store cannot claim it cleared state it never saw.
    await expect(store.forget(['ses_1'])).resolves.toEqual({ failedIds: ['ses_1'] });
    // The malformed bytes are still live at the path, byte-identical.
    expect(readFile(dataDir)).toBe('{ not json');
  });

  it('reports every session as not forgotten while the file cannot be read, and forgets on retry', async () => {
    const dataDir = makeDataDir();
    writeFile(dataDir, { ses_1: 7, ses_2: 7 });
    vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createArchiveStore({ dataDir });

    await expect(store.forget(['ses_1', 'ses_9'])).resolves.toEqual({ failedIds: ['ses_1', 'ses_9'] });
    expect(JSON.parse(readFile(dataDir))).toEqual({ ses_1: 7, ses_2: 7 });
    await expect(store.forget(['ses_1', 'ses_9'])).resolves.toEqual({ failedIds: [] });
    expect(JSON.parse(readFile(dataDir))).toEqual({ ses_2: 7 });
  });
});
