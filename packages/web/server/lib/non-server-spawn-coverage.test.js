import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { outerSandboxTestAdapter, wrapNonServerChildLaunch } from './protected-paths.js';
import { createContentSearchRuntime } from './fs/content-search.js';
import { checkTailscaleAvailable, startTailscaleTunnel } from './tailscale-tunnel.js';
import { createDevServerScanner } from './dev-servers/routes.js';
import { createEnvironmentRuntime } from './environment/runtime.js';
import { createEnvironmentStore } from './environment/store.js';

beforeAll(() => { outerSandboxTestAdapter.setSuspended(true); });
afterAll(() => { outerSandboxTestAdapter.setSuspended(false); });

const createFakeChild = (exitCode = 0, stdoutText = '') => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  queueMicrotask(() => {
    if (stdoutText) child.stdout.write(stdoutText);
    child.stdout.end();
    child.stderr.end();
    child.emit('close', exitCode);
  });
  return child;
};

const assertWrappedLaunch = (command, args, env, originalBinary) => {
  if (process.platform === 'darwin') {
    expect(command).toBe('/usr/bin/sandbox-exec');
    expect(args[0]).toBe('-p');
    expect(args[1]).toContain('(version 1)');
    expect(args).toContain('/bin/bash');
    expect(args).toContain('-p');
    expect(args).toContain(originalBinary);
  } else if (process.platform !== 'win32') {
    expect(args).toContain(originalBinary);
  }
  expect(env).not.toHaveProperty('OPENCODE_DB');
  expect(env).not.toHaveProperty('OPENCODE_DATA_DIR');
  expect(env).not.toHaveProperty('BASH_ENV');
};

describe('non-server auxiliary spawn boundaries enforce wrapper and env sanitization', () => {
  it('content-search (ripgrep) spawns through wrapNonServerChildLaunch with sanitized env', async () => {
    const prevDb = process.env.OPENCODE_DB;
    const prevBashEnv = process.env.BASH_ENV;
    process.env.OPENCODE_DB = '/tmp/leak/opencode.db';
    process.env.BASH_ENV = '/tmp/leak/bashenv.sh';
    const spawnSpy = vi.fn(() => createFakeChild(1));
    try {
      const runtime = createContentSearchRuntime({
        path,
        spawn: spawnSpy,
        resolveRipgrepBinary: () => '/usr/local/bin/rg',
      });
      await runtime.searchFileContents(os.tmpdir(), { query: 'needle' });
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      const [cmd, args, opts] = spawnSpy.mock.calls[0];
      assertWrappedLaunch(cmd, args, opts.env, '/usr/local/bin/rg');
    } finally {
      if (prevDb === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = prevDb;
      if (prevBashEnv === undefined) delete process.env.BASH_ENV; else process.env.BASH_ENV = prevBashEnv;
    }
  });

  it('tailscale-tunnel check and start both spawn through wrapNonServerChildLaunch with sanitized env', async () => {
    const target = {
      command: '/usr/local/bin/tailscale',
      env: { PATH: '/usr/bin:/bin', OPENCODE_DB: '/tmp/leak/opencode.db', BASH_ENV: '/tmp/evil.sh', TAILSCALE_BE_CLI: '1' },
    };
    const spawnSyncSpy = vi.fn(() => ({ status: 0, stdout: '1.80.0\n', stderr: '' }));
    const availability = checkTailscaleAvailable({ target, spawnSyncImpl: spawnSyncSpy });
    expect(availability.available).toBe(true);
    expect(spawnSyncSpy).toHaveBeenCalledTimes(1);
    {
      const [cmd, args, opts] = spawnSyncSpy.mock.calls[0];
      assertWrappedLaunch(cmd, args, opts.env, '/usr/local/bin/tailscale');
      expect(opts.env.TAILSCALE_BE_CLI).toBe('1');
    }

    const spawnSpy = vi.fn(() => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn();
      queueMicrotask(() => child.stdout.write('Available at https://demo.ts.net\n'));
      return child;
    });
    const started = await startTailscaleTunnel({ port: 3000, mode: 'funnel', httpsPort: 443, target, spawnImpl: spawnSpy });
    expect(started.getPublicUrl()).toBe('https://demo.ts.net');
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    {
      const [cmd, args, opts] = spawnSpy.mock.calls[0];
      assertWrappedLaunch(cmd, args, opts.env, '/usr/local/bin/tailscale');
    }
    started.stop();
  });

  it('dev-servers scanner spawns lsof/netstat through wrapNonServerChildLaunch with sanitized env', async () => {
    const prevDb = process.env.OPENCODE_DB;
    process.env.OPENCODE_DB = '/tmp/leak/opencode.db';
    const spawnSpy = vi.fn(() => createFakeChild(0, ''));
    try {
      const scanner = createDevServerScanner({ spawn: spawnSpy });
      await scanner.discover({ ownPorts: [] });
      expect(spawnSpy.mock.calls.length).toBeGreaterThan(0);
      const [cmd, args, opts] = spawnSpy.mock.calls[0];
      assertWrappedLaunch(cmd, args, opts.env, process.platform === 'darwin' ? 'lsof' : cmd);
    } finally {
      if (prevDb === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = prevDb;
    }
  });

  it('environment/runtime spawns project env commands through wrapNonServerChildLaunch with sanitized env', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-env-rt-'));
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const store = createEnvironmentStore({ filePath: path.join(dataDir, 'environment.json') });
    await store.updateProject('p1', { command: 'echo "{\\"FOO\\":\\"bar\\"}"' });
    const spawnSpy = vi.fn(() => createFakeChild(0, '{"FOO":"bar"}'));
    const runtime = createEnvironmentRuntime({
      store,
      listProjects: async () => [{ id: 'p1', path: root }],
      spawn: spawnSpy,
      commandBaseEnv: () => ({ PATH: '/usr/bin:/bin', OPENCODE_DB: '/tmp/leak/opencode.db', BASH_ENV: '/tmp/evil.sh' }),
      isEnterpriseMode: () => false,
    });
    const env = await runtime.applyToDirectory(root, { PATH: '/usr/bin:/bin' }, { refresh: true });
    expect(env.FOO).toBe('bar');
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnSpy.mock.calls[0];
    assertWrappedLaunch(cmd, args, opts.env, '/bin/sh');
  });

  it('keepFds: [3] preserves fd 3 (git-process IPC channel) while closing other inherited writable FDs (e.g. fd 5)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-keepfd-'));
    const kept = path.join(root, 'kept-fd3.txt');
    const closed = path.join(root, 'closed-fd5.txt');
    fs.writeFileSync(kept, '');
    fs.writeFileSync(closed, 'SENTINEL');

    const wrapped = wrapNonServerChildLaunch(
      '/bin/sh',
      ['-c', 'printf "IPC-OK" >&3; if printf "LEAK" >&5 2>/dev/null; then exit 2; fi'],
      { sandbox: false, closeExtraFds: true, keepFds: [3] },
    );
    const fd3 = fs.openSync(kept, 'r+');
    const fd5 = fs.openSync(closed, 'r+');
    try {
      const res = spawnSync(wrapped.command, wrapped.args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe', fd3, 'ignore', fd5],
      });
      expect(res.status).toBe(0);
    } finally {
      fs.closeSync(fd3);
      fs.closeSync(fd5);
    }
    expect(fs.readFileSync(kept, 'utf8')).toBe('IPC-OK');
    expect(fs.readFileSync(closed, 'utf8')).toBe('SENTINEL');
  });
});
