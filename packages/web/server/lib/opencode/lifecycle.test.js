import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { shortenTimer } from '../../../test/short-deadlines.js';
import { injectedEnvKeys } from '../injected-env.js';

const spawnMock = vi.fn();
const spawnSyncMock = vi.fn();
const recordStartupPerformanceMock = vi.fn();
// The managed-servers read verifies recorded pids through an async `ps`
// read (execFile in lifecycle.js). Tests steer it by setting
// `recordedProcessCommand`; the callback shape matches the real execFile,
// so lifecycle's async wrapper resolves with this stdout.
let recordedProcessCommand = '';
const defaultExecFileImpl = (file, args, options, callback) => {
  if (typeof callback === 'function') callback(null, recordedProcessCommand, '');
};
const execFileMock = vi.fn(defaultExecFileImpl);

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
  spawnSync: spawnSyncMock,
  // `managed-process-registry.js` (imported transitively via lifecycle.js)
  // calls `promisify(execFile)` at module load, so the mock must expose a
  // function here. Lifecycle tests don't exercise the reaper path; the
  // registry's best-effort writes are no-ops on errors.
  execFile: execFileMock,
}));
vi.mock('../diagnostics/startup-performance.js', () => ({
  recordStartupPerformance: recordStartupPerformanceMock,
}));

const {
  createOpenCodeLifecycleRuntime,
  getBoundedTextTail,
  parsePositiveInt,
  resolveHealthCheckIntervalOverrideMs,
  resolveHealthCheckTimeoutMs,
} = await import('./lifecycle.js');
const { UnsupportedSharedServiceError } = await import('./shared-service.js');
const { registerSettingsUtilityRoutes } = await import('../server-frame/core-routes.js');
const { createServerDiagnosticJournal } = await import('../diagnostics/server-journal.js');
const {
  appendGeneration,
  createEmptyManagedOpenCodeStore,
  currentRecordFromManagedStore,
  MANAGED_OPENCODE_STORE_MAX_BYTES,
  readManagedOpenCodeStore,
  resolveManagedOpenCodeStorePaths,
  writeManagedOpenCodeStore,
} = await import('./managed-opencode-state.js');

describe('getBoundedTextTail', () => {
  it('returns the value whole when it fits', () => {
    expect(getBoundedTextTail(String.fromCharCode(0x20ac) + 'z'.repeat(100), 103)).toBe(String.fromCharCode(0x20ac) + 'z'.repeat(100));
    expect(getBoundedTextTail('short', 32 * 1024)).toBe('short');
  });

  it('aligns the byte cut to a UTF-8 boundary, losing at most the straddling character (#2033)', () => {
    const value = 'a'.repeat(50) + String.fromCharCode(0x20ac) + 'b'.repeat(50);
    // Byte length 103; a 52-byte tail starts on the euro sign's second
    // byte, a 53-byte tail starts exactly on its lead byte.
    expect(getBoundedTextTail(value, 52)).toBe('b'.repeat(50));
    expect(getBoundedTextTail(value, 52)).not.toContain(String.fromCharCode(0xfffd));
    expect(getBoundedTextTail(value, 53)).toBe(String.fromCharCode(0x20ac) + 'b'.repeat(50));
  });
});

describe('health-check timer readers', () => {
  it('accepts the timer maximum and ordinary values for the timeout reader', () => {
    expect(resolveHealthCheckTimeoutMs({})).toBe(5000);
    expect(resolveHealthCheckTimeoutMs({ OPENCHAMBER_OPENCODE_HEALTH_TIMEOUT_MS: '250' })).toBe(250);
    expect(resolveHealthCheckTimeoutMs({ OPENCHAMBER_OPENCODE_HEALTH_TIMEOUT_MS: '2147483647' })).toBe(2_147_483_647);
  });

  it('falls back to the default above the timer maximum and for unsafe integers (timeout reader)', () => {
    expect(resolveHealthCheckTimeoutMs({ OPENCHAMBER_OPENCODE_HEALTH_TIMEOUT_MS: '3000000000' })).toBe(5000);
    expect(resolveHealthCheckTimeoutMs({ OPENCHAMBER_OPENCODE_HEALTH_TIMEOUT_MS: '9007199254740993' })).toBe(5000);
  });

  it("keeps positive-only semantics for the timeout reader: '0' falls back to the default", () => {
    expect(resolveHealthCheckTimeoutMs({ OPENCHAMBER_OPENCODE_HEALTH_TIMEOUT_MS: '0' })).toBe(5000);
  });

  it('accepts the timer maximum and an explicit zero for the interval override reader', () => {
    expect(resolveHealthCheckIntervalOverrideMs({})).toBe(0);
    expect(resolveHealthCheckIntervalOverrideMs({ OPENCHAMBER_OPENCODE_HEALTH_INTERVAL_MS: '0' })).toBe(0);
    expect(resolveHealthCheckIntervalOverrideMs({ OPENCHAMBER_OPENCODE_HEALTH_INTERVAL_MS: '1000' })).toBe(1000);
    expect(resolveHealthCheckIntervalOverrideMs({ OPENCHAMBER_OPENCODE_HEALTH_INTERVAL_MS: '2147483647' })).toBe(
      2_147_483_647
    );
  });

  it('falls back to zero above the timer maximum and for unsafe integers (interval override reader)', () => {
    expect(resolveHealthCheckIntervalOverrideMs({ OPENCHAMBER_OPENCODE_HEALTH_INTERVAL_MS: '3000000000' })).toBe(0);
    expect(resolveHealthCheckIntervalOverrideMs({ OPENCHAMBER_OPENCODE_HEALTH_INTERVAL_MS: '9007199254740993' })).toBe(0);
  });
});

const originalOpencodeBinary = process.env.OPENCODE_BINARY;
const originalPath = process.env.PATH;
const originalFetch = globalThis.fetch;
const tempDataDirs = [];
const runtimeStates = [];
let activeLogPath = null;

beforeEach(() => { vi.stubEnv('OPENCODE_DISABLE_FILEWATCHER', '1'); });
afterEach(async () => {
  // A failed restart schedules a start retry on the real clock (5 s first). Marking every
  // runtime a test made as shutting down cancels it, so it never spawns into a later test.
  for (const state of runtimeStates.splice(0)) state.isShuttingDown = true;
  vi.unstubAllEnvs();
  spawnMock.mockReset();
  activeLogPath = null;
  await Promise.all(tempDataDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  spawnSyncMock.mockReset();
  recordedProcessCommand = '';
  execFileMock.mockReset();
  execFileMock.mockImplementation(defaultExecFileImpl);
  recordStartupPerformanceMock.mockReset();
  globalThis.fetch = originalFetch;
  if (typeof originalOpencodeBinary === 'string') {
    process.env.OPENCODE_BINARY = originalOpencodeBinary;
  } else {
    delete process.env.OPENCODE_BINARY;
  }

  if (typeof originalPath === 'string') {
    process.env.PATH = originalPath;
  } else {
    delete process.env.PATH;
  }
});

const routeToLogFile = (stream) => {
  const emit = stream.emit.bind(stream);
  stream.emit = (event, chunk) => {
    if (event === 'data' && activeLogPath) {
      fsSync.mkdirSync(path.dirname(activeLogPath), { recursive: true });
      fsSync.appendFileSync(activeLogPath, chunk);
    }
    return emit(event, chunk);
  };
};

// The managed child starts through /bin/sh, which closes the inherited socket fd before exec.
const unwrapLaunch = (command, args) => (command === '/bin/sh'
  ? { binary: args[2], args: args.slice(3) }
  : { binary: command, args });

const createMockChild = () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  routeToLogFile(child.stdout);
  routeToLogFile(child.stderr);
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 12345;
  child.kill = vi.fn(() => {
    child.signalCode = 'SIGTERM';
    queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
    return true;
  });
  return child;
};

