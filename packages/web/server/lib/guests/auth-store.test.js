import { describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  dropGuestTokens,
  forgetGuestAuth,
  getGuestAuth,
  guestAuthPersistPath,
  patchGuestAuth,
  readGuestAuthStore,
  GUEST_AUTH_STORE_READ_MAX_BYTES,
} from './auth-store.js';

describe('guestAuthPersistPath', () => {
  test('joins the instance data dir and refuses a relative path', () => {
    const dataDir = path.join(os.tmpdir(), 'oc-guest-auth-a');
    expect(guestAuthPersistPath(dataDir)).toBe(path.join(dataDir, 'guest-auth.json'));
    expect(() => guestAuthPersistPath('relative')).toThrow('absolute OpenChamber data dir');
  });
});

describe('guest auth store', () => {
  test('round-trips tokens and writes 0o600', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oc-guest-auth-'));
    const file = guestAuthPersistPath(dir);
    expect(await readGuestAuthStore(file)).toEqual({ guests: {} });
    await patchGuestAuth('clickup', {
      clientId: 'id',
      clientSecret: 'secret',
      accessToken: 'tok',
      account: 'ada',
      settings: { 'list-id': '123' },
    }, file);
    expect(await getGuestAuth('clickup', file)).toMatchObject({
      clientId: 'id',
      accessToken: 'tok',
      account: 'ada',
      settings: { 'list-id': '123' },
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    await dropGuestTokens('clickup', file);
    const after = await getGuestAuth('clickup', file);
    expect(after?.accessToken).toBeUndefined();
    expect(after?.clientId).toBe('id');
    expect(after?.settings).toEqual({ 'list-id': '123' });
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  test('forgets a guest entirely when its package is removed', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oc-guest-auth-'));
    const file = guestAuthPersistPath(dir);
    try {
      await patchGuestAuth('clickup', { clientId: 'app', clientSecret: 'secret', accessToken: 'token' }, file);
      await patchGuestAuth('other', { accessToken: 'keep' }, file);
      await forgetGuestAuth('clickup', file);
      expect(await getGuestAuth('clickup', file)).toBeNull();
      expect((await getGuestAuth('other', file))?.accessToken).toBe('keep');
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  test('treats a blank file as an empty store', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oc-guest-auth-'));
    const file = guestAuthPersistPath(dir);
    await fs.promises.writeFile(file, '', 'utf8');
    expect(await readGuestAuthStore(file)).toEqual({ guests: {} });
    await fs.promises.writeFile(file, '\uFEFF\n', 'utf8');
    expect(await readGuestAuthStore(file)).toEqual({ guests: {} });
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  test('refuses an oversized store through the Invalid path without parsing it whole', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oc-guest-auth-'));
    const file = guestAuthPersistPath(dir);
    try {
      // Schema-valid shape padded past the read cap: the bounded read
      // refuses it before any parse, so it must land on the Invalid
      // throw and never read as the empty store.
      await fs.promises.writeFile(file, `{"guests":{},"pad":"${'x'.repeat(GUEST_AUTH_STORE_READ_MAX_BYTES)}"}`, 'utf8');
      await expect(readGuestAuthStore(file)).rejects.toThrow('Invalid guest auth store');
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('refuses a FIFO at the store path promptly without blocking', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oc-guest-auth-'));
    const file = guestAuthPersistPath(dir);
    try {
      execFileSync('mkfifo', [file]);
      await expect(readGuestAuthStore(file)).rejects.toThrow('Invalid guest auth store');
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  test('refuses a corrupt store', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oc-guest-auth-'));
    const file = guestAuthPersistPath(dir);
    await fs.promises.writeFile(file, '{"guests":[]}', 'utf8');
    try {
      await readGuestAuthStore(file);
      throw new Error('should have thrown');
    } catch (error) {
      expect(String(error)).toContain('Invalid guest auth store');
    }
    await fs.promises.writeFile(file, '{', 'utf8');
    try {
      await readGuestAuthStore(file);
      throw new Error('should have thrown');
    } catch (error) {
      expect(String(error)).toContain('Invalid guest auth store');
    }
    await fs.promises.rm(dir, { recursive: true, force: true });
  });
});

describe('concurrent auth changes', () => {
  test('a refused change rejects its caller and nothing else', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oc-guest-auth-'));
    const file = guestAuthPersistPath(dir);
    await fs.promises.writeFile(file, '{', 'utf8');
    const unhandled = [];
    const record = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      await expect(patchGuestAuth('clickup', { clientId: 'id' }, file)).rejects.toThrow('Invalid guest auth store');
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  test('two patches at once both land', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oc-guest-auth-'));
    const file = guestAuthPersistPath(dir);
    try {
      await Promise.all([
        patchGuestAuth('alpha', { accessToken: 'tok-a' }, file),
        patchGuestAuth('beta', { accessToken: 'tok-b' }, file),
        patchGuestAuth('alpha', { settings: { 'list-id': '7' } }, file),
      ]);
      expect(await getGuestAuth('alpha', file)).toMatchObject({ accessToken: 'tok-a', settings: { 'list-id': '7' } });
      expect(await getGuestAuth('beta', file)).toMatchObject({ accessToken: 'tok-b' });
      expect(fs.readdirSync(dir).filter((name) => name.includes('.tmp-'))).toEqual([]);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('guest auth store temp files', () => {
  test('never writes through a symlink planted at the predictable temp path', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'oc-guest-auth-'));
    const file = guestAuthPersistPath(dir);
    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'do not touch');
    // The writer used to name its temp file
    // <store>.tmp-<pid>-<Date.now()>-<counter>, predictable enough to
    // plant in advance; pin the clock and plant the symlinks that
    // prediction enables (the counter is shared across this file's
    // writes, so cover its whole plausible range).
    const stamp = 1_700_000_000_000;
    const now = spyOn(Date, 'now').mockReturnValue(stamp);
    try {
      const planted = [];
      for (let counter = 1; counter <= 2048; counter += 1) {
        const candidate = `${file}.tmp-${process.pid}-${stamp}-${counter}`;
        fs.symlinkSync(victim, candidate);
        planted.push(path.basename(candidate));
      }
      await patchGuestAuth('clickup', { clientId: 'id', accessToken: 'tok' }, file);
      expect(fs.readFileSync(victim, 'utf8')).toBe('do not touch');
      for (const name of planted) {
        expect(fs.lstatSync(path.join(dir, name)).isSymbolicLink()).toBe(true);
      }
      expect((await getGuestAuth('clickup', file))?.accessToken).toBe('tok');
      expect(fs.readdirSync(dir).sort()).toEqual(['guest-auth.json', 'victim.txt', ...planted].sort());
    } finally {
      now.mockRestore();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });
});
