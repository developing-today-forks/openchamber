import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  assertSafeTestEnvironment,
  provisionIsolatedTestEnv,
} from './test-env-guard.mjs';

const makeTempRoot = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

describe('test-env-guard earliest real-path refusal and temp isolation', () => {
  it('refuses inherited live OPENCODE_DB, OPENCODE_DATA_DIR, OPENCHAMBER_DATA_DIR, and symlink/relative escapes', () => {
    const fakeAccountHome = makeTempRoot('oc-guard-account-');
    const tempWork = makeTempRoot('oc-guard-work-');
    const liveData = path.join(fakeAccountHome, '.local', 'share', 'opencode');
    const liveDb = path.join(liveData, 'opencode.db');
    const liveChamber = path.join(fakeAccountHome, '.config', 'openchamber');
    fs.mkdirSync(liveData, { recursive: true });
    fs.mkdirSync(liveChamber, { recursive: true });
    fs.writeFileSync(liveDb, 'sentinel');

    const opts = { accountHome: fakeAccountHome };

    // Direct live OPENCODE_DB
    assert.throws(() => assertSafeTestEnvironment({ OPENCODE_DB: liveDb }, opts), /OPENCODE_DB/);

    // Direct live OPENCODE_DATA_DIR
    assert.throws(() => assertSafeTestEnvironment({ OPENCODE_DATA_DIR: liveData }, opts), /OPENCODE_DATA_DIR/);

    // Direct live OPENCHAMBER_DATA_DIR and strict test refusal of ALL subpaths (worktree/lead/tmp/chats)
    assert.throws(() => assertSafeTestEnvironment({ OPENCHAMBER_DATA_DIR: liveChamber }, opts), /OPENCHAMBER_DATA_DIR/);
    assert.throws(() => assertSafeTestEnvironment({ OPENCODE_DB: path.join(liveData, 'worktree', 'x', 'test.db') }, opts), /OPENCODE_DB/);
    assert.throws(() => assertSafeTestEnvironment({ OPENCODE_DB: path.join(liveData, 'tmp', 'test.db') }, opts), /OPENCODE_DB/);
    assert.throws(() => assertSafeTestEnvironment({ OPENCODE_DB: path.join(liveData, 'lead', 'test.db') }, opts), /OPENCODE_DB/);
    assert.throws(() => assertSafeTestEnvironment({ OPENCHAMBER_DATA_DIR: path.join(liveChamber, 'chats', 'test') }, opts), /OPENCHAMBER_DATA_DIR/);
    assert.throws(() => assertSafeTestEnvironment({ XDG_CONFIG_DIRS: `/etc/xdg:${liveChamber}` }, opts), /XDG_CONFIG_DIRS/);
    assert.throws(() => assertSafeTestEnvironment({ XDG_DATA_DIRS: `/usr/share:${liveData}` }, opts), /XDG_DATA_DIRS/);

    // Symlink escape pointing to live DB
    const symlinkDb = path.join(tempWork, 'sneaky.db');
    fs.symlinkSync(liveDb, symlinkDb);
    assert.throws(() => assertSafeTestEnvironment({ OPENCODE_DB: symlinkDb }, opts), /OPENCODE_DB/);

    // Relative `..` traversal resolving to live DB
    const relEscape = path.relative(path.join(tempWork, 'opencode'), liveDb);
    assert.throws(
      () => assertSafeTestEnvironment({ XDG_DATA_HOME: tempWork, OPENCODE_DB: relEscape }, opts),
      /OPENCODE_DB/,
    );

    // Safe isolated temp environment passes
    const safeDb = path.join(tempWork, 'safe.db');
    assert.doesNotThrow(() => assertSafeTestEnvironment({
      HOME: path.join(tempWork, 'home'),
      XDG_DATA_HOME: path.join(tempWork, 'data'),
      XDG_CONFIG_HOME: path.join(tempWork, 'config'),
      XDG_STATE_HOME: path.join(tempWork, 'state'),
      OPENCHAMBER_DATA_DIR: path.join(tempWork, 'chamber'),
      OPENCODE_DB: safeDb,
    }, { ...opts, requireIsolatedRoots: true, allowedRoot: tempWork }));
  });

  it('provisions isolated temp HOME/XDG/OpenChamber dirs and strips OPENCODE_DB/OPENCODE_DATA_DIR', () => {
    const fakeAccountHome = makeTempRoot('oc-guard-account-');
    const runRoot = makeTempRoot('oc-guard-run-');

    const { dirs, env } = provisionIsolatedTestEnv(
      runRoot,
      { PATH: '/usr/bin', OPENCODE_DB: path.join(runRoot, 'old.db'), OPENCODE_DATA_DIR: path.join(runRoot, 'old-data') },
      { accountHome: fakeAccountHome },
    );

    assert.equal(env.HOME, dirs.home);
    assert.equal(env.XDG_DATA_HOME, dirs.data);
    assert.equal(env.XDG_CONFIG_HOME, dirs.config);
    assert.equal(env.XDG_STATE_HOME, dirs.state);
    assert.equal(env.XDG_CACHE_HOME, dirs.cache);
    assert.equal(env.XDG_RUNTIME_DIR, dirs.runtime);
    assert.equal(env.XDG_CONFIG_DIRS, dirs.configDirs);
    assert.equal(env.XDG_DATA_DIRS, dirs.dataDirs);
    assert.equal(env.OPENCHAMBER_DATA_DIR, dirs.openchamberData);
    assert.equal(env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY, dirs.managedRegistry);
    assert.equal('OPENCODE_DB' in env, false);
    assert.equal('OPENCODE_DATA_DIR' in env, false);
    assert.equal(fs.existsSync(dirs.home), true);
  });
});