const createRuntime = (overrides = {}, stateOverrides = {}, envOverrides = {}) => {
  const dataDir = overrides.dataDir ?? fsSync.mkdtempSync(path.join(os.tmpdir(), 'opencode-lifecycle-test-'));
  if (!overrides.dataDir) tempDataDirs.push(dataDir);
  activeLogPath = path.join(dataDir, 'managed-opencode', 'opencode.log');
  const state = {
    openCodeWorkingDirectory: '/tmp/project',
    openCodeProcess: null,
    openCodePort: null,
    openCodeBaseUrl: null,
    currentRestartPromise: null,
    isRestartingOpenCode: false,
    lastOpenCodeError: null,
    lastOpenCodeHealthFailure: null,
    lastManagedOpenCodeProcess: null,
    lastOpenCodeRestartDiagnostics: null,
    isOpenCodeReady: false,
    openCodeNotReadySince: 0,
    isExternalOpenCode: false,
    isShuttingDown: false,
    healthCheckInterval: null,
    expressApp: null,
    ...stateOverrides,
  };

  const runtime = createOpenCodeLifecycleRuntime({
    state,
    dataDir,
    env: {
      ENV_CONFIGURED_OPENCODE_PORT: 45678,
      ENV_CONFIGURED_OPENCODE_HOST: null,
      ENV_EFFECTIVE_PORT: 3001,
      ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
      ENV_SKIP_OPENCODE_START: false,
      ...envOverrides,
    },
    syncToHmrState: vi.fn(),
    syncFromHmrState: vi.fn(),
    getOpenCodeAuthHeaders: () => ({}),
    buildOpenCodeUrl: (route) => `http://127.0.0.1:45678${route}`,
    waitForReady: vi.fn(async () => true),
    applyOpencodeBinaryFromSettings: vi.fn(async () => null),
    checkOpenCodeBinary: async () => '2.0.19',
    spawnProcess: spawnMock,
    spawnSyncProcess: spawnSyncMock,
    execFileProcess: (...args) => new Promise((resolve, reject) => {
      execFileMock(...args.slice(0, 3), (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
    }),
    recordStartupPerformanceEvent: recordStartupPerformanceMock,
    ensureOpencodeCliEnv: vi.fn(() => 'opencode'),
    ensureLocalOpenCodeServerPassword: vi.fn(async () => 'password'),
    resolveManagedOpenCodeLaunchSpec: vi.fn((binary) => ({ binary, args: [], wrapperType: null })),
    setOpenCodePort: vi.fn((port) => {
      state.openCodePort = port;
    }),
    setupProxy: vi.fn(),
    clearResolvedOpenCodeBinary: vi.fn(),
    buildAugmentedPath: vi.fn(() => '/home/user/.bun/bin:/usr/local/bin:/usr/bin'),
    buildManagedOpenCodePath: vi.fn(() => '/home/user/.bun/bin:/usr/local/bin:/usr/bin'),
    // Never let a test touch the real `~/.local/share/opencode/opencode.db`.
    topUpV1SessionMigration: vi.fn(async () => ({ status: 'skipped', missing: 0, imported: 0, reason: 'no-database' })),
    getManagedOpenCodeShellEnvSnapshot: vi.fn(() => ({
      PATH: '/home/user/.bun/bin:/usr/local/bin:/usr/bin',
      SHELL_ONLY: 'yes',
      OPENCODE_PASSWORD: 'shell-password',
      OPENCODE_SERVER_PASSWORD: 'shell-password',
    })),
    ...overrides,
  });
  runtime.testState = state;
  runtimeStates.push(state);
  return runtime;
};

describe('OpenCode lifecycle', () => {
  it('uses the resolved binary directly on startup and managed restart without an env override', async () => {
    delete process.env.OPENCODE_BINARY;
    const binaries = ['/bundle one/opencode-cli/opencode', '/bundle two/opencode-cli/opencode'];
    const ensureOpencodeCliEnv = vi.fn()
      .mockReturnValueOnce(binaries[0])
      .mockReturnValueOnce(binaries[1]);
    spawnMock.mockImplementation(() => {
      const child = createMockChild();
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });
    globalThis.fetch = vi.fn(async () => ({ ok: false }));
    const runtime = createRuntime({ ensureOpencodeCliEnv });
    const firstServer = await runtime.startOpenCode();
    runtime.testState.openCodeProcess = firstServer;
    try {
      await runtime.restartOpenCode();
      expect(firstServer.signalCode).toBe('SIGTERM');
      expect(spawnMock.mock.calls.map(([command, args]) => unwrapLaunch(command, args).binary)).toEqual(binaries);
      expect(runtime.testState.lastOpenCodeLaunchDiagnostics.sourceBinary).toBe(binaries[1]);
      expect(process.env.OPENCODE_BINARY).toBeUndefined();
      for (const [, , options] of spawnMock.mock.calls) {
        expect(options.env).not.toHaveProperty('OPENCODE_BINARY');
      }
      // Credential reads take variable keys from the environment the current process got.
      expect(runtime.getManagedOpenCodeProcessEnv()).toBe(spawnMock.mock.calls[1][2].env);
      expect(runtime.getManagedOpenCodeProcessEnv()).toMatchObject({ SHELL_ONLY: 'yes' });
      expect(runtime.getManagedOpenCodeLaunch()).toEqual({
        binary: binaries[1], args: [], cwd: spawnMock.mock.calls[1][2].cwd, env: spawnMock.mock.calls[1][2].env,
        wrapperType: null,
      });
    } finally {
      await runtime.testState.openCodeProcess.close();
    }
  });

  it('readiness follows the child when another server rotates the log mid-startup', async () => {
    spawnMock.mockImplementation(() => createMockChild());
    globalThis.fetch = vi.fn(async () => ({ ok: false }));
    const runtime = createRuntime();
    const started = runtime.startOpenCode();
    await vi.waitFor(() => {
      expect(fsSync.existsSync(activeLogPath)).toBe(true);
    });
    // A second server sharing the data dir crosses the cap and rotates the
    // log; the starting child keeps writing to the renamed file via its fd.
    fsSync.renameSync(activeLogPath, `${activeLogPath}.1`);
    fsSync.appendFileSync(`${activeLogPath}.1`, 'opencode server listening on http://127.0.0.1:45678\n');
    const server = await started;
    runtime.testState.openCodeProcess = server;
    try {
      expect(server).toBeTruthy();
    } finally {
      await runtime.testState.openCodeProcess.close();
    }
  });

  it('does not pair a replacement process with its predecessor version in the managed-servers read', async () => {
    const pids = [process.pid, process.ppid];
    spawnMock.mockImplementation(() => {
      const child = createMockChild();
      child.pid = pids.shift() ?? child.pid;
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.0.19' }));
    const runtime = createRuntime();
    const firstServer = await runtime.startOpenCode();
    runtime.testState.openCodeProcess = firstServer;
    try {
      await runtime.triggerHealthCheck();
      const before = await runtime.getManagedServersSnapshot();
      expect(before.servers.find((server) => server.pid === process.pid)?.version).toBe('2.0.19');

      await runtime.restartOpenCode();

      const after = await runtime.getManagedServersSnapshot();
      const replacement = after.servers.find((server) => server.pid === process.ppid);
      expect(replacement?.status).toBe('ready');
      expect(replacement?.version).toBeNull();
    } finally {
      await runtime.testState.openCodeProcess.close();
    }
  });

  it('verifies recorded-pid identity in the managed-servers read (#638)', async () => {
    const entry = { pid: process.pid, port: 5001, binary: '/bin/opencode', startedAt: '2026-10-28T00:30:00.000Z' };
    const runtime = createRuntime({ readRegistryEntries: async () => [entry] });
    try {
      // Recycled pid: the live process at the recorded pid is unrelated.
      recordedProcessCommand = 'sleep 30\n';
      const recycled = await runtime.getManagedServersSnapshot();
      expect(recycled.servers.map((server) => server.pid)).toEqual([]);

      // Genuine recorded server: command still identifies it, port included.
      recordedProcessCommand = '/bin/opencode serve --hostname 127.0.0.1 --port 5001\n';
      const genuine = await runtime.getManagedServersSnapshot();
      expect(genuine.servers).toEqual([
        { pid: process.pid, port: 5001, directory: null, version: null, status: 'unknown', startedAt: '2026-10-28T00:30:00.000Z', sessionCount: null },
      ]);

      // A different OpenCode server whose port merely contains the recorded
      // port as a substring (50010 vs 5001) is not the recorded server.
      recordedProcessCommand = '/bin/opencode serve --hostname 127.0.0.1 --port 50010\n';
      const wrongPort = await runtime.getManagedServersSnapshot();
      expect(wrongPort.servers).toEqual([]);

      // Identity cannot be verified: no command read -> not listed.
      recordedProcessCommand = '';
      const unverifiable = await runtime.getManagedServersSnapshot();
      expect(unverifiable.servers).toEqual([]);
    } finally {
      recordedProcessCommand = '';
    }
  });

  it('reports the host-only session count for its own server in the managed-servers read', async () => {
    spawnMock.mockImplementation(() => {
      const child = createMockChild();
      child.pid = process.pid;
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.0.19' }));
    const runtime = createRuntime({
      getActiveSessionCount: () => 5,
      getActiveHostSessionCount: () => 2,
    });
    const server = await runtime.startOpenCode();
    runtime.testState.openCodeProcess = server;
    try {
      await runtime.triggerHealthCheck();
      const snapshot = await runtime.getManagedServersSnapshot();
      const own = snapshot.servers.find((entry) => entry.pid === process.pid);
      expect(own?.sessionCount).toBe(2);
    } finally {
      await runtime.testState.openCodeProcess.close();
    }
  });

  it('journals managed launch, readiness, exit and restart as fixed actions only', async () => {
    const journal = createServerDiagnosticJournal();
    spawnMock.mockImplementation(() => {
      const child = createMockChild();
      queueMicrotask(() => {
        child.stderr.emit('data', 'plugin failed: token=secret-123 /private/file\n');
        child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return child;
    });
    globalThis.fetch = vi.fn(async () => ({ ok: false }));
    const runtime = createRuntime({ diagnosticJournal: journal });
    const firstServer = await runtime.startOpenCode();
    runtime.testState.openCodeProcess = firstServer;
    try {
      await runtime.restartOpenCode();
      expect(journal.snapshot().events.map(({ action, detail }) => [action, detail])).toEqual([
        ['managed launch', 'attempt=1'],
        ['managed ready', 'attempt=1'],
        ['managed restart started', undefined],
        ['managed process exited', undefined],
        ['managed launch', 'attempt=1'],
        ['managed ready', 'attempt=1'],
        ['managed restart ready', undefined],
      ]);
      expect(spawnMock.mock.calls[0][2].env).not.toHaveProperty('OPENCODE_PRINT_LOGS');
      expect(JSON.stringify(journal.snapshot())).not.toMatch(/secret|private/);
    } finally {
      await runtime.testState.openCodeProcess.close();
    }
  });

  it('keeps OpenCode stopped when skip-start has no external target', async () => {
    const runtime = createRuntime({}, {}, {
      ENV_CONFIGURED_OPENCODE_PORT: null,
      ENV_EFFECTIVE_PORT: null,
      ENV_SKIP_OPENCODE_START: true,
    });

    await runtime.bootstrapOpenCodeAtStartup();

    expect(runtime.testState.isOpenCodeReady).toBe(false);
    expect(runtime.testState.lastOpenCodeError).toContain('Skip-start mode requires');
    expect(runtime.scheduleBootstrapRetry(vi.fn(), vi.fn())).toBe(false);
    await expect(runtime.restartOpenCode()).rejects.toThrow('Skip-start mode requires');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('records an authoritative ready terminal event for external startup', async () => {
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    const runtime = createRuntime({
      env: {
        ENV_CONFIGURED_OPENCODE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOST: null,
        ENV_EFFECTIVE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
        ENV_SKIP_OPENCODE_START: true,
      },
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
    });

    await runtime.bootstrapOpenCodeAtStartup();

    expect(recordStartupPerformanceMock).toHaveBeenCalledWith('opencode.bootstrap.ready', {
      totalDurationMs: expect.any(Number),
      outcome: 'ready',
    });
    expect(recordStartupPerformanceMock).not.toHaveBeenCalledWith(
      'opencode.bootstrap.error',
      expect.anything(),
    );
    const terminalEvents = recordStartupPerformanceMock.mock.calls.filter(([phase]) => (
      phase === 'opencode.bootstrap.ready' || phase === 'opencode.bootstrap.error'
    ));
    expect(terminalEvents).toHaveLength(1);
  });

  it('recovers an external OPENCODE_HOST connection using its configured endpoint', async () => {
    const fetchMock = vi.fn(async () => Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    globalThis.fetch = fetchMock;
    const runtime = createRuntime({}, {
      openCodePort: null,
      openCodeBaseUrl: null,
      isExternalOpenCode: true,
    }, {
      ENV_CONFIGURED_OPENCODE_PORT: null,
      ENV_CONFIGURED_OPENCODE_HOST: { origin: 'http://seamus:4095', port: 4095 },
      ENV_EFFECTIVE_PORT: 4095,
    });

    await runtime.restartOpenCode();

    expect(runtime.getManagedOpenCodeProcessEnv()).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://seamus:4095/api/info',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(runtime.testState.openCodePort).toBe(4095);
    expect(runtime.testState.openCodeBaseUrl).toBe('http://seamus:4095');
    expect(runtime.testState.lastOpenCodeError).toBeNull();
  });

  it('retains the OPENCODE_HOST port after an external re-probe fails', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      json: async () => null,
    }));
    const runtime = createRuntime({}, {
      openCodePort: 4095,
      openCodeBaseUrl: 'http://seamus:4095',
      isExternalOpenCode: true,
    }, {
      ENV_CONFIGURED_OPENCODE_PORT: null,
      ENV_CONFIGURED_OPENCODE_HOST: { origin: 'http://seamus:4095', port: 4095 },
      ENV_EFFECTIVE_PORT: 4095,
    });

    await expect(runtime.restartOpenCode()).rejects.toThrow(
      'External OpenCode server on port 4095 is not responding',
    );

    expect(runtime.testState.openCodePort).toBe(4095);
    expect(runtime.testState.openCodeBaseUrl).toBe('http://seamus:4095');
  });

  it('re-probes an external server that missed the startup readiness window', async () => {
    vi.useFakeTimers();
    let healthy = false;
    globalThis.fetch = vi.fn(async () => {
      if (!healthy) throw new Error('fetch failed');
      return Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } });
    });
    const runtime = createRuntime({ reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })) }, {}, {
      ENV_CONFIGURED_OPENCODE_PORT: null,
      ENV_CONFIGURED_OPENCODE_HOST: { origin: 'http://seamus:4095', port: 4095 },
      ENV_EFFECTIVE_PORT: 4095,
      ENV_SKIP_OPENCODE_START: true,
    });

    try {
      const bootstrap = runtime.bootstrapOpenCodeAtStartup();
      await vi.advanceTimersByTimeAsync(25_000);
      await bootstrap;
      expect(runtime.testState.isOpenCodeReady).toBe(false);

      healthy = true;
      await vi.advanceTimersByTimeAsync(5_000);

      expect(runtime.testState.isOpenCodeReady).toBe(true);
      expect(runtime.testState.lastOpenCodeError).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  const externalLateStartRuntime = (overrides = {}) => createRuntime(
    { reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })), ...overrides },
    {},
    {
      ENV_CONFIGURED_OPENCODE_PORT: null,
      ENV_CONFIGURED_OPENCODE_HOST: { origin: 'http://seamus:4095', port: 4095 },
      ENV_EFFECTIVE_PORT: 4095,
      ENV_SKIP_OPENCODE_START: true,
    },
  );
  const supportedInfo = { version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } };

  it('bounds an external re-probe whose body stalls, then recovers on a later one', async () => {
    vi.useFakeTimers();
    let mode = 'down';
    const probesAfterStartup = [];
    globalThis.fetch = vi.fn(async () => {
      if (mode === 'down') throw new Error('fetch failed');
      probesAfterStartup.push(mode);
      if (mode === 'gone') throw new Error('fetch failed');
      if (mode === 'stall') {
        // Headers now, the body only long after the probe's timeout.
        return new Response(new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(JSON.stringify(supportedInfo)));
              controller.close();
            }, 7_000);
          },
        }));
      }
      return Response.json(supportedInfo);
    });
    const runtime = externalLateStartRuntime();

    try {
      const bootstrap = runtime.bootstrapOpenCodeAtStartup();
      await vi.advanceTimersByTimeAsync(25_000);
      await bootstrap;
      expect(runtime.testState.isOpenCodeReady).toBe(false);

      mode = 'stall';
      await vi.advanceTimersByTimeAsync(5_000);
      expect(probesAfterStartup).toEqual(['stall']);
      mode = 'gone';
      // The stalled probe has given up by now; its late body must not count.
      await vi.advanceTimersByTimeAsync(9_000);
      expect(probesAfterStartup).toEqual(['stall', 'gone']);
      expect(runtime.testState.isOpenCodeReady).toBe(false);

      mode = 'healthy';
      await vi.advanceTimersByTimeAsync(1_000);

      expect(probesAfterStartup).toEqual(['stall', 'gone', 'healthy']);
      expect(runtime.testState.isOpenCodeReady).toBe(true);
      expect(runtime.testState.lastOpenCodeError).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an external re-probe answer that arrives after shutdown began', async () => {
    vi.useFakeTimers();
    let mode = 'down';
    let respond = null;
    globalThis.fetch = vi.fn(async () => {
      if (mode === 'down') throw new Error('fetch failed');
      return new Promise((resolve) => {
        respond = () => resolve({ ok: true, json: async () => supportedInfo });
      });
    });
    const syncToHmrState = vi.fn();
    const runtime = externalLateStartRuntime({ syncToHmrState });

    try {
      const bootstrap = runtime.bootstrapOpenCodeAtStartup();
      await vi.advanceTimersByTimeAsync(25_000);
      await bootstrap;
      expect(runtime.testState.isOpenCodeReady).toBe(false);

      mode = 'deferred';
      await vi.advanceTimersByTimeAsync(5_000);
      expect(respond).toBeTypeOf('function');
      const hmrSyncsBefore = syncToHmrState.mock.calls.length;

      runtime.testState.isShuttingDown = true;
      respond();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(runtime.testState.isOpenCodeReady).toBe(false);
      expect(syncToHmrState.mock.calls.length).toBe(hmrSyncsBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not treat a configured loopback OpenCode as sharing the filesystem', async () => {
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.5.1', pid: 42, urls: [], paths: { tmp: '/tmp' } }));
    const runtime = createRuntime({ reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })) }, {}, {
      ENV_CONFIGURED_OPENCODE_HOST: { origin: 'http://localhost:4095', port: 4095 },
      ENV_EFFECTIVE_PORT: 4095,
      ENV_SKIP_OPENCODE_START: true,
    });

    await runtime.bootstrapOpenCodeAtStartup();

    expect(runtime.testState.isOpenCodeReady).toBe(true);
    expect(runtime.sharesLocalFilesystem()).toBe(false);
  });

  it('attaches to an OPENCODE_HOST running OpenCode v1 instead of starting a managed server', async () => {
    const requested = [];
    globalThis.fetch = vi.fn(async (url) => {
      const href = String(url);
      requested.push(href);
      if (href.endsWith('/global/health')) return Response.json({ healthy: true, version: '1.18.32' });
      return new Response('<html>OpenCode</html>', { headers: { 'content-type': 'text/html' } });
    });
    const runtime = createRuntime({
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
    }, {}, {
      ENV_CONFIGURED_OPENCODE_PORT: null,
      ENV_CONFIGURED_OPENCODE_HOST: { origin: 'http://seamus:4095', port: 4095 },
      ENV_EFFECTIVE_PORT: 4095,
    });

    await runtime.bootstrapOpenCodeAtStartup();

    expect(spawnMock).not.toHaveBeenCalled();
    expect(requested).toContain('http://seamus:4095/global/health');
    expect(runtime.testState.isExternalOpenCode).toBe(true);
    expect(runtime.testState.isOpenCodeReady).toBe(false);
    expect(runtime.testState.openCodeBaseUrl).toBe('http://seamus:4095');
    expect(runtime.testState.openCodePort).toBe(4095);
    expect(runtime.testState.lastOpenCodeError).toContain('1.18.32');
  });

  it('warms only the last-used directory after a successful bootstrap', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-warm-'));
    const lastUsed = path.join(root, 'worktree-a');
    const otherProject = path.join(root, 'project-b');
    await fs.mkdir(lastUsed);
    await fs.mkdir(otherProject);
    const fetchMock = vi.fn(async () => Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    globalThis.fetch = fetchMock;
    const runtime = createRuntime({
      env: {
        ENV_CONFIGURED_OPENCODE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOST: null,
        ENV_EFFECTIVE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
        ENV_SKIP_OPENCODE_START: true,
      },
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
      getWarmupDirectories: vi.fn(async () => [lastUsed, otherProject]),
    });

    await runtime.bootstrapOpenCodeAtStartup();
    const warmupCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/location'));
    await expect.poll(() => warmupCalls().length).toBe(1);
    const warmups = warmupCalls().map(([url, init]) => [String(url), init.headers['x-opencode-directory']]);
    // Each warmed directory boots its whole MCP fleet on OpenCode 2 (#4018).
    // v2 reads the directory from the header, and only location routes start
    // one: `/api/session` is a global list.
    expect(warmups).toEqual([
      ['http://127.0.0.1:45678/api/location', encodeURIComponent(lastUsed)],
    ]);
    // Server-side reads without a directory of their own go to the warmed one.
    expect(await runtime.getDefaultOpenCodeDirectory()).toBe(lastUsed);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('answers null once the warmed default directory is no longer usable', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-stale-'));
    const stale = path.join(root, 'worktree-a');
    await fs.mkdir(stale);
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    const runtime = createRuntime({
      env: {
        ENV_CONFIGURED_OPENCODE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOST: null,
        ENV_EFFECTIVE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
        ENV_SKIP_OPENCODE_START: true,
      },
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
      getWarmupDirectories: vi.fn(async () => [stale]),
    });

    await runtime.bootstrapOpenCodeAtStartup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // While the directory is usable, it scopes default reads.
    expect(await runtime.getDefaultOpenCodeDirectory()).toBe(stale);

    // The project directory is removed while the server keeps running. The
    // cached default must not keep being handed to OpenCode: a stale path
    // makes every directory-scoped read answer 500 (the bug behind the quota
    // endpoints' "UnexpectedStatus: 500").
    await fs.rm(stale, { recursive: true, force: true });
    expect(await runtime.getDefaultOpenCodeDirectory()).toBeNull();

    // A path that now points at a regular file is not a directory either.
    await fs.writeFile(stale, 'x');
    expect(await runtime.getDefaultOpenCodeDirectory()).toBeNull();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('scopes default reads to the chats root while no project directory is usable', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-no-project-'));
    const chats = path.join(root, 'chats');
    const project = path.join(root, 'project');
    await fs.mkdir(chats);
    await fs.mkdir(project);
    let warmup = [];
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    const runtime = createRuntime({
      env: {
        ENV_CONFIGURED_OPENCODE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOST: null,
        ENV_EFFECTIVE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
        ENV_SKIP_OPENCODE_START: true,
      },
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
      getWarmupDirectories: vi.fn(async () => warmup),
      noProjectDirectory: chats,
    });

    await runtime.bootstrapOpenCodeAtStartup();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // No project: a read without a directory would start OpenCode over the
    // whole home, its working directory.
    expect(await runtime.getDefaultOpenCodeDirectory()).toBe(chats);
    expect(globalThis.fetch.mock.calls.filter(([url]) => String(url).endsWith('/api/location'))).toEqual([]);

    // A project opened later takes over once the warmup source names it.
    warmup = [project];
    await runtime.bootstrapOpenCodeAtStartup();
    await expect.poll(() => runtime.getDefaultOpenCodeDirectory()).toBe(project);
    await fs.rm(root, { recursive: true, force: true });
  });

  // The UI stops a chat's location once the user leaves it. A read that went
  // to the chat used last at startup would start it again, every quota poll.
  it('scopes reads without a directory to the directory the user works in now', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-current-'));
    const leftChat = path.join(root, 'left-chat');
    const current = path.join(root, 'current');
    await fs.mkdir(leftChat);
    await fs.mkdir(current);
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    const runtime = createRuntime({
      env: {
        ENV_CONFIGURED_OPENCODE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOST: null,
        ENV_EFFECTIVE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
        ENV_SKIP_OPENCODE_START: true,
      },
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
      getWarmupDirectories: vi.fn(async () => [leftChat]),
    });

    await runtime.bootstrapOpenCodeAtStartup();
    await expect.poll(() => runtime.getDefaultOpenCodeDirectory()).toBe(leftChat);

    await runtime.noteCurrentDirectory(current);
    expect(await runtime.getDefaultOpenCodeDirectory()).toBe(current);

    // A directory that is not there is never sent.
    await runtime.noteCurrentDirectory(path.join(root, 'missing'));
    expect(await runtime.getDefaultOpenCodeDirectory()).toBe(current);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('advances to a currently-valid warmup directory when the cached default goes stale', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-replace-'));
    const stale = path.join(root, 'gone');
    const surviving = path.join(root, 'still-here');
    await fs.mkdir(stale);
    await fs.mkdir(surviving);
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    // The warm pass offered both; only the first was cached as the default.
    const runtime = createRuntime({
      env: {
        ENV_CONFIGURED_OPENCODE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOST: null,
        ENV_EFFECTIVE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
        ENV_SKIP_OPENCODE_START: true,
      },
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
      getWarmupDirectories: vi.fn(async () => [stale, surviving]),
    });

    await runtime.bootstrapOpenCodeAtStartup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await runtime.getDefaultOpenCodeDirectory()).toBe(stale);

    // Removing the first still leaves a valid directory: default reads keep
    // their location scope rather than dropping it entirely.
    await fs.rm(stale, { recursive: true, force: true });
    expect(await runtime.getDefaultOpenCodeDirectory()).toBe(surviving);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('re-resolves the settings-backed default when the cached one is stale', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-refresh-'));
    const stale = path.join(root, 'old-project');
    const navigated = path.join(root, 'new-project');
    await fs.mkdir(stale);
    await fs.mkdir(navigated);
    let current = stale;
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    const runtime = createRuntime({
      env: {
        ENV_CONFIGURED_OPENCODE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOST: null,
        ENV_EFFECTIVE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
        ENV_SKIP_OPENCODE_START: true,
      },
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
      // Mirrors the real dep: the warmup source answers the settings'
      // lastDirectory, which moves as the user navigates.
      getWarmupDirectories: vi.fn(async () => [current]),
    });

    await runtime.bootstrapOpenCodeAtStartup();
    // Polling the getter before the warm pass ends would start the refresh cooldown.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await runtime.getDefaultOpenCodeDirectory()).toBe(stale);

    // The user navigated to another project while the old one vanished.
    await fs.rm(stale, { recursive: true, force: true });
    current = navigated;
    // First read drops the stale default and kicks the refresh; the next read
    // sees the re-resolved, currently-valid directory and scopes to it.
    expect(await runtime.getDefaultOpenCodeDirectory()).toBeNull();
    await expect.poll(() => runtime.getDefaultOpenCodeDirectory()).toBe(navigated);
    await fs.rm(root, { recursive: true, force: true });
  });

  // Windows chmod only toggles the read-only attribute, and root ignores the
  // permission bits, so neither can take read/execute away from a directory.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('treats a directory without read/execute permission as unusable', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-perm-'));
    const locked = path.join(root, 'locked');
    await fs.mkdir(locked);
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    const runtime = createRuntime({
      env: {
        ENV_CONFIGURED_OPENCODE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOST: null,
        ENV_EFFECTIVE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
        ENV_SKIP_OPENCODE_START: true,
      },
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
      getWarmupDirectories: vi.fn(async () => [locked]),
    });

    await runtime.bootstrapOpenCodeAtStartup();
    await expect.poll(() => runtime.getDefaultOpenCodeDirectory()).toBe(locked);

    // OpenCode answers 500 FileSystem.realPath for a directory it cannot read
    // or traverse, same as for a missing one, so it must not be sent.
    await fs.chmod(locked, 0o000);
    try {
      expect(await runtime.getDefaultOpenCodeDirectory()).toBeNull();
    } finally {
      await fs.chmod(locked, 0o755);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not scope the restart agent check to a directory that went stale', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-agent-'));
    const stale = path.join(root, 'worktree-a');
    await fs.mkdir(stale);
    const requested = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      requested.push([String(url), init?.headers?.['x-opencode-directory'] ?? null]);
      if (String(url).endsWith('/api/info')) {
        return Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } });
      }
      return Response.json({ data: [{ id: 'build' }] });
    });
    const runtime = createRuntime({
      env: {
        ENV_CONFIGURED_OPENCODE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOST: null,
        ENV_EFFECTIVE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
        ENV_SKIP_OPENCODE_START: true,
      },
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
      getWarmupDirectories: vi.fn(async () => [stale]),
    });

    await runtime.bootstrapOpenCodeAtStartup();
    await new Promise((resolve) => setTimeout(resolve, 0));

    await fs.rm(stale, { recursive: true, force: true });
    await expect(runtime.waitForAgentPresence('build', 500, 50)).resolves.toBeUndefined();

    const agentChecks = requested.filter(([url]) => url.endsWith('/api/agent'));
    expect(agentChecks.length).toBeGreaterThan(0);
    expect(agentChecks.every(([, directory]) => directory === null)).toBe(true);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('settles waitForAgentPresence within its deadline when /api/agent never answers', async () => {
    const signals = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).endsWith('/api/info')) {
        return Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } });
      }
      signals.push(init?.signal ?? null);
      // A wedged OpenCode: accepts the request and never answers, but like a
      // real fetch it rejects when the caller's signal aborts.
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const runtime = createRuntime({
      env: {
        ENV_CONFIGURED_OPENCODE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOST: null,
        ENV_EFFECTIVE_PORT: 45678,
        ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1',
        ENV_SKIP_OPENCODE_START: true,
      },
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
    });

    await runtime.bootstrapOpenCodeAtStartup();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const startedAt = Date.now();
    await expect(runtime.waitForAgentPresence('build', 500, 50)).rejects.toThrow(
      'Agent "build" not available after OpenCode restart',
    );
    // Without a per-attempt deadline the first stalled fetch never settles,
    // so the wait would hang far past its own 500 ms deadline.
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  });

  it('records an authoritative error terminal event when bootstrap fails', async () => {
    const runtime = createRuntime({
      syncFromHmrState: vi.fn(() => {
        throw new Error('bootstrap failed');
      }),
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
    });

    await runtime.bootstrapOpenCodeAtStartup();

    expect(recordStartupPerformanceMock).toHaveBeenCalledWith('opencode.bootstrap.error', {
      totalDurationMs: expect.any(Number),
      outcome: 'error',
    });
    expect(recordStartupPerformanceMock).not.toHaveBeenCalledWith(
      'opencode.bootstrap.ready',
      expect.anything(),
    );
    const terminalEvents = recordStartupPerformanceMock.mock.calls.filter(([phase]) => (
      phase === 'opencode.bootstrap.ready' || phase === 'opencode.bootstrap.error'
    ));
    expect(terminalEvents).toHaveLength(1);
  });

  describe('bootstrap retry', () => {
    const failingBootstrapRuntime = (error, stateOverrides) => createRuntime({
      syncFromHmrState: vi.fn(() => {
        throw error;
      }),
      reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
    }, stateOverrides);

    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps retrying a failed managed start at growing intervals', async () => {
      vi.useFakeTimers();
      const runtime = failingBootstrapRuntime(new Error('listener unavailable'));
      const bootstrap = vi.fn(async () => {
        await runtime.bootstrapOpenCodeAtStartup();
        runtime.scheduleBootstrapRetry(bootstrap);
      });

      await runtime.bootstrapOpenCodeAtStartup();
      expect(runtime.scheduleBootstrapRetry(bootstrap)).toBe(true);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(bootstrap).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(bootstrap).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(bootstrap).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000 + 60_000 + 60_000);
      expect(bootstrap).toHaveBeenCalledTimes(5);
    });

    it('makes a restart asked for during a retry wait for it and then really restart', async () => {
      vi.useFakeTimers();
      const runtime = failingBootstrapRuntime(new Error('listener unavailable'));
      const retryRun = Promise.withResolvers();
      await runtime.bootstrapOpenCodeAtStartup();
      runtime.scheduleBootstrapRetry(() => retryRun.promise, vi.fn());
      await vi.advanceTimersByTimeAsync(5_000);

      const child = createMockChild();
      spawnMock.mockImplementationOnce(() => {
        queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
        return child;
      });
      const restart = runtime.restartOpenCode();
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnMock).not.toHaveBeenCalled();

      retryRun.resolve();
      await vi.advanceTimersByTimeAsync(10_000);
      await restart;
      expect(spawnMock).toHaveBeenCalledTimes(1);
      await runtime.testState.openCodeProcess.close();
    });

    it('waits for a restart in flight before retrying', async () => {
      vi.useFakeTimers();
      const runtime = failingBootstrapRuntime(new Error('listener unavailable'));
      const bootstrap = vi.fn(async () => {});
      await runtime.bootstrapOpenCodeAtStartup();
      runtime.scheduleBootstrapRetry(bootstrap, vi.fn());

      const restart = Promise.withResolvers();
      runtime.testState.currentRestartPromise = restart.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(bootstrap).not.toHaveBeenCalled();

      runtime.testState.currentRestartPromise = null;
      restart.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(bootstrap).toHaveBeenCalledTimes(1);
    });

    it('starts nothing when a restart has started OpenCode before the retry fires', async () => {
      vi.useFakeTimers();
      const runtime = failingBootstrapRuntime(new Error('listener unavailable'));
      const bootstrap = vi.fn(async () => {});
      const onAlreadyRunning = vi.fn();
      await runtime.bootstrapOpenCodeAtStartup();
      runtime.scheduleBootstrapRetry(bootstrap, onAlreadyRunning);

      runtime.testState.openCodeProcess = { close: vi.fn() };
      await vi.advanceTimersByTimeAsync(5_000);

      expect(bootstrap).not.toHaveBeenCalled();
      expect(onAlreadyRunning).toHaveBeenCalledTimes(1);
    });

    it('keeps the last error readable while a retry runs', async () => {
      const backoff = shortenTimer(750, 1);
      onTestFinished(() => backoff.mockRestore());
      const startFailure = new Error('spawn opencode ENOENT');
      const applyOpencodeBinaryFromSettings = vi.fn(async () => {
        expect(runtime.testState.lastOpenCodeError).toBe('earlier failure');
        throw startFailure;
      });
      const runtime = createRuntime({
        applyOpencodeBinaryFromSettings,
        reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
      }, { lastOpenCodeError: 'earlier failure' }, { ENV_CONFIGURED_OPENCODE_PORT: null, ENV_EFFECTIVE_PORT: null });

      await runtime.bootstrapOpenCodeAtStartup();

      expect(applyOpencodeBinaryFromSettings).toHaveBeenCalled();
      expect(runtime.testState.lastOpenCodeError).toBe(startFailure.message);
    });

    it('schedules nothing after a successful start', async () => {
      const runtime = createRuntime({
        reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
      }, { openCodeProcess: { close: vi.fn() }, openCodePort: 45678 });
      await runtime.bootstrapOpenCodeAtStartup();
      expect(runtime.scheduleBootstrapRetry(vi.fn())).toBe(false);
    });

    describe('after a failed restart', () => {
      const exitedProcess = () => ({ pid: null, exitCode: 1, signalCode: null, close: vi.fn(async () => {}) });
      const failingSpawn = () => {
        const child = createMockChild();
        queueMicrotask(() => {
          child.exitCode = 1;
          child.emit('exit', 1, null);
        });
        return child;
      };
      const servingSpawn = () => {
        const child = createMockChild();
        queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
        return child;
      };
      // An in-memory registry: the default one writes through fs.promises, real
      // I/O the fake clock below cannot advance, so a failed start would settle
      // only after the test ended.
      const inMemoryRegistry = () => ({
        registerManagedProcess: vi.fn(async () => {}),
        unregisterManagedProcess: vi.fn(async () => {}),
        reapOrphanedProcesses: vi.fn(async () => ({ inspected: 0, reaped: 0 })),
        readAllEntries: vi.fn(async () => []),
        supportsRecovery: false,
      });
      const crashedRuntime = (stateOverrides = {}) => {
        globalThis.fetch = vi.fn(async () => ({ ok: false, json: async () => null }));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        return createRuntime({ managedProcessRegistry: inMemoryRegistry() }, { openCodeProcess: exitedProcess(), ...stateOverrides }, { ENV_EFFECTIVE_PORT: null });
      };

      it('keeps starting OpenCode at growing intervals until it comes up, then stops', async () => {
        vi.useFakeTimers();
        const outcomes = [false, false, false, false, false, false, true];
        spawnMock.mockImplementation(() => (outcomes.shift() ? servingSpawn() : failingSpawn()));
        const runtime = crashedRuntime();

        // Each failed restart makes its two quick attempts 750 ms apart; the wait counts from its end.
        const at = async (ms, spawns) => {
          await vi.advanceTimersByTimeAsync(ms - Date.now());
          expect(spawnMock).toHaveBeenCalledTimes(spawns);
        };
        vi.setSystemTime(0);
        void runtime.triggerHealthCheck();
        await at(2_000, 2);
        expect(runtime.testState.openCodeProcess).toBeNull();
        await at(5_500, 2);
        await at(7_000, 4);
        await at(21_000, 4);
        await at(23_000, 6);
        await at(52_000, 6);
        await at(53_000, 7);
        expect(runtime.testState.openCodeProcess).not.toBeNull();

        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(spawnMock).toHaveBeenCalledTimes(7);
        await runtime.testState.openCodeProcess.close();
      });

      it('starts the wait over at 5 seconds after OpenCode has come up once', async () => {
        vi.useFakeTimers();
        spawnMock.mockImplementation(failingSpawn);
        const runtime = crashedRuntime();
        void runtime.triggerHealthCheck();
        await vi.advanceTimersByTimeAsync(23_000);
        expect(spawnMock).toHaveBeenCalledTimes(6);

        spawnMock.mockImplementation(servingSpawn);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(spawnMock).toHaveBeenCalledTimes(7);

        spawnMock.mockImplementation(failingSpawn);
        runtime.testState.openCodeProcess = exitedProcess();
        runtime.testState.openCodePort = null;
        void runtime.triggerHealthCheck();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(spawnMock).toHaveBeenCalledTimes(9);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(spawnMock).toHaveBeenCalledTimes(11);
      });

      it('lets Restart OpenCode start it during the wait without a second start when the wait ends', async () => {
        vi.useFakeTimers();
        spawnMock.mockImplementation(failingSpawn);
        const runtime = crashedRuntime();
        void runtime.triggerHealthCheck();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(spawnMock).toHaveBeenCalledTimes(2);

        spawnMock.mockImplementation(servingSpawn);
        const manual = runtime.restartOpenCode('user-restart');
        await vi.advanceTimersByTimeAsync(1_000);
        await manual;
        expect(spawnMock).toHaveBeenCalledTimes(3);

        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(spawnMock).toHaveBeenCalledTimes(3);
        await runtime.testState.openCodeProcess.close();
      });

      it('stops trying once the server shuts down', async () => {
        vi.useFakeTimers();
        spawnMock.mockImplementation(failingSpawn);
        const runtime = crashedRuntime();
        void runtime.triggerHealthCheck();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(spawnMock).toHaveBeenCalledTimes(2);

        runtime.testState.isShuttingDown = true;
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(spawnMock).toHaveBeenCalledTimes(2);
      });

      it('adds no second retry chain when the first start is already being retried', async () => {
        vi.useFakeTimers();
        spawnMock.mockImplementation(failingSpawn);
        const runtime = crashedRuntime({ openCodeProcess: null });
        const bootstrap = vi.fn(async () => {
          await runtime.bootstrapOpenCodeAtStartup();
          runtime.scheduleBootstrapRetry(bootstrap, vi.fn());
        });
        const startup = bootstrap();
        await vi.advanceTimersByTimeAsync(2_000);
        await startup;
        expect(spawnMock).toHaveBeenCalledTimes(2);

        const manual = expect(runtime.restartOpenCode('user-restart')).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(2_000);
        await manual;
        expect(spawnMock).toHaveBeenCalledTimes(4);

        // Once the waits reach a minute, one chain starts OpenCode once a minute, two attempts each.
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        const before = spawnMock.mock.calls.length;
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(spawnMock.mock.calls.length - before).toBe(10);
      });

      it('leaves an external OpenCode that stopped answering alone', async () => {
        vi.useFakeTimers();
        const runtime = crashedRuntime({ openCodeProcess: null, isExternalOpenCode: true, openCodePort: 4096 });
        const restart = expect(runtime.restartOpenCode()).rejects.toThrow('is not responding');
        await vi.advanceTimersByTimeAsync(5_000);
        await restart;
        const probes = globalThis.fetch.mock.calls.length;

        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(globalThis.fetch).toHaveBeenCalledTimes(probes);
        expect(spawnMock).not.toHaveBeenCalled();
      });
    });

    it('does not retry a binary the user has to change, an external server or a shutdown', async () => {
      const rejected = Object.assign(new Error('binary not found'), { code: 'OPENCODE_BINARY_INVALID' });
      const cases = [
        failingBootstrapRuntime(rejected),
        failingBootstrapRuntime(new Error('down'), { isExternalOpenCode: true }),
        failingBootstrapRuntime(new Error('down'), { isShuttingDown: true }),
      ];
      for (const runtime of cases) {
        await runtime.bootstrapOpenCodeAtStartup();
        expect(runtime.scheduleBootstrapRetry(vi.fn())).toBe(false);
      }
    });
  });

  it('does not count rapid transport-triggered checks as independent health failures', async () => {
    const close = vi.fn(async () => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let now = 1;
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      json: async () => null,
    }));
    const runtime = createRuntime({ now: () => now }, {
      openCodePort: 45678,
      openCodeProcess: {
        pid: null,
        exitCode: null,
        signalCode: null,
        close,
      },
      isOpenCodeReady: true,
    });

    for (let attempt = 0; attempt < 25; attempt += 1) {
      await runtime.triggerHealthCheck();
    }

    expect(close).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);

    now += 15_000;
    await runtime.triggerHealthCheck();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('(2/20)'));
    warn.mockRestore();
  });

  it.each([
    {
      name: 'timeout',
      expectedClass: 'timeout',
      fetchResult: () => {
        const error = new Error('The operation was aborted');
        error.name = 'AbortError';
        throw error;
      },
    },
    {
      name: 'connection refusal',
      expectedClass: 'connection_refused',
      fetchResult: () => {
        const error = new Error('connect ECONNREFUSED 127.0.0.1:45678');
        error.code = 'ECONNREFUSED';
        throw error;
      },
    },
    {
      name: 'invalid JSON',
      expectedClass: 'invalid_response',
      fetchResult: () => new Response('{', { headers: { 'content-type': 'application/json' } }),
    },
  ])('classifies and stores a counted $name health failure', async ({ expectedClass, fetchResult }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    globalThis.fetch = vi.fn(fetchResult);
    const runtime = createRuntime({}, {
      openCodePort: 45678,
      openCodeProcess: {
        pid: process.pid,
        exitCode: null,
        signalCode: null,
        close: vi.fn(async () => {}),
      },
      isOpenCodeReady: true,
    });

    await runtime.triggerHealthCheck();

    expect(runtime.testState.lastOpenCodeHealthFailure).toEqual({
      class: expectedClass,
      detail: expect.any(String),
      at: expect.any(String),
      source: 'immediate',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`class=${expectedClass}`));
    warn.mockRestore();
  });

  it('tracks external OpenCode health failures and recovery without restarting it', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    globalThis.fetch = fetchMock;
    const runtime = createRuntime({}, {
      openCodePort: 45678,
      isExternalOpenCode: true,
      isOpenCodeReady: true,
    });

    await runtime.triggerHealthCheck();

    expect(runtime.testState.isOpenCodeReady).toBe(false);
    expect(runtime.testState.lastOpenCodeHealthFailure).toEqual({
      class: 'error',
      detail: expect.any(String),
      at: expect.any(String),
      source: 'immediate',
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:45678/api/info',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(spawnMock).not.toHaveBeenCalled();
    expect(runtime.testState.openCodeProcess).toBeNull();

    await runtime.triggerHealthCheck();

    expect(runtime.testState.isOpenCodeReady).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('does not wedge external health checks when the info body stalls', async () => {
    // Headers arrive at once; the body never does. The probe's abort
    // deadline must still fire while the body is being read — a real
    // fetch errors the body stream when its signal aborts — or the
    // health-check cycle promise stays pending and every later check
    // reuses it, leaving readiness frozen at its previous value.
    const stallingFetch = vi.fn(async (_url, init) => {
      const stream = new ReadableStream({
        start(controller) {
          init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    });
    globalThis.fetch = stallingFetch;
    const runtime = createRuntime({}, {
      openCodePort: 45678,
      isExternalOpenCode: true,
      isOpenCodeReady: true,
    });

    await runtime.triggerHealthCheck();

    expect(runtime.testState.isOpenCodeReady).toBe(false);
    expect(stallingFetch).toHaveBeenCalledTimes(1);

    // The cycle is not wedged: the next check issues a fresh probe and
    // readiness recovers when the server answers.
    globalThis.fetch = vi.fn().mockResolvedValue(
      Response.json({ version: '2.2.5', pid: 1, urls: [], paths: { tmp: '/tmp' } }),
    );
    await runtime.triggerHealthCheck();
    expect(runtime.testState.isOpenCodeReady).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('does not mistake a live managed process wrapper for an exited child', async () => {
    const close = vi.fn(async () => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      json: async () => null,
    }));
    const runtime = createRuntime({}, {
      openCodePort: 45678,
      openCodeProcess: {
        pid: process.pid,
        close,
      },
      isOpenCodeReady: true,
    });

    await runtime.triggerHealthCheck();

    expect(close).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('(1/20)'));
    warn.mockRestore();
  });

  it('restarts an exited managed process without waiting for the failure interval', async () => {
    const close = vi.fn(async () => {});
    const replacement = createMockChild();
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      json: async () => null,
    }));
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        replacement.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return replacement;
    });
    const runtime = createRuntime({}, {
      openCodePort: 45678,
      openCodeProcess: {
        pid: null,
        exitCode: 1,
        signalCode: null,
        close,
      },
    });

    await runtime.triggerHealthCheck();

    expect(close).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('calls onOpenCodeRestarted after a successful managed restart', async () => {
    const close = vi.fn(async () => {});
    const replacement = createMockChild();
    const onOpenCodeRestarted = vi.fn();
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      json: async () => null,
    }));
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        replacement.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return replacement;
    });
    const runtime = createRuntime({ onOpenCodeRestarted }, {
      openCodePort: 45678,
      openCodeProcess: {
        pid: null,
        exitCode: 1,
        signalCode: null,
        close,
      },
    });

    await runtime.triggerHealthCheck();

    expect(close).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    // The restart completed on a (possibly new) port — the event-stream
    // upstreams must rebind so the UI keeps receiving events (#2638).
    expect(onOpenCodeRestarted).toHaveBeenCalledTimes(1);
  });

  it('retains post-listen stderr and exited process diagnostics across restart', async () => {
    const firstChild = createMockChild();
    const replacement = createMockChild();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => null,
    }));
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        firstChild.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return firstChild;
    });
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        replacement.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return replacement;
    });
    const runtime = createRuntime();
    const server = await runtime.startOpenCode();
    runtime.testState.openCodeProcess = server;

    firstChild.stderr.emit(
      'data',
      `${'x'.repeat(40 * 1024)}\ntoken=runtime-secret\nruntime worker failed after startup\n`,
    );
    firstChild.exitCode = 7;
    firstChild.emit('exit', 7, null);

    expect(server.exitCode).toBe(7);
    expect(Buffer.byteLength(server.stderrTail)).toBeLessThanOrEqual(32 * 1024);
    expect(server.stderrTail).not.toContain('runtime-secret');
    expect(server.stderrTail).toContain('runtime worker failed after startup');

    await runtime.triggerHealthCheck();

    expect(runtime.testState.lastOpenCodeRestartDiagnostics).toEqual({
      reason: 'immediate-process-exited',
      healthFailure: null,
      process: {
        pid: 12345,
        exitCode: 7,
        signalCode: null,
        stderrTail: expect.stringContaining('runtime worker failed after startup'),
        alive: false,
      },
      busySessionCount: 0,
      at: expect.any(String),
    });
    expect(runtime.testState.lastManagedOpenCodeProcess).toEqual({
      pid: 12345,
      exitCode: 7,
      signalCode: null,
      stderrTail: expect.stringContaining('runtime worker failed after startup'),
    });

    await runtime.testState.openCodeProcess.close();
    warn.mockRestore();
  });

  it('redacts Authorization scheme credentials from stderr diagnostics', async () => {
    const firstChild = createMockChild();
    const replacement = createMockChild();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => null,
    }));
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        firstChild.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return firstChild;
    });
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        replacement.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return replacement;
    });
    const runtime = createRuntime();
    const server = await runtime.startOpenCode();
    runtime.testState.openCodeProcess = server;

    firstChild.stderr.emit(
      'data',
      'request rejected: Authorization: Basic dXNlcjpwYXNz\n'
      + 'authorization: basic bG93ZXI6Y2FzZQ==\n'
      + 'Authorization: Bearer fake-bearer-token-value\n'
      + 'falling back to basic health monitor\n'
      + 'runtime worker failed after startup\n',
    );
    firstChild.exitCode = 7;
    firstChild.emit('exit', 7, null);

    expect(server.stderrTail).not.toContain('dXNlcjpwYXNz');
    expect(server.stderrTail).not.toContain('bG93ZXI6Y2FzZQ');
    expect(server.stderrTail).not.toContain('fake-bearer-token-value');
    expect(server.stderrTail).toContain('falling back to basic health monitor');
    expect(server.stderrTail).toContain('runtime worker failed after startup');

    await runtime.triggerHealthCheck();

    const diagnosticsTail = runtime.testState.lastOpenCodeRestartDiagnostics.process.stderrTail;
    expect(diagnosticsTail).not.toContain('dXNlcjpwYXNz');
    expect(diagnosticsTail).not.toContain('bG93ZXI6Y2FzZQ');
    expect(diagnosticsTail).not.toContain('fake-bearer-token-value');
    expect(diagnosticsTail).toContain('falling back to basic health monitor');
    expect(diagnosticsTail).toContain('runtime worker failed after startup');

    await runtime.testState.openCodeProcess.close();
    warn.mockRestore();
  });

  it('does not call onOpenCodeRestarted when a managed restart fails', async () => {
    const backoff = shortenTimer(750, 1);
    onTestFinished(() => backoff.mockRestore());
    const close = vi.fn(async () => {});
    const onOpenCodeRestarted = vi.fn();
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      json: async () => null,
    }));
    spawnMock.mockImplementation(() => {
      const child = createMockChild();
      queueMicrotask(() => {
        child.emit('error', new Error('spawn failed'));
      });
      return child;
    });
    const runtime = createRuntime({ onOpenCodeRestarted }, {
      openCodePort: 45678,
      openCodeProcess: {
        pid: null,
        exitCode: 1,
        signalCode: null,
        close,
      },
    });

    // triggerHealthCheck logs instead of rethrowing; call restartOpenCode
    // directly to observe the failure result.
    await expect(runtime.restartOpenCode()).rejects.toThrow();

    expect(onOpenCodeRestarted).not.toHaveBeenCalled();
  });

  it('runs a whileStopped task between stopping and starting managed OpenCode', async () => {
    const order = [];
    const close = vi.fn(async () => { order.push('close'); });
    globalThis.fetch = vi.fn(async () => ({ ok: false, json: async () => null }));
    spawnMock.mockImplementationOnce(() => {
      order.push('spawn');
      const child = createMockChild();
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });
    const runtime = createRuntime({}, {
      openCodePort: 45678,
      openCodeProcess: { pid: null, exitCode: null, signalCode: null, close },
    });

    await runtime.restartOpenCode('opencode-upgrade', { whileStopped: async () => { order.push('task'); } });

    expect(order).toEqual(['close', 'task', 'spawn']);
    await runtime.testState.openCodeProcess.close();
  });

  it('starts managed OpenCode again when the whileStopped task fails, then reports the failure', async () => {
    globalThis.fetch = vi.fn(async () => ({ ok: false, json: async () => null }));
    spawnMock.mockImplementationOnce(() => {
      const child = createMockChild();
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });
    const runtime = createRuntime({}, {
      openCodePort: 45678,
      openCodeProcess: { pid: null, exitCode: null, signalCode: null, close: vi.fn(async () => {}) },
    });

    await expect(runtime.restartOpenCode('opencode-upgrade', {
      whileStopped: async () => { throw new Error('upgrade failed'); },
    })).rejects.toThrow('upgrade failed');

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(runtime.testState.isOpenCodeReady).toBe(true);
    expect(runtime.testState.lastOpenCodeError).toBeNull();
    await runtime.testState.openCodeProcess.close();
  });

  it('launches managed OpenCode with the managed PATH', async () => {
    delete process.env.OPENCODE_BINARY;
    const child = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return child;
    });

    const runtime = createRuntime();
    const server = await runtime.startOpenCode();
    const [command, commandArgs, options] = spawnMock.mock.calls[0];
    const { binary, args } = unwrapLaunch(command, commandArgs);

    expect(binary).toBe('opencode');
    expect(args).toEqual(['serve', '--hostname', '127.0.0.1', '--port', '45678']);
    expect(options.env.PATH).toBe('/home/user/.bun/bin:/usr/local/bin:/usr/bin');
    expect(options.env.SHELL_ONLY).toBe('yes');
    expect(options.env.OPENCODE_PASSWORD).toBe('password');
    expect(options.env.OPENCODE_SERVER_PASSWORD).toBe('password');
    expect(options.env.OPENCODE_CLIENT).toBe('openchamber');
    expect(server.exitCode).toBeNull();
    expect(server.signalCode).toBeNull();

    await server.close();
    expect(server.signalCode).toBe('SIGTERM');
  });

  it('launches the bundled server through its launch spec on every platform', async () => {
    delete process.env.OPENCODE_BINARY;
    const child = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', 'server listening on http://127.0.0.1:45678\n');
      });
      return child;
    });
    const entry = '/Applications/OpenChamber.app/Contents/Resources/opencode-server/serve.mjs';
    const runtime = createRuntime({
      ensureOpencodeCliEnv: vi.fn(() => entry),
      resolveManagedOpenCodeLaunchSpec: vi.fn((binary) => (binary === entry
        ? { binary: '/Applications/OpenChamber.app/Contents/MacOS/OpenChamber', args: [entry], env: { ELECTRON_RUN_AS_NODE: '1' }, wrapperType: 'bundled-server' }
        : { binary, args: [], wrapperType: null })),
    });

    const server = await runtime.startOpenCode();
    const [binary, args, options] = spawnMock.mock.calls[0];

    const launched = [entry, 'serve', ...(process.platform === 'win32' ? ['--stdio'] : []), '--hostname', '127.0.0.1', '--port', '45678'];
    // Outside Windows the launch goes through a shell that closes an
    // inherited socket-activation fd 3 before it execs the server.
    if (process.platform === 'win32') {
      expect(binary).toBe('/Applications/OpenChamber.app/Contents/MacOS/OpenChamber');
      expect(args).toEqual(launched);
    } else {
      expect(binary).toBe('/bin/sh');
      expect(args).toEqual(['-c', 'exec 3>&-; exec "$0" "$@"', '/Applications/OpenChamber.app/Contents/MacOS/OpenChamber', ...launched]);
    }
    expect(options.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(options.env.OPENCODE_SERVER_PASSWORD).toBe('password');

    await server.close();
  });

  it('launches managed OpenCode on the configured bind hostname', async () => {
    delete process.env.OPENCODE_BINARY;
    const child = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', 'opencode server listening on http://0.0.0.0:45678\n');
      });
      return child;
    });

    const runtime = createRuntime({}, {}, { ENV_CONFIGURED_OPENCODE_HOSTNAME: '0.0.0.0' });
    const server = await runtime.startOpenCode();
    const [command, commandArgs] = spawnMock.mock.calls[0];
    const { binary, args } = unwrapLaunch(command, commandArgs);

    expect(binary).toBe('opencode');
    expect(args).toEqual(['serve', '--hostname', '0.0.0.0', '--port', '45678']);

    await server.close();
    expect(server.signalCode).toBe('SIGTERM');
  });

  it('removes AppImage launcher entries from the managed OpenCode launch env', async () => {
    delete process.env.OPENCODE_BINARY;
    const previous = { APPDIR: process.env.APPDIR, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH };
    process.env.APPDIR = '/tmp/.mount_OpenChAbC123';
    process.env.LD_LIBRARY_PATH = '/tmp/.mount_OpenChAbC123/usr/lib:/opt/x:';
    const child = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return child;
    });

    try {
      const runtime = createRuntime();
      const server = await runtime.startOpenCode();
      const [, , options] = spawnMock.mock.calls[0];

      expect(options.env.LD_LIBRARY_PATH).toBe('/opt/x');

      await server.close();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('strips AppImage ARGV0 from managed OpenCode launch env', async () => {
    delete process.env.OPENCODE_BINARY;
    const previousArgv0 = process.env.ARGV0;
    process.env.ARGV0 = '/path/to/OpenChamber/OpenChamber-1.17.2-linux-x86_64.AppImage';
    const child = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return child;
    });

    try {
      const runtime = createRuntime({
        getManagedOpenCodeShellEnvSnapshot: vi.fn(() => ({
          PATH: '/home/user/.bun/bin:/usr/local/bin:/usr/bin',
          ARGV0: '/leaked/from/shell/snapshot.AppImage',
          SHELL_ONLY: 'yes',
        })),
      });
      const server = await runtime.startOpenCode();
      const [, , options] = spawnMock.mock.calls[0];

      expect(options.env).not.toHaveProperty('ARGV0');
      expect(options.env.SHELL_ONLY).toBe('yes');
      expect(options.env.PATH).toBe('/home/user/.bun/bin:/usr/local/bin:/usr/bin');

      await server.close();
    } finally {
      if (previousArgv0 === undefined) delete process.env.ARGV0;
      else process.env.ARGV0 = previousArgv0;
    }
  });

  it('passes the user variables to OpenCode under the variables OpenChamber owns', async () => {
    const child = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return child;
    });
    const getUserEnvironment = vi.fn(() => ({
      DATABASE_URL: 'postgres://db',
      PATH: '/opt/tools/bin',
      OPENCODE_PASSWORD: 'user-password',
      OPENCHAMBER_AGENT_TOOL_TOKEN: 'user-token',
      OPENCHAMBER_PLUGIN_KEY_FILE: '/unmanaged/key',
      OPENCHAMBER_PLUGIN_SECRETS_DIR: '/unmanaged/data',
    }));
    const getManagedOpenCodeEnv = vi.fn(async () => ({ OPENCHAMBER_AGENT_TOOL_TOKEN: 'ephemeral' }));

    const runtime = createRuntime({ getUserEnvironment, getManagedOpenCodeEnv });
    const server = await runtime.startOpenCode();
    const [, , options] = spawnMock.mock.calls[0];

    expect(options.env.DATABASE_URL).toBe('postgres://db');
    expect(options.env.OPENCHAMBER_PLUGIN_KEY_FILE).toBeUndefined();
    expect(options.env.OPENCHAMBER_PLUGIN_SECRETS_DIR).toBeUndefined();
    expect(options.env.PATH).toBe('/opt/tools/bin:/home/user/.bun/bin:/usr/local/bin:/usr/bin');
    expect(options.env.OPENCODE_PASSWORD).toBe('password');
    expect(options.env.OPENCHAMBER_AGENT_TOOL_TOKEN).toBe('ephemeral');
    expect(runtime.getManagedOpenCodeProcessEnv().DATABASE_URL).toBe('postgres://db');
    // The replaced values are recorded as OpenChamber's; the user's are not.
    const injected = injectedEnvKeys(options.env);
    for (const key of ['OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'OPENCHAMBER_AGENT_TOOL_TOKEN']) {
      expect(injected.has(key)).toBe(true);
    }
    expect(injected.has('DATABASE_URL')).toBe(false);
    expect(injected.has('PATH')).toBe(false);

    await server.close();
  });

  it('stores the PATH fallback binary when the binary resolver returns null', async () => {
    delete process.env.OPENCODE_BINARY;
    const dataDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'opencode-path-fallback-test-'));
    tempDataDirs.push(dataDir);
    const child = createMockChild();
    const resolveLaunchSpec = vi.fn((binary) => ({ binary, args: [], wrapperType: null }));
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });
    const runtime = createRuntime({
      dataDir,
      ensureOpencodeCliEnv: vi.fn(() => null),
      resolveManagedOpenCodeLaunchSpec: resolveLaunchSpec,
    });

    const server = await runtime.startOpenCode();
    const { binary } = unwrapLaunch(spawnMock.mock.calls[0][0], spawnMock.mock.calls[0][1]);
    const paths = resolveManagedOpenCodeStorePaths(dataDir);
    const persisted = currentRecordFromManagedStore(readManagedOpenCodeStore(paths.storePath));

    expect(resolveLaunchSpec).toHaveBeenCalledWith('opencode');
    expect(binary).toBe('opencode');
    expect(persisted?.binary).toBe(binary);

    await server.close();
  });

  it('adds managed OpenChamber tool environment without allowing it to replace launch invariants', async () => {
    const child = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return child;
    });
    const getManagedOpenCodeEnv = vi.fn(async () => ({
      OPENCODE_CONFIG_CONTENT: '{"plugin":["file:///tool.js"]}',
      OPENCHAMBER_PLUGIN_KEY_FILE: '/run/secrets/plugin-key',
      OPENCHAMBER_PLUGIN_SECRETS_DIR: '/managed/data',
      OPENCHAMBER_AGENT_TOOL_TOKEN: 'ephemeral',
      PATH: '/untrusted/path',
      OPENCODE_PASSWORD: 'untrusted-password',
      OPENCODE_SERVER_PASSWORD: 'untrusted-password',
    }));

    const runtime = createRuntime({ getManagedOpenCodeEnv });
    const server = await runtime.startOpenCode();
    const [, , options] = spawnMock.mock.calls[0];

    expect(getManagedOpenCodeEnv).toHaveBeenCalledOnce();
    expect(options.env.OPENCODE_CONFIG_CONTENT).toBe('{"plugin":["file:///tool.js"]}');
    expect(options.env.OPENCHAMBER_PLUGIN_KEY_FILE).toBe('/run/secrets/plugin-key');
    expect(options.env.OPENCHAMBER_PLUGIN_SECRETS_DIR).toBe('/managed/data');
    expect(options.env.OPENCHAMBER_AGENT_TOOL_TOKEN).toBe('ephemeral');
    expect(options.env.PATH).toBe('/home/user/.bun/bin:/usr/local/bin:/usr/bin');
    expect(options.env.OPENCODE_PASSWORD).toBe('password');
    expect(options.env.OPENCODE_SERVER_PASSWORD).toBe('password');

    await server.close();
  });

  it('mirrors Google credential env aliases into the managed OpenCode environment', async () => {
    const previousGemini = process.env.GEMINI_API_KEY;
    const previousGoogleGen = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    const previousGoogle = process.env.GOOGLE_API_KEY;
    process.env.GEMINI_API_KEY = 'AIza-from-gemini';
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    delete process.env.GOOGLE_API_KEY;

    try {
      const child = createMockChild();
      spawnMock.mockImplementationOnce(() => {
        queueMicrotask(() => {
          child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
        });
        return child;
      });

      const runtime = createRuntime();
      const server = await runtime.startOpenCode();
      const [, , options] = spawnMock.mock.calls[0];

      expect(options.env.GEMINI_API_KEY).toBe('AIza-from-gemini');
      expect(options.env.GOOGLE_API_KEY).toBe('AIza-from-gemini');
      expect(options.env.GOOGLE_GENERATIVE_AI_API_KEY).toBe('AIza-from-gemini');

      await server.close();
    } finally {
      if (typeof previousGemini === 'string') {
        process.env.GEMINI_API_KEY = previousGemini;
      } else {
        delete process.env.GEMINI_API_KEY;
      }
      if (typeof previousGoogleGen === 'string') {
        process.env.GOOGLE_GENERATIVE_AI_API_KEY = previousGoogleGen;
      } else {
        delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
      }
      if (typeof previousGoogle === 'string') {
        process.env.GOOGLE_API_KEY = previousGoogle;
      } else {
        delete process.env.GOOGLE_API_KEY;
      }
    }
  });

  it('falls back to buildAugmentedPath when buildManagedOpenCodePath is not provided', async () => {
    delete process.env.OPENCODE_BINARY;
    const child = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return child;
    });

    const runtime = createRuntime({
      buildManagedOpenCodePath: undefined,
      buildAugmentedPath: vi.fn(() => '/home/user/.cargo/bin:/usr/local/bin'),
    });
    const server = await runtime.startOpenCode();
    const [, , options] = spawnMock.mock.calls[0];

    expect(options.env.PATH).toBe('/home/user/.cargo/bin:/usr/local/bin');

    await server.close();
  });

  it('falls back to process.env.PATH when neither build function is provided', async () => {
    delete process.env.OPENCODE_BINARY;
    process.env.PATH = '/usr/bin:/bin';
    const child = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return child;
    });

    const runtime = createRuntime({
      buildManagedOpenCodePath: undefined,
      buildAugmentedPath: undefined,
    });
    const server = await runtime.startOpenCode();
    const [, , options] = spawnMock.mock.calls[0];

    expect(options.env.PATH).toBe('/usr/bin:/bin');

    await server.close();
  });

  it('reports the binary when managed OpenCode exits before becoming ready', async () => {
    const backoff = shortenTimer(750, 1);
    onTestFinished(() => backoff.mockRestore());
    delete process.env.OPENCODE_BINARY;
    const firstChild = createMockChild();
    const secondChild = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        firstChild.emit('exit', null, 'SIGTERM');
      });
      return firstChild;
    });
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        secondChild.emit('exit', null, 'SIGTERM');
      });
      return secondChild;
    });

    const runtime = createRuntime();

    await expect(runtime.startOpenCode()).rejects.toThrow('OpenCode process exited before serving with signal SIGTERM. Binary used: opencode. No stdout/stderr captured');
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry managed startup when the configured OpenCode binary is invalid', async () => {
    delete process.env.OPENCODE_BINARY;
    const error = new Error('Configured OpenCode binary not found: /missing/opencode');
    error.code = 'OPENCODE_BINARY_INVALID';
    const applyOpencodeBinaryFromSettings = vi.fn(async () => {
      throw error;
    });

    const runtime = createRuntime({ applyOpencodeBinaryFromSettings });

    await expect(runtime.startOpenCode()).rejects.toThrow('Configured OpenCode binary not found: /missing/opencode');
    expect(applyOpencodeBinaryFromSettings).toHaveBeenCalledTimes(1);
    expect(applyOpencodeBinaryFromSettings).toHaveBeenCalledWith({ strict: true });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('retries managed OpenCode startup once after a pre-ready exit', async () => {
    const backoff = shortenTimer(750, 1);
    onTestFinished(() => backoff.mockRestore());
    delete process.env.OPENCODE_BINARY;
    const firstChild = createMockChild();
    const secondChild = createMockChild();
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        firstChild.emit('exit', null, 'SIGTERM');
      });
      return firstChild;
    });
    spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        secondChild.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return secondChild;
    });

    const runtime = createRuntime();
    const server = await runtime.startOpenCode();

    expect(spawnMock).toHaveBeenCalledTimes(2);
    await server.close();
  });

  it('tops up the v1 session migration before spawning managed OpenCode', async () => {
    const calls = [];
    const topUpV1SessionMigration = vi.fn(() => {
      calls.push('top-up');
      return { status: 'imported', missing: 3, imported: 3 };
    });
    spawnMock.mockImplementation(() => {
      calls.push('spawn');
      const child = createMockChild();
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });
    globalThis.fetch = vi.fn(async () => ({ ok: false }));

    const getUserEnvironment = vi.fn(() => ({ XDG_DATA_HOME: '/custom/data' }));
    const runtime = createRuntime({ topUpV1SessionMigration, getUserEnvironment });
    await runtime.startOpenCode();

    expect(topUpV1SessionMigration).toHaveBeenCalledTimes(1);
    expect(topUpV1SessionMigration.mock.calls[0][0].env.XDG_DATA_HOME).toBe('/custom/data');
    expect(spawnMock.mock.calls[0][2].env.XDG_DATA_HOME).toBe('/custom/data');
    expect(calls).toEqual(['top-up', 'spawn']);
  });

});

