import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOpenCodeLifecycleRuntime } from './lifecycle.js';

const { spawn: realSpawn, spawnSync: realSpawnSync } = createRequire(import.meta.url)('node:child_process');

const SENTINEL = 'LIVE-OPENCODE-DB-SENTINEL-28981223424-DO-NOT-TRUNCATE';

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

// Minimal reproduction of the 2026-12-15 incident fixture shape (CAUSE.md section 2):
// the fake child resolves `process.env.OPENCODE_DB || <XDG_DATA_HOME>/opencode/opencode-<channel>.db`,
// truncates that path with writeFileSync(database, ''), and writes `<database>.owner.json`.
// On pre-fix code where assignInjectedEnv skipped `undefined`, passing `OPENCODE_DB: undefined`
// left the inherited OPENCODE_DB intact and truncated the simulated live DB in place.
const incidentFixtureScript = (markerPath) => `
  const fs = require('node:fs');
  const http = require('node:http');
  const path = require('node:path');
  const host = process.argv[process.argv.indexOf('--hostname') + 1];
  const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
  fs.appendFileSync(${JSON.stringify(markerPath)}, process.pid + '\\n');
  const server = http.createServer((req, res) => {
    if (req.url === '/api/info' || req.url === '/global/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ healthy: true, version: '2.0.14', pid: process.pid }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, host, () => {
    if (process.env.FIXTURE_CORE_CONTINUITY) {
      const database = process.env.OPENCODE_DB || path.join(process.env.XDG_DATA_HOME, 'opencode', 'opencode-' + process.env.FIXTURE_CHANNEL + '.db');
      fs.mkdirSync(path.dirname(database), { recursive: true });
      fs.writeFileSync(database, '');
      fs.writeFileSync(database + '.owner.json', JSON.stringify({ pid: process.pid, url: 'http://127.0.0.1:' + port, continuity: 'core' }));
    }
    process.stdout.write('server listening on http://' + host + ':' + port + '\\n');
  });
`;

describe('incident replay: inherited OPENCODE_DB must not survive OPENCODE_DB: undefined override', () => {
  let previousDb;
  let previousRegistry;

  afterEach(() => {
    if (previousDb === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = previousDb;
    if (previousRegistry === undefined) delete process.env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY;
    else process.env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY = previousRegistry;
  });

  it('deletes inherited OPENCODE_DB when getManagedOpenCodeEnv returns undefined, preserving temp live sentinel bytes and inode', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'oc-incident-replay-'));
    const simulatedLiveDir = path.join(root, 'simulated-live');
    const simulatedLiveDb = path.join(simulatedLiveDir, 'opencode.db');
    const xdgDataHome = path.join(root, 'xdg-data');
    const markerPath = path.join(root, 'pids');

    await fsp.mkdir(simulatedLiveDir, { recursive: true });
    await fsp.mkdir(xdgDataHome, { recursive: true });
    await fsp.writeFile(simulatedLiveDb, SENTINEL, 'utf8');
    await fsp.writeFile(path.join(root, 'serve'), incidentFixtureScript(markerPath));

    const beforeStat = fs.statSync(simulatedLiveDb);
    const beforeBytes = fs.readFileSync(simulatedLiveDb, 'utf8');
    console.log('SENTINEL_BEFORE', JSON.stringify({ path: simulatedLiveDb, ino: beforeStat.ino, bytes: beforeStat.size, content: beforeBytes }));

    previousDb = process.env.OPENCODE_DB;
    previousRegistry = process.env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY;
    process.env.OPENCODE_DB = simulatedLiveDb;
    process.env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY = path.join(root, 'registry');

    const state = { openCodeWorkingDirectory: root, useWslForOpencode: false };
    const runtime = createOpenCodeLifecycleRuntime({
      state,
      dataDir: root,
      env: { ENV_CONFIGURED_OPENCODE_HOSTNAME: '127.0.0.1' },
      syncToHmrState() {},
      syncFromHmrState() {},
      checkOpenCodeBinary: async () => '2.0.14',
      ensureOpencodeCliEnv: () => process.execPath,
      applyOpencodeBinaryFromSettings: async () => {},
      ensureLocalOpenCodeServerPassword: async () => 'fixture-only',
      getOpenCodeAuthHeaders: () => ({}),
      resolveManagedOpenCodeLaunchSpec: (value) => ({ binary: value, args: [] }),
      normalizeApiPrefix: (value) => value,
      setOpenCodePort() {},
      setDetectedOpenCodeApiPrefix() {},
      waitForReady: async () => true,
      managedStartupTimeoutMs: 5000,
      spawnProcess: realSpawn,
      spawnSyncProcess: realSpawnSync,
      topUpV1SessionMigration: () => ({ status: 'skipped', missing: 0, revisited: 0, reason: 'fixture-stub' }),
      getManagedOpenCodeEnv: async () => ({
        OPENCODE_DB: undefined,
        XDG_DATA_HOME: xdgDataHome,
        FIXTURE_CHANNEL: 'canary',
        FIXTURE_CORE_CONTINUITY: '1',
      }),
    });

    try {
      const server = await runtime.startOpenCode();
      await server.close();

      const afterStat = fs.statSync(simulatedLiveDb);
      const afterBytes = fs.readFileSync(simulatedLiveDb, 'utf8');
      const liveOwnerExists = fs.existsSync(`${simulatedLiveDb}.owner.json`);
      console.log('SENTINEL_AFTER', JSON.stringify({ path: simulatedLiveDb, ino: afterStat.ino, bytes: afterStat.size, content: afterBytes, liveOwnerExists }));

      // Independent preservation oracle: simulated live sentinel bytes and inode are unchanged,
      // and no owner sidecar was written beside it.
      expect(afterBytes).toBe(SENTINEL);
      expect(afterStat.ino).toBe(beforeStat.ino);
      expect(afterStat.size).toBe(beforeStat.size);
      expect(liveOwnerExists).toBe(false);

      // The child instead wrote its isolated canary DB inside its own XDG_DATA_HOME.
      const expectedCanaryDb = path.join(xdgDataHome, 'opencode', 'opencode-canary.db');
      expect(fs.existsSync(expectedCanaryDb)).toBe(true);
      expect(fs.existsSync(`${expectedCanaryDb}.owner.json`)).toBe(true);
    } finally {
      const pids = (await fsp.readFile(markerPath, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(Number);
      for (const pid of pids.reverse()) {
        if (alive(pid)) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
        }
      }
      if (process.env.DB_PREVENTION_KEEP_PROOF_FIXTURES !== '1') {
        await fsp.rm(root, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
