import { describe, expect, test } from 'bun:test';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createUploadStore, readBounded, resolveUploadFiles, UploadRefusedError } from './uploads.js';

describe('upload store', () => {
  test('answers the files of a live upload by index, and nothing after two minutes', () => {
    let clock = 0;
    const store = createUploadStore({ now: () => clock });
    const file = { name: 'a.png', path: '/p/a.png', size: 3, bytes: Buffer.from('png') };
    const { token, files } = store.put([file]);

    expect(files).toEqual([{ name: 'a.png', size: 3 }]);
    expect(store.get(token, 0)).toBe(file);
    expect(store.get(token, 1)).toBeNull();
    expect(store.get('other', 0)).toBeNull();

    clock = 2 * 60 * 1000;
    expect(store.get(token, 0)).toBeNull();
  });
});

describe('bounded upload reads', () => {
  test('stops reading once the bytes actually read exceed the budget', async () => {
    // A handle that never reaches EOF, as a file growing after its size
    // check would appear: the reader must refuse after budget + 1 bytes
    // instead of buffering the whole (unbounded) contents first.
    let requested = 0;
    const endless = {
      read: async (buffer, offset, length) => {
        requested += length;
        buffer.fill(1, offset, offset + length);
        return { bytesRead: length, buffer };
      },
    };
    await expect(readBounded(endless, 1024)).rejects.toBeInstanceOf(UploadRefusedError);
    expect(requested).toBe(1025);
  });

  test('resolves in-cap files and refuses an over-cap file', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-uploads-'));
    try {
      fs.writeFileSync(path.join(directory, 'a.txt'), 'hello');
      const files = await resolveUploadFiles({ paths: ['a.txt'], directory });
      expect(files).toHaveLength(1);
      expect(files[0].bytes.toString()).toBe('hello');

      const big = path.join(directory, 'big.bin');
      fs.closeSync(fs.openSync(big, 'w'));
      fs.truncateSync(big, 25 * 1024 * 1024 + 1);
      await expect(resolveUploadFiles({ paths: ['big.bin'], directory })).rejects.toBeInstanceOf(UploadRefusedError);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('upload files', () => {
  test('takes a file whose name starts with two dots and refuses one above the session folder', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-uploads-'));
    try {
      const directory = path.join(root, 'project');
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, '..draft.txt'), 'in');
      fs.writeFileSync(path.join(root, 'secret.txt'), 'out');
      const read = (file) => resolveUploadFiles({ paths: [file], directory, tempDirectory: path.join(root, 'none') });
      expect((await read('..draft.txt')).map(({ name }) => name)).toEqual(['..draft.txt']);
      await expect(read('../secret.txt')).rejects.toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