describe('managed OpenCode restart on Windows', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('leaves a program listening on the old port running', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    // netstat shows another program listening on the port OpenCode used.
    execFileMock.mockImplementation((command, _args, _options, done) => {
      done(null, command.endsWith('NETSTAT.EXE') ? '  TCP    127.0.0.1:45678        0.0.0.0:0              LISTENING       54321\r\n' : '');
    });
    spawnMock.mockImplementation(() => {
      const child = createMockChild();
      // `serve --stdio` exits when its stdin closes.
      child.stdin = {
        destroyed: false,
        on: vi.fn(),
        end: vi.fn(() => {
          child.exitCode = 0;
          queueMicrotask(() => child.emit('close', 0, null));
        }),
      };
      queueMicrotask(() => child.stdout.emit('data', '{"url":"http://127.0.0.1:45678"}\n'));
      return child;
    });
    globalThis.fetch = vi.fn(async () => ({ ok: false }));
    const runtime = createRuntime();
    const firstServer = await runtime.startOpenCode();
    runtime.testState.openCodeProcess = firstServer;
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => (Math.abs(pid) === 54321 || realKill(pid, signal)));
    try {
      await runtime.restartOpenCode();

      expect(firstServer.exitCode).toBe(0);
      const calls = [execFileMock, spawnSyncMock, spawnMock, kill].flatMap((fn) => fn.mock.calls.map((call) => call.flat().map(String)));
      expect(calls.filter((call) => call.some((arg) => /^-?54321$/.test(arg)))).toEqual([]);
    } finally {
      kill.mockRestore();
      await runtime.testState.openCodeProcess.close();
    }
  });
});
it('shares the managed CLI preflight with desktop while startup is pending', async () => {
  let finish;
  let entered;
  const checking = new Promise(resolve => { entered = resolve; });
  const check = new Promise(resolve => { finish = resolve; });
  let checks = 0;
  const runtime = createRuntime({
    checkOpenCodeBinary: () => { checks += 1; entered(); return check; },
    ensureOpencodeCliEnv: () => '/tmp/opencode',
  });
  spawnMock.mockImplementation(() => {
    const child = createMockChild();
    queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
    return child;
  });
  expect(await runtime.getManagedOpenCodePreflight()).toBe(false);
  const starting = runtime.startOpenCode();
  await checking;
  const desktopVerdict = runtime.getManagedOpenCodePreflight();
  expect(runtime.testState.isOpenCodeReady).toBe(false);
  finish('2.2.5');
  expect(await desktopVerdict).toBe(true);
  expect(checks).toBe(1);
  const server = await starting;
  try {
    expect(await runtime.getManagedOpenCodePreflight()).toBe(true);
    runtime.testState.isExternalOpenCode = true;
    expect(await runtime.getManagedOpenCodePreflight()).toBe(false);
    runtime.testState.isExternalOpenCode = false;
    runtime.testState.isShuttingDown = true;
    expect(await runtime.getManagedOpenCodePreflight()).toBe(false);
  } finally {
    await server.close();
  }
});

