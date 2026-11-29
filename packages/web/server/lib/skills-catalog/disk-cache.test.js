import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DISK_CACHE_MAX_BYTES, readDiskCache, writeDiskCache } from './disk-cache.js';

const isWindows = process.platform === 'win32';

let dataDir;
let previousDataDir;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-disk-cache-'));
  previousDataDir = process.env.OPENCHAMBER_DATA_DIR;
  process.env.OPENCHAMBER_DATA_DIR = dataDir;
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.OPENCHAMBER_DATA_DIR;
  else process.env.OPENCHAMBER_DATA_DIR = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('disk cache', () => {
  it('round-trips a persisted object and answers null for a missing file', () => {
    expect(readDiskCache('cache.json')).toBeNull();

    expect(writeDiskCache('cache.json', { a: 1 })).toBe(true);
    expect(readDiskCache('cache.json')).toEqual({ a: 1 });
  });

  it('answers null for a malformed or non-object file', () => {
    fs.writeFileSync(path.join(dataDir, 'cache.json'), '{broken');
    expect(readDiskCache('cache.json')).toBeNull();

    fs.writeFileSync(path.join(dataDir, 'cache.json'), JSON.stringify([1, 2]));
    expect(readDiskCache('cache.json')).toBeNull();
  });

  it('answers null for an over-cap file instead of parsing it whole', () => {
    // Valid JSON whose size crosses the cap: rejection must come from
    // the bounded read, not from a parse failure.
    const oversized = JSON.stringify({ blob: 'x'.repeat(DISK_CACHE_MAX_BYTES) });
    fs.writeFileSync(path.join(dataDir, 'cache.json'), oversized);

    expect(readDiskCache('cache.json')).toBeNull();
  });

  it.skipIf(isWindows)('answers null for a FIFO in bounded time instead of blocking', () => {
    execFileSync('mkfifo', [path.join(dataDir, 'cache.json')]);

    expect(readDiskCache('cache.json')).toBeNull();
  });
});

describe('disk cache temp files (#2761)', () => {
  it('never writes through a symlink planted at the predictable temp path', () => {
    const victim = path.join(dataDir, 'victim.txt');
    fs.writeFileSync(victim, 'do not touch');
    // The writer used to name its temp file <file>.<pid>.<Date.now()>.tmp,
    // predictable enough to plant in advance; pin the clock and plant the
    // symlink that prediction enables.
    const stamp = 1_700_000_000_000;
    const spy = vi.spyOn(Date, 'now').mockReturnValue(stamp);
    try {
      const planted = path.join(dataDir, `cache.json.${process.pid}.${stamp}.tmp`);
      fs.symlinkSync(victim, planted);
      expect(writeDiskCache('cache.json', { entry: { value: 1 } })).toBe(true);
      expect(fs.readFileSync(victim, 'utf8')).toBe('do not touch');
      expect(fs.lstatSync(planted).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(planted)).toBe(victim);
      expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'cache.json'), 'utf8'))).toEqual({ entry: { value: 1 } });
      expect(fs.readdirSync(dataDir).filter((entry) => entry.endsWith('.tmp') && entry !== path.basename(planted))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});
