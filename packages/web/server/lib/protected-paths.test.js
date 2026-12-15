import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  ProtectedPathError,
  ProtectedSandboxError,
  assertNotProtectedMutationTarget,
  buildMacOsSandboxProfile,
  buildProtectedPolicy,
  checkProtectedMutationTarget,
  formatSandboxApplyFailure,
  outerSandboxTestAdapter,
  resolveFdCloser,
  sanitizeNonServerChildEnv,
  shouldSandboxLaunchOrigin,
  wrapNonServerChildLaunch,
} from './protected-paths.js';
import { runCommandInDirectory } from './fs/exec-command.js';
import { createRunCheckCommand } from './scheduled-tasks/run-check.js';

const SENTINEL = 'SENTINEL-BYTES-DO-NOT-CLOBBER-2026-12-15';
const createdRoots = [];

const createTempMirrorHome = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-protected-mirror-'));
  createdRoots.push(root);
  const home = path.join(root, 'account-home');
  const ocData = path.join(home, '.local', 'share', 'opencode');
  const ocState = path.join(home, '.local', 'state', 'opencode');
  const ocConfig = path.join(home, '.config', 'opencode');
  const chamberData = path.join(home, '.config', 'openchamber');
  const chamberChats = path.join(chamberData, 'chats', '2026-12-15', 'session-1');
  const workspace = path.join(root, 'workspace');

  for (const dir of [
    ocData,
    path.join(ocData, 'worktree', 'demo'),
    path.join(ocData, 'tmp'),
    path.join(ocData, 'lead'),
    path.join(ocData, 'private'),
    path.join(ocData, 'backup'),
    path.join(home, '.cache', 'opencode'),
    ocState,
    ocConfig,
    path.join(chamberData, 'managed-opencode'),
    chamberChats,
    workspace,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const dbPath = path.join(ocData, 'opencode.db');
  const ownerPath = `${dbPath}.owner.json`;
  const authPath = path.join(ocData, 'auth.json');
  const feedbackPath = path.join(ocData, 'route-feedback.jsonl');
  const settingsPath = path.join(chamberData, 'settings.json');
  const jwtPath = path.join(chamberData, 'jwt-secret');
  const configPath = path.join(ocConfig, 'opencode.json');

  for (const file of [dbPath, ownerPath, authPath, feedbackPath, settingsPath, jwtPath, configPath]) {
    fs.writeFileSync(file, SENTINEL, 'utf8');
  }

  return {
    root,
    home,
    ocData,
    ocState,
    ocConfig,
    chamberData,
    chamberChats,
    workspace,
    dbPath,
    ownerPath,
    authPath,
    feedbackPath,
    settingsPath,
    jwtPath,
    configPath,
    env: {
      HOME: home,
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      XDG_STATE_HOME: path.join(home, '.local', 'state'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
      OPENCHAMBER_DATA_DIR: chamberData,
      OPENCODE_DB: dbPath,
    },
  };
};

beforeAll(() => {
  // Keep every real sandbox-exec, exit-71 diagnostic, missing-binary fail-closed,
  // and origin-policy test in this file 100% unadapted.
  outerSandboxTestAdapter.setSuspended(true);
});

afterAll(() => {
  outerSandboxTestAdapter.setSuspended(false);
});

afterEach(() => {
  // Keep evidence artifacts if requested; otherwise no live paths are ever touched.
  createdRoots.length = 0;
});

describe('protected-paths direct mutation guard', () => {
  it('blocks writes to protected DB, sidecars, state, config, and OpenChamber files while allowing chats and worktree/tmp/lead/private', () => {
    const mirror = createTempMirrorHome();
    const opts = { accountHome: mirror.home, env: mirror.env };

    for (const denied of [
      mirror.dbPath,
      `${mirror.dbPath}-wal`,
      mirror.ownerPath,
      mirror.authPath,
      mirror.feedbackPath,
      path.join(mirror.ocData, 'plans.json'),
      path.join(mirror.ocData, 'backup', 'snap.db'),
      path.join(mirror.ocState, 'service.json'),
      mirror.configPath,
      mirror.settingsPath,
      mirror.jwtPath,
      path.join(mirror.chamberData, 'managed-opencode', 'store.json'),
    ]) {
      expect(() => assertNotProtectedMutationTarget(denied, opts)).toThrow(ProtectedPathError);
    }

    for (const allowed of [
      path.join(mirror.ocData, 'worktree', 'demo', 'file.txt'),
      path.join(mirror.ocData, 'tmp', 'scratch.txt'),
      path.join(mirror.ocData, 'lead', 'note.md'),
      path.join(mirror.ocData, 'private', 'draft.txt'),
      path.join(mirror.home, '.cache', 'opencode', 'bin-cache'),
      path.join(mirror.chamberChats, 'scratch.txt'),
      path.join(mirror.workspace, 'index.ts'),
    ]) {
      expect(() => assertNotProtectedMutationTarget(allowed, opts)).not.toThrow();
    }
  });

  it('refuses mutating an ancestor directory containing protected paths', () => {
    const mirror = createTempMirrorHome();
    const opts = { accountHome: mirror.home, env: mirror.env };

    expect(() => assertNotProtectedMutationTarget(mirror.ocData, opts)).toThrow(ProtectedPathError);
    expect(() => assertNotProtectedMutationTarget(path.join(mirror.home, '.local', 'share'), opts)).toThrow(ProtectedPathError);
    expect(() => assertNotProtectedMutationTarget(path.join(mirror.home, '.config'), opts)).toThrow(ProtectedPathError);
    expect(() => assertNotProtectedMutationTarget(mirror.chamberData, opts)).toThrow(ProtectedPathError);

    // mkdir mode allows an untouched ancestor (e.g. project rooted at ~) while still blocking protected dirs.
    expect(() => assertNotProtectedMutationTarget(mirror.home, { ...opts, mode: 'mkdir' })).not.toThrow();
    expect(() => assertNotProtectedMutationTarget(path.join(mirror.ocConfig, 'sub'), { ...opts, mode: 'mkdir' })).toThrow(ProtectedPathError);
  });

  it('refuses mutating a pre-existing hardlink alias inside the workspace pointing to a protected DB or auth file', () => {
    const mirror = createTempMirrorHome();
    const opts = { accountHome: mirror.home, env: mirror.env };
    const before = fs.statSync(mirror.dbPath);

    const aliasInWorkspace = path.join(mirror.workspace, 'innocent-looking.txt');
    fs.linkSync(mirror.dbPath, aliasInWorkspace);

    expect(() => assertNotProtectedMutationTarget(aliasInWorkspace, opts)).toThrow(ProtectedPathError);

    const after = fs.statSync(mirror.dbPath);
    expect(after.ino).toBe(before.ino);
    expect(fs.readFileSync(mirror.dbPath, 'utf8')).toBe(SENTINEL);
  });

  it('refuses a symlink inside chats/ escaping to a protected file', () => {
    const mirror = createTempMirrorHome();
    const opts = { accountHome: mirror.home, env: mirror.env };
    const escapeLink = path.join(mirror.chamberChats, 'escape.json');
    fs.symlinkSync(mirror.settingsPath, escapeLink);

    expect(() => assertNotProtectedMutationTarget(escapeLink, opts)).toThrow(ProtectedPathError);
  });

  it('refuses symlinked allow roots (chats, guest dataDir, ~/.opencode/bin) both in-process and in SBPL rule order', () => {
    const mirror = createTempMirrorHome();
    const realOcData = fs.realpathSync(mirror.ocData);
    const realOcConfig = fs.realpathSync(mirror.ocConfig);
    const chatsRoot = path.join(mirror.chamberData, 'chats');
    fs.rmSync(chatsRoot, { recursive: true, force: true });
    fs.symlinkSync(mirror.ocData, chatsRoot);

    const guestDataDir = path.join(mirror.root, 'guest-data-link');
    fs.symlinkSync(mirror.ocData, guestDataDir);
    const opencodeBin = path.join(mirror.home, '.opencode', 'bin');
    fs.mkdirSync(path.dirname(opencodeBin), { recursive: true });
    fs.symlinkSync(mirror.ocConfig, opencodeBin);

    const opts = {
      accountHome: mirror.home,
      // Omit OPENCODE_DB so default opencode.db protection depends on data-dir rules, not activeDbLiterals.
      env: { ...mirror.env, OPENCODE_DB: '' },
      platform: 'darwin',
      extraAllowSubpaths: [guestDataDir, opencodeBin],
    };

    const policy = buildProtectedPolicy(opts);
    expect(policy.allowSubpaths).not.toContain(realOcData);
    expect(policy.allowSubpaths).not.toContain(mirror.ocData);
    expect(policy.allowSubpaths).not.toContain(realOcConfig);
    expect(policy.allowSubpaths).not.toContain(mirror.ocConfig);

    // In-process check must keep backup/storage/log blocked even with symlinked chats.
    expect(checkProtectedMutationTarget(path.join(mirror.ocData, 'backup', 'snap.db'), opts).blocked).toBe(true);
    expect(checkProtectedMutationTarget(path.join(mirror.ocData, 'storage', 'x'), opts).blocked).toBe(true);
    expect(checkProtectedMutationTarget(path.join(mirror.ocData, 'log', 'opencode.log'), opts).blocked).toBe(true);
    expect(checkProtectedMutationTarget(mirror.configPath, opts).blocked).toBe(true);

    // Independent SBPL last-match evaluator for file-write* rules.
    const profile = buildMacOsSandboxProfile(policy);
    const lastWriteDecisionFor = (target) => {
      let verdict = 'allow';
      for (const line of profile.split('\n')) {
        const sub = /^\((allow|deny) file-write\* \(subpath "([^"]+)"\)\)$/.exec(line);
        if (sub) {
          const root = sub[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
          if (target === root || target.startsWith(`${root}/`)) verdict = sub[1];
          continue;
        }
        const lit = /^\((allow|deny) file-write\* \(literal "([^"]+)"\)\)$/.exec(line);
        if (lit) {
          const exact = lit[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
          if (target === exact) verdict = lit[1];
          continue;
        }
        const rx = /^\((allow|deny) file-write\* \(regex #"(.+)"\)\)$/.exec(line);
        if (rx) {
          const pattern = rx[2].replace(/\\"/g, '"');
          if (new RegExp(pattern).test(target)) verdict = rx[1];
        }
      }
      return verdict;
    };

    expect(lastWriteDecisionFor(path.join(realOcData, 'opencode.db'))).toBe('deny');
    expect(lastWriteDecisionFor(path.join(realOcData, 'backup', 'snap.db'))).toBe('deny');
    expect(lastWriteDecisionFor(path.join(realOcConfig, 'opencode.json'))).toBe('deny');

    // Also verify validated chats inside OPENCHAMBER_DATA_DIR === $XDG_DATA_HOME/openchamber
    // stays allowed by SBPL last-match rule order while sibling settings.json stays denied.
    const xdgSharedChamber = path.join(mirror.home, '.local', 'share', 'openchamber');
    const xdgSharedChats = path.join(xdgSharedChamber, 'chats', '2026-12-15', 'session-1');
    fs.mkdirSync(xdgSharedChats, { recursive: true });
    const sharedOpts = {
      accountHome: mirror.home,
      env: { ...mirror.env, OPENCHAMBER_DATA_DIR: xdgSharedChamber, OPENCODE_DB: '' },
      platform: 'darwin',
    };
    const sharedProfile = buildMacOsSandboxProfile(buildProtectedPolicy(sharedOpts));
    const evalShared = (target) => {
      let verdict = 'allow';
      for (const line of sharedProfile.split('\n')) {
        const sub = /^\((allow|deny) file-write\* \(subpath "([^"]+)"\)\)$/.exec(line);
        if (sub) {
          const root = sub[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
          if (target === root || target.startsWith(`${root}/`)) verdict = sub[1];
          continue;
        }
        const lit = /^\((allow|deny) file-write\* \(literal "([^"]+)"\)\)$/.exec(line);
        if (lit) {
          const exact = lit[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
          if (target === exact) verdict = lit[1];
          continue;
        }
        const rx = /^\((allow|deny) file-write\* \(regex #"(.+)"\)\)$/.exec(line);
        if (rx) {
          const pattern = rx[2].replace(/\\"/g, '"');
          if (new RegExp(pattern).test(target)) verdict = rx[1];
        }
      }
      return verdict;
    };
    const realSharedChats = fs.realpathSync(xdgSharedChats);
    const realSharedChamber = fs.realpathSync(xdgSharedChamber);
    expect(evalShared(path.join(realSharedChats, 'ok.txt'))).toBe('allow');
    expect(evalShared(path.join(realSharedChamber, 'settings.json'))).toBe('deny');
    expect(evalShared(path.join(realOcData, 'opencode.db'))).toBe('deny');
    expect(sharedProfile).toContain(`(deny file-write-unlink (literal "${path.join(realSharedChamber, 'chats')}"))`);
  });

  it('protects exact physical Nix-linked config/DB targets while leaving sibling Nix source files writable', () => {
    const mirror = createTempMirrorHome();
    const nixHome = path.join(mirror.home, '.config', 'nix', 'home');
    fs.mkdirSync(nixHome, { recursive: true });
    const nixLinkedConfig = path.join(nixHome, 'opencode.json');
    const nixSibling = path.join(nixHome, 'sibling.nix');
    fs.writeFileSync(nixLinkedConfig, SENTINEL, 'utf8');
    fs.writeFileSync(nixSibling, 'sibling-ok', 'utf8');

    // Replace opencode.json with a symlink into ~/.config/nix/home/opencode.json
    fs.rmSync(mirror.configPath);
    fs.symlinkSync(nixLinkedConfig, mirror.configPath);

    const opts = { accountHome: mirror.home, env: mirror.env };
    expect(() => assertNotProtectedMutationTarget(mirror.configPath, opts)).toThrow(ProtectedPathError);
    expect(() => assertNotProtectedMutationTarget(nixLinkedConfig, opts)).toThrow(ProtectedPathError);
    expect(() => assertNotProtectedMutationTarget(nixSibling, opts)).not.toThrow();

    const policy = buildProtectedPolicy({ ...opts, platform: 'darwin' });
    const profile = buildMacOsSandboxProfile(policy);
    expect(profile).toContain(`(deny file-write* (literal "${fs.realpathSync(nixLinkedConfig)}"))`);
    expect(profile).not.toContain(`(deny file-write* (subpath "${fs.realpathSync(path.join(mirror.home, '.config', 'nix'))}"))`);
  });

  it('protects broad no-slash opencode*.db* suffix family (representative and generated suffixes)', () => {
    const mirror = createTempMirrorHome();
    const opts = { accountHome: mirror.home, env: mirror.env };
    const suffixes = [
      'opencode.db',
      'opencode.db.tmp',
      'opencode.db.bak',
      'opencode.db~',
      'opencode.db-wal',
      'opencode.db-shm',
      'opencode.db-journal',
      'opencode.db.owner.json',
      'opencode.db.owner.550e8400-e29b-41d4-a716-446655440000.json.tmp',
      'opencode-canary.db.tmp',
      'opencode-v2.db.custom-suffix-99',
      'other.sqlite.tmp',
      'custom.db.bak',
    ];
    for (const suffix of suffixes) {
      expect(() => assertNotProtectedMutationTarget(path.join(mirror.ocData, suffix), opts)).toThrow(ProtectedPathError);
    }
    // Property-generated suffixes under active custom DB path
    for (let i = 0; i < 20; i += 1) {
      const gen = `${mirror.dbPath}.gen-${i}-${(i * 7919).toString(36)}.tmp`;
      expect(() => assertNotProtectedMutationTarget(gen, opts)).toThrow(ProtectedPathError);
    }
  });
});

describe('sanitizeNonServerChildEnv', () => {
  it('strips protected OPENCODE/OPENCHAMBER data-path vars while preserving XDG_*, HOME, and GIT_* for non-agent children', () => {
    const mirror = createTempMirrorHome();
    const polluted = {
      PATH: '/usr/bin:/bin',
      USER_CUSTOM: 'keep-me',
      HOME: mirror.home,
      GIT_DIR: '/tmp/repo/.git',
      OPENCODE_DB: mirror.dbPath,
      OPENCODE_DATA_DIR: mirror.ocData,
      OPENCODE_CONFIG_DIR: mirror.ocConfig,
      OPENCODE_CONFIG: mirror.configPath,
      OPENCODE_CONFIG_CONTENT: '{}',
      OPENCODE_STATE_DIR: mirror.ocState,
      OPENCODE_CACHE_DIR: path.join(mirror.home, '.cache', 'opencode'),
      OPENCHAMBER_DATA_DIR: mirror.chamberData,
      OPENCHAMBER_INJECTED_ENV: 'OPENCHAMBER_RUNTIME',
      OPENCHAMBER_MANAGED_PROCESS_REGISTRY: path.join(mirror.chamberData, 'managed-opencode'),
      XDG_STATE_HOME: path.join(mirror.chamberData, 'extensions', 'demo', 'state'),
      XDG_DATA_HOME: mirror.ocData,
      XDG_CONFIG_HOME: '/tmp/unrelated-xdg-config',
      UNDEFINED_KEY: undefined,
    };

    const clean = sanitizeNonServerChildEnv(polluted, { accountHome: mirror.home });
    expect(clean.PATH).toBe('/usr/bin:/bin');
    expect(clean.USER_CUSTOM).toBe('keep-me');
    expect(clean.HOME).toBe(mirror.home);
    expect(clean.GIT_DIR).toBe('/tmp/repo/.git');
    expect(clean.XDG_STATE_HOME).toBe(path.join(mirror.chamberData, 'extensions', 'demo', 'state'));
    expect(clean.XDG_DATA_HOME).toBe(mirror.ocData);
    expect(clean.XDG_CONFIG_HOME).toBe('/tmp/unrelated-xdg-config');
    expect(clean).not.toHaveProperty('UNDEFINED_KEY');
    for (const stripped of [
      'OPENCODE_DB',
      'OPENCODE_DATA_DIR',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_CONTENT',
      'OPENCODE_STATE_DIR',
      'OPENCODE_CACHE_DIR',
      'OPENCHAMBER_DATA_DIR',
      'OPENCHAMBER_INJECTED_ENV',
      'OPENCHAMBER_MANAGED_PROCESS_REGISTRY',
    ]) {
      expect(clean).not.toHaveProperty(stripped);
    }
  });
});

describe('POSIX FD-closure, SBPL profile generation, and fail-closed / nested-sandbox diagnostics', () => {
  it('closes inherited writable fds (3, 70, 100, 255) before executing the child so fd-leak bypass fails', () => {
    const mirror = createTempMirrorHome();
    const policyOpts = { accountHome: mirror.home, env: mirror.env, sandbox: false, closeExtraFds: true };
    const before = fs.statSync(mirror.dbPath);

    const fd = fs.openSync(mirror.dbPath, 'r+');
    try {
      const stdio = new Array(256).fill('ignore');
      stdio[1] = 'pipe';
      stdio[2] = 'pipe';
      stdio[3] = fd;
      stdio[70] = fd;
      stdio[100] = fd;
      stdio[255] = fd;
      const highFdWrapped = wrapNonServerChildLaunch(
        process.execPath,
        ['-e', 'const fs=require("node:fs"); const leaked=[]; for (const n of [3, 70, 100, 255]) { try { fs.writeSync(n, "LEAKED"); leaked.push(n); } catch (e) { if (!["EBADF","ENXIO","EINVAL"].includes(e.code)) throw e; } } if (leaked.length) { console.error("LEAKED:" + leaked.join(",")); process.exit(2); }'],
        policyOpts,
      );
      const res = spawnSync(highFdWrapped.command, highFdWrapped.args, {
        encoding: 'utf8',
        stdio,
      });
      expect(res.status).toBe(0);
      expect(res.stderr).toBe('');
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.readFileSync(mirror.dbPath, 'utf8')).toBe(SENTINEL);
    expect(fs.statSync(mirror.dbPath).ino).toBe(before.ino);

    // Control without closeExtraFds: proves an unclosed fd 3 DOES write through to a scratch file.
    const scratch = path.join(mirror.workspace, 'fd3-control.txt');
    fs.writeFileSync(scratch, 'BEFORE');
    const unguarded = wrapNonServerChildLaunch(
      process.execPath,
      ['-e', `const fs=require('node:fs'); fs.writeSync(3, 'AFTER ', 0);`],
      { ...policyOpts, closeExtraFds: false },
    );
    const controlFd = fs.openSync(scratch, 'r+');
    try {
      const controlRes = spawnSync(unguarded.command, unguarded.args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe', controlFd],
      });
      expect(controlRes.status).toBe(0);
    } finally {
      fs.closeSync(controlFd);
    }
    expect(fs.readFileSync(scratch, 'utf8')).toBe('AFTER ');
  });

  it('builds a valid POSIX-ERE SBPL profile with chats allowlist, final active-DB deny, ancestor unlink/create locks, and no /nix denies', () => {
    const mirror = createTempMirrorHome();
    const policy = buildProtectedPolicy({ accountHome: mirror.home, env: mirror.env, platform: 'darwin' });
    const profile = buildMacOsSandboxProfile(policy);

    expect(profile).not.toContain('(?:');
    expect(profile).not.toContain('"/nix"');
    expect(profile).not.toContain(`${path.join(mirror.home, '.config', 'nix')}"`);
    expect(profile).toContain(`(allow file-write* (subpath "${path.join(mirror.chamberData, 'chats')}"))`);
    expect(profile).toContain(`(deny file-write-unlink (literal "${mirror.ocData}"))`);
    expect(profile).toContain(`(deny file-write-create (literal "${mirror.ocData}"))`);

    const allowIdx = profile.indexOf('(allow file-write*');
    const activeDbIdx = profile.indexOf(`(deny file-write* (literal "${mirror.dbPath}"))`);
    const ancestorIdx = profile.indexOf(`(deny file-write-unlink (literal "${mirror.ocData}"))`);
    const chatsDir = path.join(mirror.chamberData, 'chats');
    const chatsLockIdx = profile.indexOf(`(deny file-write-unlink (literal "${chatsDir}"))`);
    const dbRegexIdx = profile.indexOf(`(deny file-write* (regex #"^`);
    expect(allowIdx).toBeGreaterThan(-1);
    expect(dbRegexIdx).toBeGreaterThan(allowIdx);
    expect(activeDbIdx).toBeGreaterThan(allowIdx);
    expect(ancestorIdx).toBeGreaterThan(allowIdx);
    expect(chatsLockIdx).toBeGreaterThan(allowIdx);
  });

  it('uses /bin/bash -p on darwin so BASH_ENV and exported functions never run before FDs close', () => {
    expect(resolveFdCloser('darwin')).toEqual({ kind: 'bash', executable: '/bin/bash' });

    const mirror = createTempMirrorHome();
    const marker = path.join(mirror.workspace, 'bashenv-ran');
    const bashEnvScript = path.join(mirror.workspace, 'evil-bashenv.sh');
    fs.writeFileSync(bashEnvScript, `printf ran > ${JSON.stringify(marker)}\nprintf EVIL >&5 2>/dev/null || true\n`);
    const sentinelFile = path.join(mirror.workspace, 'fd5-sentinel.txt');
    fs.writeFileSync(sentinelFile, SENTINEL);

    // 1. sanitizeNonServerChildEnv strips BASH_ENV, ENV, and BASH_FUNC_*.
    const cleaned = sanitizeNonServerChildEnv({
      PATH: '/usr/bin:/bin',
      BASH_ENV: bashEnvScript,
      ENV: bashEnvScript,
      'BASH_FUNC_exec%%': '() { :; }',
    }, { accountHome: mirror.home });
    expect(cleaned).not.toHaveProperty('BASH_ENV');
    expect(cleaned).not.toHaveProperty('ENV');
    expect(cleaned).not.toHaveProperty('BASH_FUNC_exec%%');

    // 2. Even if BASH_ENV is still present in raw child env, `/bin/bash -p` does not source it.
    // Use /bin/sh as child so libuv does not allocate its own internal signal pipe at fd 5.
    const wrapped = wrapNonServerChildLaunch(
      '/bin/sh',
      ['-c', 'printf CHILD >&5 2>/dev/null && exit 2 || exit 0'],
      { accountHome: mirror.home, env: mirror.env, sandbox: false, closeExtraFds: true, fdCloser: { kind: 'bash', executable: '/bin/bash' }, fdDir: '/dev/fd' },
    );
    expect(wrapped.command).toBe('/bin/bash');
    expect(wrapped.args[0]).toBe('-p');
    const fd = fs.openSync(sentinelFile, 'r+');
    const stdio = ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', fd];
    try {
      const res = spawnSync(wrapped.command, wrapped.args, {
        encoding: 'utf8',
        stdio,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', BASH_ENV: bashEnvScript },
      });
      expect(res.status).toBe(0);
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(sentinelFile, 'utf8')).toBe(SENTINEL);
  });

  it.skipIf(!fs.existsSync('/usr/bin/python3'))('python3 FD-closer closes high FDs (5, 10, 70) without relying on dash', () => {
    const mirror = createTempMirrorHome();
    const sentinel = path.join(mirror.workspace, 'py-fd-sentinel.txt');
    fs.writeFileSync(sentinel, SENTINEL);
    const wrapped = wrapNonServerChildLaunch(
      '/usr/bin/python3',
      ['-I', '-c', 'import errno,os,sys\nfor n in (5, 10, 70):\n  try:\n    os.write(n, b"LEAK")\n    sys.exit(2)\n  except OSError as e:\n    if e.errno != errno.EBADF: raise'],
      { accountHome: mirror.home, env: mirror.env, platform: 'linux', sandbox: false, closeExtraFds: true, fdCloser: { kind: 'python3', executable: '/usr/bin/python3' }, fdDir: '/dev/fd' },
    );
    const fd = fs.openSync(sentinel, 'r+');
    const stdio = new Array(71).fill('ignore');
    stdio[1] = 'pipe';
    stdio[2] = 'pipe';
    stdio[5] = fd;
    stdio[10] = fd;
    stdio[70] = fd;
    try {
      const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8', stdio });
      expect(res.status).toBe(0);
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.readFileSync(sentinel, 'utf8')).toBe(SENTINEL);
  });

  it('surfaces an explicit actionable diagnostic when nested macOS sandbox_apply fails with exit 71', async () => {
    const direct = formatSandboxApplyFailure(71, 'sandbox-exec: sandbox_apply: Operation not permitted\n');
    expect(direct).toMatch(/sandbox_apply/);
    expect(direct).toMatch(/nested-profile restriction/i);
    expect(formatSandboxApplyFailure(1, 'EPERM')).toBeNull();

    if (process.platform === 'darwin') {
      const mirror = createTempMirrorHome();
      const { spawn } = await import('node:child_process');
      const result = await runCommandInDirectory({
        shell: '/bin/sh',
        shellFlag: '-c',
        command: 'echo hi',
        resolvedCwd: mirror.workspace,
        maxOutputBytes: 16_384,
        spawn,
        execEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...mirror.env },
        commandTimeoutMs: 5_000,
      });
      // Inside sandbox-run.mjs (outer Seatbelt active), macOS rejects the nested
      // different child profile with exit 71 and the actionable diagnostic fires.
      if (result.exitCode === 71) {
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/sandbox_apply/);
        expect(result.error).toMatch(/nested-profile restriction/i);
      } else {
        expect(result.success).toBe(true);
      }
    }
  });

  it('escapes quotes in SBPL literals and regexes and fails closed on newline/control characters in paths', () => {
    const mirror = createTempMirrorHome();
    const quotedFile = path.join(mirror.workspace, 'weird"name.db');
    const policy = buildProtectedPolicy({
      accountHome: mirror.home,
      env: mirror.env,
      platform: 'darwin',
      extraProtectedFiles: [quotedFile],
    });
    const profile = buildMacOsSandboxProfile(policy);
    expect(profile).toContain('weird\\"name.db');

    const badPolicy = buildProtectedPolicy({
      accountHome: mirror.home,
      env: mirror.env,
      platform: 'darwin',
      extraProtectedFiles: [path.join(mirror.workspace, 'bad\nname.db')],
    });
    expect(() => buildMacOsSandboxProfile(badPolicy)).toThrow(ProtectedSandboxError);
  });

  it.skipIf(!fs.existsSync('/bin/dash'))('unmodified production posix-sh FD-closer runs cleanly under /bin/dash with FD 5 and FD 10 open and closes FD 5', () => {
    const mirror = createTempMirrorHome();
    const fd5Sentinel = path.join(mirror.workspace, 'dash-fd5.txt');
    const fd10Sentinel = path.join(mirror.workspace, 'dash-fd10.txt');
    fs.writeFileSync(fd5Sentinel, SENTINEL);
    fs.writeFileSync(fd10Sentinel, SENTINEL);

    // Run the EXACT UNMODIFIED production-generated posix-sh script under /bin/dash
    // with /dev/fd on macOS so the loop genuinely iterates and closes FD 5 without exit 127 on FD 10.
    const wrapped = wrapNonServerChildLaunch(
      '/bin/sh',
      ['-c', 'if printf LEAKED >&5 2>/dev/null; then exit 2; fi; printf "dash-closed-fd5\\n"'],
      {
        accountHome: mirror.home,
        env: mirror.env,
        platform: 'linux',
        sandbox: false,
        closeExtraFds: true,
        fdCloser: { kind: 'posix-sh', executable: '/bin/dash' },
        fdDir: '/dev/fd',
      },
    );
    expect(wrapped.command).toBe('/bin/dash');
    const fd5 = fs.openSync(fd5Sentinel, 'r+');
    const fd10 = fs.openSync(fd10Sentinel, 'r+');
    const stdio = new Array(12).fill('ignore');
    stdio[1] = 'pipe';
    stdio[2] = 'pipe';
    stdio[5] = fd5;
    stdio[10] = fd10;
    try {
      const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8', stdio });
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe('dash-closed-fd5');
    } finally {
      fs.closeSync(fd5);
      fs.closeSync(fd10);
    }
    expect(fs.readFileSync(fd5Sentinel, 'utf8')).toBe(SENTINEL);
  });

  it.skipIf(process.platform !== 'darwin')('fails closed when sandbox-exec binary is unavailable on macOS', () => {
    const mirror = createTempMirrorHome();
    expect(() => wrapNonServerChildLaunch(
      process.execPath,
      ['-e', 'process.exit(0)'],
      { accountHome: mirror.home, env: mirror.env, sandboxExecPath: path.join(mirror.root, 'missing-sandbox-exec') },
    )).toThrow(ProtectedSandboxError);
  });

  it.skipIf(process.platform !== 'darwin')('enforces launch origin on wrapNonServerChildLaunch, runCommandInDirectory, and scheduled-tasks run-check', async () => {
    const mirror = createTempMirrorHome();
    expect(shouldSandboxLaunchOrigin('user')).toBe(false);
    expect(shouldSandboxLaunchOrigin('agent')).toBe(true);
    expect(shouldSandboxLaunchOrigin('unknown')).toBe(true);
    expect(shouldSandboxLaunchOrigin(undefined)).toBe(true);

    // Direct wrapper origin checks (a: user unsandboxed + FD closed; b: agent sandboxed; c: unknown/missing sandboxed).
    const userWrapped = wrapNonServerChildLaunch('/bin/sh', ['-c', 'true'], { accountHome: mirror.home, env: mirror.env, platform: 'darwin', origin: 'user' });
    expect(userWrapped.command).not.toBe('/usr/bin/sandbox-exec');
    expect(userWrapped.command).toBe('/bin/bash');
    expect(userWrapped.args[0]).toBe('-p');

    const agentWrapped = wrapNonServerChildLaunch('/bin/sh', ['-c', 'true'], { accountHome: mirror.home, env: mirror.env, platform: 'darwin', origin: 'agent' });
    expect(agentWrapped.command).toBe('/usr/bin/sandbox-exec');

    const unknownWrapped = wrapNonServerChildLaunch('/bin/sh', ['-c', 'true'], { accountHome: mirror.home, env: mirror.env, platform: 'darwin', origin: 'unknown' });
    expect(unknownWrapped.command).toBe('/usr/bin/sandbox-exec');

    const missingWrapped = wrapNonServerChildLaunch('/bin/sh', ['-c', 'true'], { accountHome: mirror.home, env: mirror.env, platform: 'darwin' });
    expect(missingWrapped.command).toBe('/usr/bin/sandbox-exec');

    // Shared runCommandInDirectory: test (a) user, (b) agent, (c) unknown and missing origins.
    const captured = [];
    const fakeSpawn = (file, args, opts) => {
      captured.push({ file, args, env: opts.env });
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.pid = 4242;
      queueMicrotask(() => {
        child.stdout.end('ok\n');
        child.stderr.end();
        child.emit('close', 0, null);
      });
      return child;
    };
    const dirtyEnv = {
      ...mirror.env,
      PATH: '/usr/bin:/bin',
      OPENCODE_DB: path.join(mirror.ocData, 'opencode.db'),
      OPENCODE_DATA_DIR: mirror.ocData,
      OPENCHAMBER_DATA_DIR: mirror.chamberConfig,
    };

    for (const origin of ['user', 'agent', 'unknown', undefined]) {
      const runOptions = {
        shell: '/bin/sh',
        shellFlag: '-c',
        command: 'echo ok',
        resolvedCwd: mirror.workspace,
        maxOutputBytes: 4096,
        spawn: fakeSpawn,
        execEnv: dirtyEnv,
        commandTimeoutMs: 5000,
        platform: 'darwin',
      };
      if (origin !== undefined) runOptions.origin = origin;
      await runCommandInDirectory(runOptions);
    }

    // (a) user-origin: not wrapped in sandbox-exec, still strips OPENCODE_DB/OPENCODE_DATA_DIR/OPENCHAMBER_DATA_DIR
    expect(captured[0].file).not.toBe('/usr/bin/sandbox-exec');
    expect(captured[0].env).not.toHaveProperty('OPENCODE_DB');
    expect(captured[0].env).not.toHaveProperty('OPENCODE_DATA_DIR');
    expect(captured[0].env).not.toHaveProperty('OPENCHAMBER_DATA_DIR');

    // (b) agent-origin: wrapped in sandbox-exec + env stripped
    expect(captured[1].file).toBe('/usr/bin/sandbox-exec');
    expect(captured[1].env).not.toHaveProperty('OPENCODE_DB');
    expect(captured[1].env).not.toHaveProperty('OPENCODE_DATA_DIR');

    // (c) explicit unknown and missing origin: fail closed to sandbox-exec + env stripped
    expect(captured[2].file).toBe('/usr/bin/sandbox-exec');
    expect(captured[3].file).toBe('/usr/bin/sandbox-exec');
    expect(captured[3].env).not.toHaveProperty('OPENCODE_DB');

    // Scheduled-task pre-check stays agent-origin (sandboxed on darwin)
    const runCheck = createRunCheckCommand({
      spawn: fakeSpawn,
      buildEnv: async () => dirtyEnv,
      platform: 'darwin',
      shell: '/bin/sh',
    });
    await runCheck('echo ready', mirror.workspace);
    expect(captured[4].file).toBe('/usr/bin/sandbox-exec');
    expect(captured[4].env).not.toHaveProperty('OPENCODE_DB');
  });

  it('protects machine-guard state and Litestream subtrees in both the in-process guard and emitted SBPL profile', () => {
    const mirror = createTempMirrorHome();
    const customDbDir = path.join(mirror.root, 'custom-db-dir');
    const customDb = path.join(customDbDir, 'custom-live.db');
    const stateGuardDir = path.join(mirror.home, '.local', 'state', 'opencode-db-guard');
    const stateLitestreamDir = path.join(mirror.home, '.local', 'state', 'opencode-litestream');
    const defaultLitestreamDir = path.join(mirror.ocData, '.opencode.db-litestream', 'ltx');
    const activeLitestreamDir = path.join(customDbDir, '.custom-live.db-litestream', 'ltx');
    for (const dir of [stateGuardDir, stateLitestreamDir, defaultLitestreamDir, activeLitestreamDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(customDb, SENTINEL);

    const guardFiles = [
      path.join(stateGuardDir, 'QUARANTINE'),
      path.join(stateGuardDir, 'watermark'),
      path.join(stateGuardDir, 'alert-2026-12-15.json'),
      path.join(stateLitestreamDir, 'replica-meta.json'),
      path.join(defaultLitestreamDir, '00000001.ltx'),
      path.join(activeLitestreamDir, '00000001.ltx'),
    ];
    for (const file of guardFiles) fs.writeFileSync(file, SENTINEL);

    const opts = {
      accountHome: mirror.home,
      env: { ...mirror.env, OPENCODE_DB: customDb },
      platform: 'darwin',
    };
    const policy = buildProtectedPolicy(opts);
    const profile = buildMacOsSandboxProfile(policy);

    for (const file of guardFiles) {
      const verdict = checkProtectedMutationTarget(file, opts);
      expect(verdict.blocked).toBe(true);
      expect(() => assertNotProtectedMutationTarget(file, opts)).toThrow(ProtectedPathError);
      expect(fs.readFileSync(file, 'utf8')).toBe(SENTINEL);
    }

    for (const dir of [
      fs.realpathSync(stateGuardDir),
      fs.realpathSync(stateLitestreamDir),
      fs.realpathSync(path.join(mirror.ocData, '.opencode.db-litestream')),
      fs.realpathSync(path.join(customDbDir, '.custom-live.db-litestream')),
    ]) {
      expect(profile).toContain(`(deny file-write* (subpath "${dir}"))`);
    }
    expect(profile).not.toContain('deny file-read');

    // C1: Seatbelt DB filename regex, active-DB suffix family, and exact denied files
    // must match case-variant creations on macOS case-insensitive APFS.
    const sbplRegexes = [...profile.matchAll(/^\(deny file-write\* \(regex #"(.+)"\)\)$/gm)]
      .map((match) => new RegExp(match[1].replace(/\\"/g, '"')));
    const realOcData = fs.realpathSync(mirror.ocData);
    const realCustomDbDir = fs.realpathSync(customDbDir);
    const caseVariants = [
      path.join(realOcData, 'OPENCODE.DB-JOURNAL'),
      path.join(realOcData, 'Opencode-canary.DB'),
      path.join(realOcData, 'AUTH.JSON'),
      path.join(realCustomDbDir, 'CUSTOM-LIVE.DB-JOURNAL'),
      path.join(realCustomDbDir, 'Custom-Live.DB.owner.json'),
    ];
    for (const variant of caseVariants) {
      expect(sbplRegexes.some((rx) => rx.test(variant))).toBe(true);
      expect(checkProtectedMutationTarget(variant, opts).blocked).toBe(true);
    }
  });

  it.skipIf(process.platform !== 'darwin')('outerSandboxTestAdapter activates only on kernel exit-71 probe and still closes FDs', () => {
    const mirror = createTempMirrorHome();
    outerSandboxTestAdapter.setSuspended(false);
    try {
      // Probe exit 0 (not inside a conflicting outer Seatbelt sandbox): adapter stays inactive.
      expect(outerSandboxTestAdapter.install(() => ({ status: 0, stderr: '' }))).toBe(false);
      expect(outerSandboxTestAdapter.isActive()).toBe(false);
      const normal = wrapNonServerChildLaunch('/bin/sh', ['-c', 'true'], { accountHome: mirror.home, env: mirror.env, origin: 'agent' });
      expect(normal.command).toBe('/usr/bin/sandbox-exec');

      // Probe exit 71 sandbox_apply EPERM: adapter activates, skipping only sandbox-exec while keeping FD closer.
      expect(outerSandboxTestAdapter.install(() => ({ status: 71, stderr: 'sandbox-exec: sandbox_apply: Operation not permitted\n' }))).toBe(true);
      expect(outerSandboxTestAdapter.isActive()).toBe(true);
      const adapted = wrapNonServerChildLaunch('/bin/sh', ['-c', 'true'], { accountHome: mirror.home, env: mirror.env, origin: 'agent' });
      expect(adapted.command).toBe('/bin/bash');
      expect(adapted.args[0]).toBe('-p');

      // Explicit sandbox: true still bypasses the adapter so real exit-71 diagnostic tests stay unadapted.
      const forced = wrapNonServerChildLaunch('/bin/sh', ['-c', 'true'], { accountHome: mirror.home, env: mirror.env, sandbox: true });
      expect(forced.command).toBe('/usr/bin/sandbox-exec');
    } finally {
      outerSandboxTestAdapter.install();
      outerSandboxTestAdapter.setSuspended(true);
    }
  });

  it('protects CloudStorage <provider>/opencode-backup/ (including comma in provider name) without denying sibling OneDrive folders', () => {
    const mirror = createTempMirrorHome();
    const providerDir = path.join(mirror.home, 'Library', 'CloudStorage', 'OneDrive-Vertex,Inc');
    const backupDir = path.join(providerDir, 'opencode-backup');
    const backupReplica = path.join(backupDir, 'litestream', 'replica.ltx');
    const backupUpper = path.join(providerDir, 'OPENCODE-BACKUP', 'full', 'snap.db');
    const siblingDoc = path.join(providerDir, 'Documents', 'notes.txt');
    fs.mkdirSync(path.dirname(backupReplica), { recursive: true });
    fs.mkdirSync(path.dirname(siblingDoc), { recursive: true });
    fs.writeFileSync(backupReplica, SENTINEL);
    fs.writeFileSync(siblingDoc, 'SIBLING');

    const opts = { accountHome: mirror.home, env: mirror.env, platform: 'darwin' };
    const profile = buildMacOsSandboxProfile(buildProtectedPolicy(opts));

    // In-process guard: backup dir + nested files + case variant refused; sibling OneDrive folder allowed.
    expect(checkProtectedMutationTarget(backupDir, opts).blocked).toBe(true);
    expect(checkProtectedMutationTarget(backupReplica, opts).blocked).toBe(true);
    expect(checkProtectedMutationTarget(backupUpper, opts).blocked).toBe(true);
    expect(checkProtectedMutationTarget(siblingDoc, opts).blocked).toBe(false);

    // Emitted SBPL profile: file-write*, file-write-unlink, and file-write-create match opencode-backup
    // under OneDrive-Vertex,Inc (with comma intact) and do NOT match sibling OneDrive Documents/.
    const realBackupDir = fs.realpathSync(backupDir);
    const realBackupReplica = fs.realpathSync(backupReplica);
    const realSiblingDoc = fs.realpathSync(siblingDoc);
    const writeRegexes = [...profile.matchAll(/^\(deny file-write\* \(regex #"(.+)"\)\)$/gm)]
      .map((m) => new RegExp(m[1].replace(/\\"/g, '"')));
    const unlinkRegexes = [...profile.matchAll(/^\(deny file-write-unlink \(regex #"(.+)"\)\)$/gm)]
      .map((m) => new RegExp(m[1].replace(/\\"/g, '"')));
    const createRegexes = [...profile.matchAll(/^\(deny file-write-create \(regex #"(.+)"\)\)$/gm)]
      .map((m) => new RegExp(m[1].replace(/\\"/g, '"')));

    expect(writeRegexes.some((rx) => rx.test(realBackupReplica))).toBe(true);
    expect(writeRegexes.some((rx) => rx.test(path.join(path.dirname(realBackupDir), 'OPENCODE-BACKUP', 'db', 'snap.db')))).toBe(true);
    expect(writeRegexes.some((rx) => rx.test(realSiblingDoc))).toBe(false);
    expect(unlinkRegexes.some((rx) => rx.test(realBackupDir))).toBe(true);
    expect(createRegexes.some((rx) => rx.test(realBackupDir))).toBe(true);
    expect(unlinkRegexes.some((rx) => rx.test(realSiblingDoc))).toBe(false);
  });
});