it('a rejected CLI preflight never permits desktop bootstrap', async () => {
  const runtime = createRuntime({
    checkOpenCodeBinary: async () => {
      throw Object.assign(new Error('Unsupported CLI'), { code: 'OPENCODE_BINARY_INVALID' });
    },
  });
  await expect(runtime.startOpenCode()).rejects.toThrow('Unsupported CLI');
  expect(await runtime.getManagedOpenCodePreflight()).toBe(false);
  expect(spawnMock).not.toHaveBeenCalled();
});

describe('readiness on a log shared by several servers', () => {
  it('takes only the listening line for the port its child was given', async () => {
    spawnMock.mockImplementationOnce(() => {
      const child = createMockChild();
      queueMicrotask(() => {
        // Another server's child, starting at the same time, writes first.
        child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:50000\n');
        child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n');
      });
      return child;
    });
    globalThis.fetch = vi.fn(async () => Response.json({}));
    const server = await createRuntime({ ensureOpencodeCliEnv: vi.fn(() => 'opencode') }).startOpenCode();
    expect(server.url).toBe('http://127.0.0.1:45678');
  });
});

describe('managed OpenCode adoption across OpenChamber restarts', () => {
  const READY_LINE = 'opencode server listening on http://127.0.0.1:45678\n';
  const OWNED_PS_OUTPUT = 'opencode serve --hostname 127.0.0.1 --port 45678\n';
  const readyLineFor = (command, args) => {
    const launched = unwrapLaunch(command, args).args;
    const port = launched[launched.indexOf('--port') + 1];
    return `opencode server listening on http://127.0.0.1:${port}\n`;
  };
  // Never a live pid, so a replace path cannot signal an unrelated process.
  const DEAD_PID = 2147483646;
  const mockLivePid = (pid) => {
    const realKill = process.kill.bind(process);
    return vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (target === pid || target === -pid) return true;
      return realKill(target, signal);
    });
  };

  // The v2 store is the only state record since #2423: a previous server is
  // simulated by the store its runtime wrote, and ownership of a recorded
  // pid is signal-0 liveness against that store — so a scenario that needs
  // the recorded OpenCode alive passes a live pid (the test runner's own)
  // for the first runtime's child instead of the dead one.
  const readStore = (dataDir) => readManagedOpenCodeStore(resolveManagedOpenCodeStorePaths(dataDir).storePath);
  const readCurrent = (dataDir) => currentRecordFromManagedStore(readStore(dataDir));
  const drainingPids = (dataDir) => (readStore(dataDir)?.generations ?? [])
    .filter((generation) => generation.state === 'draining')
    .map((generation) => generation.pid);
  const appendStoreGeneration = (dataDir, generation) => {
    const storePath = resolveManagedOpenCodeStorePaths(dataDir).storePath;
    writeManagedOpenCodeStore(storePath, appendGeneration(readManagedOpenCodeStore(storePath) ?? createEmptyManagedOpenCodeStore(), generation));
  };

  const startFirstRuntime = async (childPid = DEAD_PID) => {
    const dataDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'opencode-adopt-test-'));
    tempDataDirs.push(dataDir);
    spawnMock.mockImplementationOnce(() => {
      const child = createMockChild();
      child.pid = childPid;
      queueMicrotask(() => child.stdout.emit('data', READY_LINE));
      return child;
    });
    globalThis.fetch = vi.fn(async () => Response.json({}));
    const server = await createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => 'opencode') }).startOpenCode();
    spawnMock.mockClear();
    return { dataDir, server };
  };

  const createNearCapStore = (dataDir) => {
    const storePath = resolveManagedOpenCodeStorePaths(dataDir).storePath;
    const serialize = (generations) => `${JSON.stringify({
      ...createEmptyManagedOpenCodeStore(),
      generations,
    }, null, 2)}\n`;
    const liveGeneration = (generationId) => ({
      generation_id: generationId,
      pid: process.pid,
      port: 45678,
      binary: `/old/${'x'.repeat(1800)}`,
      args: ['serve', '--hostname', '127.0.0.1'],
      fingerprint: 'old-fingerprint',
      state: 'active',
      started_at: '2026-01-01T00:00:00.000Z',
      ended_at: null,
    });
    const liveGenerations = [];
    for (let generationId = 1; generationId <= 500; generationId += 1) {
      const candidate = liveGeneration(generationId);
      if (Buffer.byteLength(serialize([...liveGenerations, candidate])) > MANAGED_OPENCODE_STORE_MAX_BYTES - 128) break;
      liveGenerations.push(candidate);
    }
    const store = { ...createEmptyManagedOpenCodeStore(), generations: liveGenerations };
    writeManagedOpenCodeStore(storePath, store);
    const bytes = fsSync.readFileSync(storePath);
    expect(bytes.length).toBeLessThanOrEqual(MANAGED_OPENCODE_STORE_MAX_BYTES);
    expect(bytes.length).toBeGreaterThan(MANAGED_OPENCODE_STORE_MAX_BYTES - 4096);
    return { storePath, liveGenerations, bytes };
  };

  it('preserves an over-cap store and skips the retired v1 migration', async () => {
    const dataDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'opencode-over-cap-store-test-'));
    tempDataDirs.push(dataDir);
    const paths = resolveManagedOpenCodeStorePaths(dataDir);
    fsSync.mkdirSync(path.dirname(paths.storePath), { recursive: true });
    const oversizedStore = Buffer.alloc(MANAGED_OPENCODE_STORE_MAX_BYTES + 1, 0x20);
    fsSync.writeFileSync(paths.storePath, oversizedStore);
    const legacyState = JSON.stringify({
      version: 1,
      pid: 4242,
      port: 45678,
      binary: 'opencode',
      fingerprint: 'legacy-fingerprint',
      password: 'legacy-password',
      agentToolToken: null,
      args: [],
    });
    fsSync.writeFileSync(paths.statePath, legacyState);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const runtime = createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => 'opencode') });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('overflow'));
      await expect(runtime.startOpenCode()).rejects.toThrow(/overflow/);
      expect(fsSync.readFileSync(paths.storePath)).toEqual(oversizedStore);
      expect(fsSync.readFileSync(paths.statePath, 'utf8')).toBe(legacyState);
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('closes an adopted process from verified in-memory identity when the store becomes unreadable', async () => {
    const pid = 12345;
    let alive = true;
    const realKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (target === pid || target === -pid) {
        if (signal === 0) {
          if (alive) return true;
          throw Object.assign(new Error('process exited'), { code: 'ESRCH' });
        }
        if (target === pid) alive = false;
        return true;
      }
      return realKill(target, signal);
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    recordedProcessCommand = OWNED_PS_OUTPUT;

    try {
      const { dataDir } = await startFirstRuntime(pid);
      const paths = resolveManagedOpenCodeStorePaths(dataDir);
      const second = createRuntime({ dataDir, readProcessOwner: () => process.pid });
      const adopted = await second.startOpenCode();
      const corruptStore = Buffer.from('{invalid json');
      fsSync.writeFileSync(paths.storePath, corruptStore);

      await adopted.close();

      expect(alive).toBe(false);
      expect(fsSync.readFileSync(paths.storePath)).toEqual(corruptStore);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('using verified in-memory generation'));
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('v2 store sync failed'));
    } finally {
      killSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('closes a spawned OpenCode when its live generation cannot be written', async () => {
    const dataDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'opencode-store-write-failure-test-'));
    tempDataDirs.push(dataDir);
    const { storePath, liveGenerations, bytes: previousBytes } = createNearCapStore(dataDir);

    const children = [];
    spawnMock.mockImplementation((command, args) => {
      const child = createMockChild();
      children.push(child);
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.0.19' }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const runtime = createRuntime({
        dataDir,
        ensureOpencodeCliEnv: vi.fn(() => `/new/${'y'.repeat(10000)}`),
        resolveManagedOpenCodeLaunchSpec: vi.fn((binary) => ({ binary, args: [], wrapperType: null })),
        checkOpenCodeBinary: async () => '2.0.19',
        readProcessOwner: () => process.pid,
      });
      await expect(runtime.startOpenCode()).rejects.toThrow(/write limit/);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('write limit'));
      expect(fsSync.readFileSync(storePath)).toEqual(previousBytes);
      expect(readManagedOpenCodeStore(storePath)?.generations).toHaveLength(liveGenerations.length);
      expect(runtime.testState.isOpenCodeReady).toBe(true);
      expect(runtime.testState.openCodePort).toBe(45678);
      expect(runtime.testState.openCodeBaseUrl).toBeNull();
      expect(runtime.testState.openCodeProcess?.pid).toBe(process.pid);
      expect(children.length).toBeGreaterThan(0);
      expect(children.every((child) => child.kill.mock.calls.length > 0)).toBe(true);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('does not restore a predecessor that exits during a failed handoff', async () => {
    const dataDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'opencode-dead-predecessor-test-'));
    tempDataDirs.push(dataDir);
    const { storePath } = createNearCapStore(dataDir);
    let predecessorAlive = true;
    const realKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === process.pid && (signal === 0 || signal === undefined)) {
        if (predecessorAlive) return true;
        throw Object.assign(new Error('predecessor exited'), { code: 'ESRCH' });
      }
      return realKill(pid, signal);
    });
    const children = [];
    spawnMock.mockImplementation((command, args) => {
      const child = createMockChild();
      const killChild = child.kill;
      child.kill = vi.fn((signal) => {
        predecessorAlive = false;
        return killChild(signal);
      });
      children.push(child);
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.0.19' }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const runtime = createRuntime({
        dataDir,
        ensureOpencodeCliEnv: vi.fn(() => `/new/${'y'.repeat(10000)}`),
        resolveManagedOpenCodeLaunchSpec: vi.fn((binary) => ({ binary, args: [], wrapperType: null })),
        checkOpenCodeBinary: async () => '2.0.19',
        readProcessOwner: () => process.pid,
      });
      const server = await runtime.startOpenCode();
      const persisted = readManagedOpenCodeStore(storePath);
      expect(children).toHaveLength(2);
      expect(server.pid).toBe(children[1].pid);
      expect(currentRecordFromManagedStore(persisted)?.pid).toBe(children[1].pid);
      expect(persisted.generations.some((entry) => entry.pid === process.pid && entry.state !== 'closed')).toBe(false);
      expect(runtime.testState.isOpenCodeReady).toBe(true);
    } finally {
      killSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('adopts a healthy OpenCode whose recorded pid, port and launch config match', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir, server: firstServer } = await startFirstRuntime(process.pid);
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));

    const second = createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => 'opencode') });
    const adopted = await second.startOpenCode();

    expect(spawnMock).not.toHaveBeenCalled();
    expect(adopted.pid).toBe(firstServer.pid);
    expect(adopted.url).toBe('http://127.0.0.1:45678');
  });

  it('hands off from the recorded OpenCode when its binary changed and keeps it draining', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime(process.pid);
    const recorded = readCurrent(dataDir);
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));
    globalThis.fetch = vi.fn(async () => Response.json({}));
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      // A live pid, so the successor's generation survives the store reaper
      // when the assertions read the store back.
      child.pid = process.ppid;
      // Like OpenCode, the line names the port the child was started on.
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });

    const second = createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => '/opt/other/opencode') });
    await second.startOpenCode();

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const { binary } = unwrapLaunch(spawnMock.mock.calls[0][0], spawnMock.mock.calls[0][1]);
    expect(binary).toBe('/opt/other/opencode');
    const draining = (readStore(dataDir)?.generations ?? []).filter((generation) => generation.state === 'draining');
    expect(draining).toEqual([expect.objectContaining({ pid: recorded.pid, port: recorded.port, binary: recorded.binary })]);
    const current = readCurrent(dataDir);
    expect(current.port).not.toBe(recorded.port);
    expect(current.binary).toBe('/opt/other/opencode');
  });

  // Two OpenChamber servers on one data dir (the desktop app and `openchamber
  // serve`) share the managed store. The recorded OpenCode may be
  // the other server's; it must never be adopted, handed off from or drained.
  // The test runner's parent stands in for that other server: alive, not us.
  it('leaves an OpenCode that another live server owns alone and starts its own', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime(process.pid);
    const recorded = readCurrent(dataDir);
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      // Like OpenCode, the line names the port the child was started on.
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });

    // Unpinned: the pinned-port refusal is the separate scenario below; this
    // one is about the other server's process being left alone.
    const second = createRuntime({
      dataDir,
      ensureOpencodeCliEnv: vi.fn(() => '/opt/other/opencode'),
      readProcessOwner: () => process.ppid,
    }, {}, { ENV_CONFIGURED_OPENCODE_PORT: 0 });
    await second.startOpenCode();

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(drainingPids(dataDir)).not.toContain(recorded.pid);
  });

  it('adopts the OpenCode of the server handing off to it, and records itself as the owner', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir, server: firstServer } = await startFirstRuntime(process.pid);
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));
    // The registry names the predecessor as the owner, as it would after it spawned this OpenCode.
    const entryPath = path.join(process.env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY, `${firstServer.pid}.json`);
    const entry = JSON.parse(fsSync.readFileSync(entryPath, 'utf8'));
    fsSync.writeFileSync(entryPath, JSON.stringify({ ...entry, ownerPid: process.ppid }));

    const second = createRuntime({
      dataDir,
      ensureOpencodeCliEnv: vi.fn(() => 'opencode'),
      getHandoffPredecessorPid: () => process.ppid,
    });
    const adopted = await second.startOpenCode();

    expect(spawnMock).not.toHaveBeenCalled();
    expect(adopted.pid).toBe(firstServer.pid);
    expect(JSON.parse(fsSync.readFileSync(entryPath, 'utf8')).ownerPid).toBe(process.pid);
  });

  it('leaves an OpenCode whose owner the registry does not record alone', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime(process.pid);
    const recorded = readCurrent(dataDir);
    fsSync.rmSync(path.join(process.env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY, `${recorded.pid}.json`), { force: true });
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });

    await createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => '/opt/other/opencode') }).startOpenCode();

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(drainingPids(dataDir)).not.toContain(recorded.pid);
  });

  it('says another server holds a pinned port instead of failing to bind', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime();
    // A live recorded process on the pinned port, owned by another live server:
    // the store's current generation names the other server's OpenCode, as its
    // own spawn would have recorded it.
    const storePath = resolveManagedOpenCodeStorePaths(dataDir).storePath;
    writeManagedOpenCodeStore(storePath, appendGeneration(createEmptyManagedOpenCodeStore(), {
      pid: process.ppid,
      port: 45678,
      binary: 'opencode',
      args: ['serve', '--hostname', '127.0.0.1'],
      fingerprint: 'abc123',
      state: 'active',
      started_at: new Date().toISOString(),
      password: 'fixture-password',
      agent_tool_token: null,
      instance_dir: null,
    }));

    const second = createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => 'opencode'), readProcessOwner: () => process.ppid });
    await expect(second.startOpenCode()).rejects.toThrow(/port 45678 is held by another OpenChamber server/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('reloads its own OpenCode when another server has taken over the store', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime(process.pid);
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));
    const ensureOpencodeCliEnv = vi.fn(() => 'opencode');
    const runtime = createRuntime({ dataDir, ensureOpencodeCliEnv });
    // The server keeps the started process in state, as restartOpenCode does.
    runtime.testState.openCodeProcess = await runtime.startOpenCode();
    // Another server's spawn appends its own generation, which becomes the
    // store's current record; this server's reload must still start from the
    // OpenCode it itself is running.
    appendStoreGeneration(dataDir, {
      pid: process.ppid,
      port: 51000,
      binary: 'opencode',
      args: ['serve', '--hostname', '127.0.0.1'],
      fingerprint: 'abc123',
      state: 'active',
      started_at: new Date().toISOString(),
      password: 'fixture-password',
      agent_tool_token: null,
      instance_dir: null,
    });
    ensureOpencodeCliEnv.mockImplementation(() => '/opt/other/opencode');
    const successorPid = 1900000001;
    const killSpy = mockLivePid(successorPid);
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      child.pid = successorPid;
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });

    try {
      await expect(runtime.reloadOpenCode()).resolves.toBe(true);
    } finally {
      killSpy.mockRestore();
    }
  });

  it('leaves an orphan another server claimed first', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime();
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });
    // The recorded owner is gone, and another live server holds the claim on its OpenCode.
    const second = createRuntime({
      dataDir,
      ensureOpencodeCliEnv: vi.fn(() => 'opencode'),
      readProcessOwner: () => DEAD_PID,
      claimProcess: () => process.ppid,
    });
    await second.startOpenCode();
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('keeps another live server\'s draining generations when it persists its own', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime(process.pid);
    // A live draining process (the runner's parent stands in for it) owned by
    // the other live server: a dead pid's generation is the reaper's to
    // close, not this server's to preserve.
    const foreign = { pid: process.ppid, port: 50075, binary: '/opt/other/opencode' };
    appendStoreGeneration(dataDir, {
      ...foreign,
      args: [],
      fingerprint: '',
      state: 'draining',
      started_at: new Date().toISOString(),
    });
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));
    globalThis.fetch = vi.fn(async () => Response.json({}));
    const successorPid = 1900000002;
    const killSpy = mockLivePid(successorPid);
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      child.pid = successorPid;
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });
    // This server hands off from its own OpenCode, which adds a draining record of its own.
    const second = createRuntime({
      dataDir,
      ensureOpencodeCliEnv: vi.fn(() => '/opt/new/opencode'),
      readProcessOwner: (pid) => (pid === foreign.pid ? process.ppid : process.pid),
    });
    try {
      await second.startOpenCode();

      const pids = drainingPids(dataDir);
      expect(pids).toContain(foreign.pid);
      expect(pids.length).toBeGreaterThan(1);
    } finally {
      killSpy.mockRestore();
    }
  });

  it('registers the draining OpenCode it inherits under itself', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime(process.pid);
    const registry = process.env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY;
    // A draining child its predecessor left, registered to a server that is
    // gone. The child itself is a live process (this test runner stands in
    // for it), recorded as a draining generation in the shared store.
    const inherited = { pid: process.pid, port: 50076, binary: 'opencode' };
    appendStoreGeneration(dataDir, {
      ...inherited,
      args: ['serve', '--hostname', '127.0.0.1'],
      fingerprint: '',
      state: 'draining',
      started_at: new Date().toISOString(),
    });
    fsSync.writeFileSync(path.join(registry, `${inherited.pid}.json`), JSON.stringify({ pid: inherited.pid, ownerPid: DEAD_PID - 1, port: inherited.port, binary: 'opencode' }));
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));

    await createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => 'opencode') }).startOpenCode();
    await vi.waitFor(() => {
      expect(JSON.parse(fsSync.readFileSync(path.join(registry, `${inherited.pid}.json`), 'utf8')).ownerPid).toBe(process.pid);
    });
  });

  it('replaces the recorded OpenCode when the launch fingerprint changed', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime();
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      // Like OpenCode, the line names the port the child was started on.
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });

    const second = createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => 'opencode') }, { openCodeWorkingDirectory: '/tmp/other-project' });
    await second.startOpenCode();

    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('starts fresh without signalling when the recorded pid is no longer running', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime();
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      // Like OpenCode, the line names the port the child was started on.
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });

    const second = createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => 'opencode') });
    await second.startOpenCode();

    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('replaces a recorded OpenCode whose health check fails', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir, server: firstServer } = await startFirstRuntime();
    expect(firstServer.pid).toBe(DEAD_PID);
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));
    globalThis.fetch = vi.fn(async () => ({ ok: false }));
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      // Like OpenCode, the line names the port the child was started on.
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });

    const second = createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => 'opencode') });
    await second.startOpenCode();

    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('never signals a live recorded pid whose command no longer matches (#2618)', async () => {
    delete process.env.OPENCODE_BINARY;
    // The recorded pid is live (the test runner's own), but the pid has
    // been recycled: the live command is an unrelated process.
    const { dataDir } = await startFirstRuntime(process.pid);
    recordedProcessCommand = 'sleep 30\n';
    globalThis.fetch = vi.fn(async () => ({ ok: false }));
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 || signal === undefined) return true;
      throw Object.assign(new Error(`mock kill ${String(signal)}`), { code: 'ESRCH' });
    });
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      // Like OpenCode, the line names the port the child was started on.
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });
    try {
      const second = createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => 'opencode') });
      await second.startOpenCode();

      // The replace path ran (a fresh server started) without signalling
      // the recycled pid: no SIGTERM/SIGKILL to the pid or its group.
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(kill.mock.calls.filter(([, signal]) => signal === 'SIGTERM' || signal === 'SIGKILL')).toEqual([]);
      // The mismatched generation is closed as recycled, never signalled.
      const generations = readStore(dataDir)?.generations ?? [];
      expect(generations.find((generation) => generation.pid === process.pid)?.state).toBe('closed');
    } finally {
      kill.mockRestore();
      recordedProcessCommand = '';
    }
  });

  it('signals a live recorded pid whose command still matches (#2618)', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime(process.pid);
    recordedProcessCommand = 'opencode serve --hostname 127.0.0.1 --port 45678\n';
    globalThis.fetch = vi.fn(async () => ({ ok: false }));
    let signalled = false;
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      // Signal 0 is the liveness probe; anything else is the real signal,
      // after which the recorded process reads as dead so the wait loop
      // exits instead of running to its deadline.
      if (signal === 0 || signal === undefined) {
        if (signalled) throw Object.assign(new Error('mock kill ESRCH'), { code: 'ESRCH' });
        return true;
      }
      signalled = true;
      throw Object.assign(new Error(`mock kill ${String(signal)}`), { code: 'ESRCH' });
    });
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      // Like OpenCode, the line names the port the child was started on.
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });
    try {
      const second = createRuntime({ dataDir, ensureOpencodeCliEnv: vi.fn(() => 'opencode') });
      await second.startOpenCode();

      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(kill.mock.calls).toContainEqual([process.pid, 'SIGTERM']);
    } finally {
      kill.mockRestore();
      recordedProcessCommand = '';
    }
  });
});


describe('parsePositiveInt health env parsing (#689)', () => {
  it('honours plain decimal spellings', () => {
    expect(parsePositiveInt('5000', 5000)).toBe(5000);
    expect(parsePositiveInt('250', 5000)).toBe(250);
    expect(parsePositiveInt(' 12 ', 5000)).toBe(12);
  });

  it('falls back for non-plain-decimal spellings instead of truncating them', () => {
    for (const invalid of [undefined, '', 'abc', '5000junk', '5000ms', '5.9', '1e3', '0x10', '-5', '0']) {
      expect(parsePositiveInt(invalid, 5000)).toBe(5000);
      expect(parsePositiveInt(invalid, 20)).toBe(20);
    }
  });
});


describe('managed credential rotation', () => {
  const READY_LINE = 'opencode server listening on http://127.0.0.1:45678\n';
  const OWNED_PS_OUTPUT = 'opencode serve --hostname 127.0.0.1 --port 45678\n';
  // Fixture values only. Assertions compare SHA-256 hashes, never the
  // values themselves, matching how a real rotation is verified.
  const OLD_PASSWORD = 'old-fixture-password';
  const NEW_PASSWORD = 'new-fixture-password';
  const OLD_TOKEN = 'old-fixture-token';
  const NEW_TOKEN = 'new-fixture-token';
  const sha256 = (value) => createHash('sha256').update(String(value)).digest('hex');
  // The saved pair lives in the v2 store's current generation since #2423.
  const readState = (dataDir) => currentRecordFromManagedStore(readManagedOpenCodeStore(resolveManagedOpenCodeStorePaths(dataDir).storePath));
  const readyLineFor = (command, args) => {
    const launched = unwrapLaunch(command, args).args;
    const port = launched[launched.indexOf('--port') + 1];
    return `opencode server listening on http://127.0.0.1:${port}\n`;
  };
  const spawnOnceWithReadyLine = () => {
    spawnMock.mockImplementationOnce((command, args) => {
      const child = createMockChild();
      // A live pid distinct from the recorded predecessor's, so the new
      // generation survives the store reaper on the next start.
      child.pid = process.ppid;
      queueMicrotask(() => child.stdout.emit('data', readyLineFor(command, args)));
      return child;
    });
  };
  // Credential doubles with the real contract: a reuse value wins when one
  // is passed; with none, a fresh value is generated.
  const credentialDoubles = () => ({
    ensureLocalOpenCodeServerPassword: vi.fn(async ({ reusePassword }) => reusePassword ?? NEW_PASSWORD),
    getManagedOpenCodeEnv: vi.fn(async ({ agentToolToken }) => ({
      OPENCHAMBER_AGENT_TOOL_TOKEN: agentToolToken ?? NEW_TOKEN,
    })),
  });

  const startFirstRuntime = async () => {
    const dataDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'opencode-rotate-test-'));
    tempDataDirs.push(dataDir);
    spawnMock.mockImplementationOnce(() => {
      const child = createMockChild();
      // The recorded process must be alive for the next runtime to adopt or
      // hand off from it; the test runner stands in (neither path signals it:
      // adoption leaves it running and a handoff only drains it).
      child.pid = process.pid;
      queueMicrotask(() => child.stdout.emit('data', READY_LINE));
      return child;
    });
    globalThis.fetch = vi.fn(async () => ({ ok: true }));
    await createRuntime({
      dataDir,
      ensureOpencodeCliEnv: vi.fn(() => 'opencode'),
      ensureLocalOpenCodeServerPassword: vi.fn(async () => OLD_PASSWORD),
      getManagedOpenCodeEnv: vi.fn(async () => ({ OPENCHAMBER_AGENT_TOOL_TOKEN: OLD_TOKEN })),
    }).startOpenCode();
    spawnMock.mockClear();
    spawnSyncMock.mockImplementation((cmd) => ({ stdout: cmd === 'ps' ? OWNED_PS_OUTPUT : '' }));
    globalThis.fetch = vi.fn(async () => ({ ok: true }));
    return { dataDir };
  };

  it('rotation start discards the saved pair and writes a fresh one', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime();
    const before = readState(dataDir);
    expect(sha256(before.password)).toBe(sha256(OLD_PASSWORD));
    expect(sha256(before.agentToolToken)).toBe(sha256(OLD_TOKEN));
    spawnOnceWithReadyLine();

    const doubles = credentialDoubles();
    const second = createRuntime({
      dataDir,
      ensureOpencodeCliEnv: vi.fn(() => 'opencode'),
      rotateManagedCredentials: true,
      ...doubles,
    });
    await second.startOpenCode();

    expect(doubles.ensureLocalOpenCodeServerPassword).toHaveBeenCalledWith({ rotateManaged: true, reusePassword: null });
    expect(doubles.getManagedOpenCodeEnv).toHaveBeenCalledWith({ agentToolToken: null });
    // The changed launch fingerprint hands off from the recorded process;
    // it is never adopted with the old credentials.
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const after = readState(dataDir);
    expect(sha256(after.password)).not.toBe(sha256(before.password));
    expect(sha256(after.agentToolToken)).not.toBe(sha256(before.agentToolToken));
    expect(sha256(after.password)).toBe(sha256(NEW_PASSWORD));
    expect(sha256(after.agentToolToken)).toBe(sha256(NEW_TOKEN));
  });

  it('rotation is one start only: the next start in the same process reuses the rotated pair', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime();
    spawnOnceWithReadyLine();

    const doubles = credentialDoubles();
    const second = createRuntime({
      dataDir,
      ensureOpencodeCliEnv: vi.fn(() => 'opencode'),
      rotateManagedCredentials: true,
      ...doubles,
    });
    await second.startOpenCode();
    expect(doubles.ensureLocalOpenCodeServerPassword).toHaveBeenLastCalledWith({ rotateManaged: true, reusePassword: null });

    spawnOnceWithReadyLine();
    await second.startOpenCode();
    expect(doubles.ensureLocalOpenCodeServerPassword).toHaveBeenLastCalledWith({ rotateManaged: true, reusePassword: NEW_PASSWORD });
    expect(doubles.getManagedOpenCodeEnv).toHaveBeenLastCalledWith({ agentToolToken: NEW_TOKEN });
  });

  it('a normal start reuses the saved pair and adopts the running OpenCode', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime();
    const before = readState(dataDir);

    const doubles = credentialDoubles();
    const second = createRuntime({
      dataDir,
      ensureOpencodeCliEnv: vi.fn(() => 'opencode'),
      ...doubles,
    });
    const adopted = await second.startOpenCode();

    expect(doubles.ensureLocalOpenCodeServerPassword).toHaveBeenCalledWith({ rotateManaged: true, reusePassword: OLD_PASSWORD });
    expect(doubles.getManagedOpenCodeEnv).toHaveBeenCalledWith({ agentToolToken: OLD_TOKEN });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(adopted.pid).toBe(before.pid);
  });

  it('a handoff start still reuses the saved pair', async () => {
    delete process.env.OPENCODE_BINARY;
    const { dataDir } = await startFirstRuntime();
    spawnOnceWithReadyLine();

    const doubles = credentialDoubles();
    const second = createRuntime({
      dataDir,
      ensureOpencodeCliEnv: vi.fn(() => '/opt/other/opencode'),
      ...doubles,
    });
    await second.startOpenCode();

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(doubles.ensureLocalOpenCodeServerPassword).toHaveBeenCalledWith({ rotateManaged: true, reusePassword: OLD_PASSWORD });
    expect(doubles.getManagedOpenCodeEnv).toHaveBeenCalledWith({ agentToolToken: OLD_TOKEN });
    const after = readState(dataDir);
    expect(sha256(after.password)).toBe(sha256(OLD_PASSWORD));
    expect(sha256(after.agentToolToken)).toBe(sha256(OLD_TOKEN));
  });
});

describe('launch database log line (#2501)', () => {
  const startWithLogCapture = async (runtime, events) => {
    spawnMock.mockImplementation(() => {
      events.push('spawn');
      const child = createMockChild();
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });
    globalThis.fetch = vi.fn(async () => ({ ok: false }));
    const server = await runtime.startOpenCode();
    runtime.testState.openCodeProcess = server;
  };

  it('names an explicitly configured OPENCODE_DB before the managed process spawns', async () => {
    const events = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args) => {
      events.push(`log:${args.map(String).join(' ')}`);
    });
    const previous = process.env.OPENCODE_DB;
    process.env.OPENCODE_DB = '/tmp/isolated-home/opencode.db';
    const runtime = createRuntime();
    try {
      await startWithLogCapture(runtime, events);
      const dbLogIndex = events.findIndex((entry) => entry.includes('[OpenCode] database: /tmp/isolated-home/opencode.db'));
      expect(dbLogIndex).toBeGreaterThanOrEqual(0);
      expect(events.indexOf('spawn')).toBeGreaterThan(dbLogIndex);
      expect(runtime.testState.lastOpenCodeLaunchDiagnostics.databasePath).toBe('/tmp/isolated-home/opencode.db');
    } finally {
      await runtime.testState.openCodeProcess.close();
      log.mockRestore();
      if (previous === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = previous;
    }
  });

  it('names the default database under XDG_DATA_HOME when OPENCODE_DB is unset', async () => {
    const events = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args) => {
      events.push(`log:${args.map(String).join(' ')}`);
    });
    const xdg = fsSync.mkdtempSync(path.join(os.tmpdir(), 'opencode-xdg-test-'));
    const previousDb = process.env.OPENCODE_DB;
    const previousXdg = process.env.XDG_DATA_HOME;
    delete process.env.OPENCODE_DB;
    process.env.XDG_DATA_HOME = xdg;
    const runtime = createRuntime();
    try {
      await startWithLogCapture(runtime, events);
      const expected = path.join(xdg, 'opencode', 'opencode.db');
      const dbLogIndex = events.findIndex((entry) => entry.includes(`[OpenCode] database: ${expected}`));
      expect(dbLogIndex).toBeGreaterThanOrEqual(0);
      expect(events.indexOf('spawn')).toBeGreaterThan(dbLogIndex);
      expect(runtime.testState.lastOpenCodeLaunchDiagnostics.databasePath).toBe(expected);
    } finally {
      await runtime.testState.openCodeProcess.close();
      log.mockRestore();
      if (previousDb === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = previousDb;
      if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = previousXdg;
      await fs.rm(xdg, { recursive: true, force: true });
    }
  });
});

describe('OpenCode lifecycle shared-service restart outcome', () => {
  const sharedServiceEnv = { ENV_EFFECTIVE_PORT: null };

  const createSharedService = (connect) => ({
    isEnabled: vi.fn(async () => true),
    connect: vi.fn(connect),
    useEndpointAuth: vi.fn(),
  });

  const sharedEndpoint = (replaced) => ({ origin: 'http://127.0.0.1:49374', port: 49374, password: null, replaced });

  const createRetryingRuntime = async (overrides = {}, envOverrides = {}) => {
    vi.useFakeTimers();
    try {
      const runtime = createRuntime({
        syncFromHmrState: vi.fn(() => { throw new Error('listener unavailable'); }),
        reapManagedOrphanedProcesses: vi.fn(async () => ({ reaped: 0 })),
        ...overrides,
      }, {}, envOverrides);
      const retryRun = Promise.withResolvers();
      await runtime.bootstrapOpenCodeAtStartup();
      runtime.scheduleBootstrapRetry(() => retryRun.promise, vi.fn());
      await vi.advanceTimersByTimeAsync(5_000);
      return { runtime, retryRun };
    } finally {
      vi.useRealTimers();
    }
  };

  it('resolves a shared-service restart with the replacement that call performed', async () => {
    const runtime = createRuntime(
      { sharedService: createSharedService(async () => sharedEndpoint(true)) },
      {},
      sharedServiceEnv,
    );

    await expect(runtime.restartOpenCode('shared-attach')).resolves.toBe(true);
  });

  it('resolves a shared-service restart that reused the running service with replaced false', async () => {
    const runtime = createRuntime(
      { sharedService: createSharedService(async () => sharedEndpoint(false)) },
      {},
      sharedServiceEnv,
    );

    await expect(runtime.restartOpenCode('shared-attach')).resolves.toBe(false);
    expect(runtime.sharesLocalFilesystem()).toBe(true);
  });

  it('does not carry an earlier shared-service replacement into a later managed restart', async () => {
    let sharedEnabled = true;
    const runtime = createRuntime(
      {
        sharedService: {
          isEnabled: vi.fn(async () => sharedEnabled),
          connect: vi.fn(async () => sharedEndpoint(true)),
          useEndpointAuth: vi.fn(),
        },
      },
      {},
      sharedServiceEnv,
    );
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.4.1', pid: 1, urls: [], paths: { tmp: '/tmp' } }));

    await runtime.refreshOpenCodeAfterConfigChange('enable-shared');
    expect(runtime.testState.isExternalOpenCode).toBe(true);

    sharedEnabled = false;
    spawnMock.mockImplementation(() => {
      const child = createMockChild();
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });

    await expect(runtime.restartOpenCode('disable-shared')).resolves.toBe(false);
  });

  it('starts its own OpenCode when the shared service runs a version OpenChamber does not support', async () => {
    const connect = vi.fn(async () => { throw new UnsupportedSharedServiceError('0.0.0-dev-1383'); });
    const runtime = createRuntime({ sharedService: createSharedService(connect) }, {}, sharedServiceEnv);
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ version: '2.4.1', pid: 1, urls: [], paths: { tmp: '/tmp' } }),
    }));
    spawnMock.mockImplementation(() => {
      const child = createMockChild();
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });

    await runtime.bootstrapOpenCodeAtStartup();
    expect(runtime.testState.isExternalOpenCode).toBe(false);
    expect(runtime.testState.openCodePort).toBe(45678);
    expect(runtime.isConnectedViaSharedService()).toBe(false);
    expect(runtime.sharesLocalFilesystem()).toBe(true);

    await expect(runtime.restartOpenCode('reload')).resolves.toBe(false);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(runtime.testState.isExternalOpenCode).toBe(false);
    expect(runtime.testState.isOpenCodeReady).toBe(true);
  });

  it.each([
    ['replaced', true, { success: true, requiresReload: true }],
    ['reused', false, { success: true, requiresReload: false, requiresManualRestart: true }],
  ])('answers two reloads waiting on one bootstrap retry from the single restart that %s the service', async (_name, replaced, answer) => {
    const gate = Promise.withResolvers();
    const connect = vi.fn()
      .mockImplementationOnce(async () => { await gate.promise; return sharedEndpoint(replaced); })
      .mockImplementation(async () => { await gate.promise; return sharedEndpoint(!replaced); });
    const applyOpencodeBinaryFromSettings = vi.fn(async () => null);
    const { runtime, retryRun } = await createRetryingRuntime(
      { sharedService: createSharedService(connect), applyOpencodeBinaryFromSettings },
      sharedServiceEnv,
    );
    globalThis.fetch = vi.fn(async () => Response.json({ version: '2.4.1', pid: 1, urls: [], paths: { tmp: '/tmp' } }));
    // The retry attaches the shared service before it waits for readiness.
    runtime.testState.isExternalOpenCode = true;
    runtime.testState.openCodePort = 49374;

    const app = express();
    registerSettingsUtilityRoutes(app, {
      refreshOpenCodeAfterConfigChange: runtime.refreshOpenCodeAfterConfigChange,
      clientReloadDelayMs: 800,
    });
    const reloads = Promise.all([
      request(app).post('/api/config/reload'),
      request(app).post('/api/config/reload'),
    ]);
    await vi.waitFor(() => expect(applyOpencodeBinaryFromSettings).toHaveBeenCalledTimes(2));
    expect(connect).not.toHaveBeenCalled();

    retryRun.resolve();
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));
    expect(runtime.testState.currentRestartPromise).not.toBeNull();
    gate.resolve();

    const [first, second] = await reloads;
    expect(first.body).toMatchObject(answer);
    expect(second.body).toMatchObject(answer);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(runtime.testState.currentRestartPromise).toBeNull();
  });

  it('runs a whileStopped task in its own restart after a reload claimed the slot first', async () => {
    spawnMock.mockImplementation(() => {
      const child = createMockChild();
      queueMicrotask(() => child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:45678\n'));
      return child;
    });
    globalThis.fetch = vi.fn(async () => ({ ok: false, json: async () => null }));
    const { runtime, retryRun } = await createRetryingRuntime();
    const reload = runtime.restartOpenCode();
    const spawnsAtTask = [];
    const upgrade = runtime.restartOpenCode('opencode-upgrade', {
      whileStopped: async () => { spawnsAtTask.push(spawnMock.mock.calls.length); },
    });

    retryRun.resolve();
    await Promise.all([reload, upgrade]);

    expect(spawnsAtTask).toEqual([1]);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    await runtime.testState.openCodeProcess.close();
  });

  it('runs an upgrade that waited while the shared service was turned on, once the managed server is stopped', async () => {
    const connect = vi.fn(async () => sharedEndpoint(false));
    const { runtime, retryRun } = await createRetryingRuntime({ sharedService: createSharedService(connect) }, sharedServiceEnv);
    const close = vi.fn(async () => {});
    runtime.testState.openCodeProcess = { close };
    runtime.testState.openCodePort = 45678;
    const whileStopped = vi.fn(async () => {
      expect(close).toHaveBeenCalledTimes(1);
      throw new Error('upgrade failed');
    });
    const upgrade = runtime.restartOpenCode('opencode-upgrade', { whileStopped });

    retryRun.resolve();

    await expect(upgrade).rejects.toThrow('upgrade failed');
    expect(whileStopped).toHaveBeenCalledTimes(1);
    expect(runtime.testState).toMatchObject({ isExternalOpenCode: true, openCodePort: 49374, openCodeProcess: null });
  });

  it('does not report an upgrade done when OpenCode became external while it waited', async () => {
    const { runtime, retryRun } = await createRetryingRuntime();
    const whileStopped = vi.fn(async () => {});
    const upgrade = runtime.restartOpenCode('opencode-upgrade', { whileStopped });

    runtime.testState.isExternalOpenCode = true;
    retryRun.resolve();

    await expect(upgrade).rejects.toThrow('An external OpenCode server cannot be stopped');
    expect(whileStopped).not.toHaveBeenCalled();
  });
});
