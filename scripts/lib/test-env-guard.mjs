import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Strict test-environment guard: tests must NEVER place DB, data, state, config, or cache
// roots anywhere inside real OpenCode or OpenChamber locations (no worktree/lead/tmp/chats
// carve-outs for test data roots). This is intentionally stricter than the runtime child
// sandbox allowlist.
const OPENCODE_DATA_DB_FILENAME = /^(?:opencode[^/]*\.db[^/]*|[^/]+\.(?:db|sqlite|sqlite3)(?:[.-][^/]*)?)$/i;

const stripTrailingSep = (value) => {
  const resolved = path.resolve(value);
  const root = path.parse(resolved).root;
  return resolved.length > root.length ? resolved.replace(/[\\/]+$/, '') : resolved;
};

export const canonicalizePath = (targetPath) => {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw new Error('Path must be a non-empty string');
  }
  if (targetPath.includes('\0')) {
    throw new Error('Path must not contain NUL bytes');
  }
  const absolute = stripTrailingSep(targetPath);
  const tail = [];
  let current = absolute;
  while (true) {
    try {
      const real = stripTrailingSep(fs.realpathSync(current));
      return tail.length === 0 ? real : stripTrailingSep(path.join(real, ...tail.reverse()));
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return absolute;
      }
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      tail.push(path.basename(current));
      current = parent;
    }
  }
};

export const isPathWithin = (candidatePath, rootPath) => {
  const candidate = stripTrailingSep(candidatePath);
  const root = stripTrailingSep(rootPath);
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

export const resolveRealAccountHome = () => {
  try {
    const info = os.userInfo();
    if (info?.homedir && info.homedir.trim().length > 0) {
      return stripTrailingSep(info.homedir);
    }
  } catch {
    // Fallback below when passwd lookup is unavailable.
  }
  return stripTrailingSep(os.homedir());
};

const collectForms = (targetPath) => {
  const lexical = stripTrailingSep(targetPath);
  const canonical = canonicalizePath(lexical);
  return canonical !== lexical ? [lexical, canonical] : [lexical];
};

export const buildProtectedLiveRoots = ({ accountHome = resolveRealAccountHome(), platform = process.platform } = {}) => {
  const homes = [...new Set([stripTrailingSep(accountHome), canonicalizePath(accountHome)])];
  const protectedDirs = new Set();

  for (const home of homes) {
    for (const dir of [
      path.join(home, '.local', 'share', 'opencode'),
      path.join(home, '.local', 'state', 'opencode'),
      path.join(home, '.local', 'state', 'opencode-db-guard'),
      path.join(home, '.local', 'state', 'opencode-litestream'),
      path.join(home, '.config', 'opencode'),
      path.join(home, '.cache', 'opencode'),
      path.join(home, '.opencode'),
      path.join(home, '.config', 'openchamber'),
      path.join(home, '.config', 'openchamber-dev'),
      path.join(home, '.local', 'share', 'openchamber'),
      path.join(home, '.local', 'share', 'openchamber-dev'),
      path.join(home, '.local', 'state', 'openchamber'),
      path.join(home, '.local', 'state', 'openchamber-dev'),
      path.join(home, '.cache', 'openchamber'),
      path.join(home, '.openchamber'),
    ]) {
      for (const form of collectForms(dir)) protectedDirs.add(form);
    }

    if (platform === 'darwin') {
      for (const appName of [
        'OpenCode',
        'opencode',
        'OpenChamber',
        'OpenChamber Dev',
        'openchamber',
        'ai.opencode.desktop',
        'ai.opencode.desktop.dev',
      ]) {
        for (const form of collectForms(path.join(home, 'Library', 'Application Support', appName))) {
          protectedDirs.add(form);
        }
      }
    } else if (platform === 'linux') {
      for (const form of collectForms(path.join(home, '.config', 'OpenChamber'))) {
        protectedDirs.add(form);
      }
    }
  }

  return {
    accountHome: stripTrailingSep(accountHome),
    homes,
    protectedDirs: [...protectedDirs],
  };
};

export const isProtectedLivePath = (candidatePath, options = {}) => {
  const roots = options.roots ?? buildProtectedLiveRoots(options);
  const forms = [stripTrailingSep(candidatePath), canonicalizePath(candidatePath)];

  for (const form of forms) {
    for (const dir of roots.protectedDirs) {
      if (isPathWithin(form, dir)) {
        return { protected: true, reason: `inside live protected root ${dir}` };
      }
      if (path.dirname(form) === dir && OPENCODE_DATA_DB_FILENAME.test(path.basename(form))) {
        return { protected: true, reason: `matches live database suffix family under ${dir}` };
      }
    }
  }

  return { protected: false };
};

const resolveConfiguredDb = (env, fallbackHome) => {
  const raw = (env.OPENCODE_DB ?? '').trim();
  if (!raw || raw === ':memory:') return null;
  const home = (env.HOME ?? '').trim() || fallbackHome;
  const dataHome = (env.XDG_DATA_HOME ?? '').trim() || path.join(home, '.local', 'share');
  const dataDir = (env.OPENCODE_DATA_DIR ?? '').trim() || path.join(dataHome, 'opencode');
  return path.resolve(dataDir, raw);
};

export const assertSafeTestEnvironment = (env = process.env, options = {}) => {
  const roots = buildProtectedLiveRoots(options);
  const allowedRoot = options.allowedRoot ? canonicalizePath(options.allowedRoot) : null;
  const violations = [];

  const checkPath = (label, rawValue, { resolveAgainstDbDir = false, disallowRootEscape = false } = {}) => {
    const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!trimmed) return;
    if (resolveAgainstDbDir && trimmed === ':memory:') return;
    const resolved = resolveAgainstDbDir ? resolveConfiguredDb(env, roots.accountHome) : path.resolve(trimmed);
    if (!resolved) return;
    const canonical = canonicalizePath(resolved);
    const verdict = isProtectedLivePath(resolved, { roots });
    if (verdict.protected) {
      violations.push(`${label}=${trimmed} (resolved: ${canonical}) ${verdict.reason}`);
      return;
    }
    if (allowedRoot && disallowRootEscape && !isPathWithin(canonical, allowedRoot)) {
      violations.push(`${label}=${trimmed} (resolved: ${canonical}) escapes isolated test root ${allowedRoot}`);
    }
  };

  checkPath('OPENCODE_DB', env.OPENCODE_DB, { resolveAgainstDbDir: true, disallowRootEscape: true });
  checkPath('OPENCODE_DATA_DIR', env.OPENCODE_DATA_DIR, { disallowRootEscape: true });
  checkPath('OPENCODE_CONFIG_DIR', env.OPENCODE_CONFIG_DIR, { disallowRootEscape: true });
  checkPath('OPENCODE_CONFIG', env.OPENCODE_CONFIG, { disallowRootEscape: true });
  checkPath('OPENCODE_STATE_DIR', env.OPENCODE_STATE_DIR, { disallowRootEscape: true });
  checkPath('OPENCODE_CACHE_DIR', env.OPENCODE_CACHE_DIR, { disallowRootEscape: true });
  checkPath('OPENCHAMBER_DATA_DIR', env.OPENCHAMBER_DATA_DIR, { disallowRootEscape: true });
  checkPath('OPENCHAMBER_MANAGED_PROCESS_REGISTRY', env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY, { disallowRootEscape: true });
  checkPath('OPENCHAMBER_CHATS_DIR', env.OPENCHAMBER_CHATS_DIR, { disallowRootEscape: true });

  for (const xdgKey of ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR']) {
    const raw = (env[xdgKey] ?? '').trim();
    if (!raw) continue;
    const canonical = canonicalizePath(raw);
    const verdict = isProtectedLivePath(canonical, { roots });
    if (verdict.protected) {
      violations.push(`${xdgKey}=${raw} (resolved: ${canonical}) ${verdict.reason}`);
      continue;
    }
    if (options.requireIsolatedRoots) {
      for (const app of ['opencode', 'openchamber', 'openchamber-dev']) {
        const sub = path.join(canonical, app);
        const subVerdict = isProtectedLivePath(sub, { roots });
        if (subVerdict.protected) {
          violations.push(`${xdgKey}=${raw} points ${app} at live root (${subVerdict.reason})`);
        }
      }
    }
  }

  for (const listKey of ['XDG_CONFIG_DIRS', 'XDG_DATA_DIRS']) {
    const raw = (env[listKey] ?? '').trim();
    if (!raw) continue;
    for (const entry of raw.split(path.delimiter).map((part) => part.trim()).filter(Boolean)) {
      const canonical = canonicalizePath(entry);
      const verdict = isProtectedLivePath(canonical, { roots });
      if (verdict.protected) {
        violations.push(`${listKey} entry ${entry} (resolved: ${canonical}) ${verdict.reason}`);
      }
    }
  }

  if (options.requireIsolatedRoots) {
    const rawHome = (env.HOME ?? '').trim();
    if (!rawHome || roots.homes.includes(canonicalizePath(rawHome))) {
      violations.push(`HOME=${rawHome || '(unset)'} points at the real user account home ${roots.accountHome}`);
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Refusing to run tests with live OpenCode/OpenChamber data paths in environment:\n  - ${violations.join('\n  - ')}\n`
      + 'Unset OPENCODE_DB and OPENCODE_DATA_DIR and point HOME/XDG roots at a dedicated temporary directory.',
    );
  }
  return roots;
};

export const provisionIsolatedTestEnv = (rootDir, env = process.env, options = {}) => {
  const roots = assertSafeTestEnvironment(env, options);
  const canonicalRoot = canonicalizePath(rootDir);
  const rootVerdict = isProtectedLivePath(canonicalRoot, { roots });
  if (rootVerdict.protected || roots.homes.includes(canonicalRoot)) {
    throw new Error(`Isolated test root ${rootDir} (${canonicalRoot}) must not be a live user or data root`);
  }

  const dirs = {
    home: path.join(canonicalRoot, 'home'),
    data: path.join(canonicalRoot, 'xdg-data'),
    config: path.join(canonicalRoot, 'xdg-config'),
    state: path.join(canonicalRoot, 'xdg-state'),
    cache: path.join(canonicalRoot, 'xdg-cache'),
    runtime: path.join(canonicalRoot, 'xdg-runtime'),
    configDirs: path.join(canonicalRoot, 'xdg-config-dirs'),
    dataDirs: path.join(canonicalRoot, 'xdg-data-dirs'),
    openchamberData: path.join(canonicalRoot, 'openchamber-data'),
    managedRegistry: path.join(canonicalRoot, 'managed-registry'),
    tmp: path.join(canonicalRoot, 'tmp'),
  };
  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const real = canonicalizePath(dir);
    if (!isPathWithin(real, canonicalRoot)) {
      throw new Error(`Isolated test directory ${dir} resolved outside ${canonicalRoot} (${real})`);
    }
  }

  const next = {
    ...env,
    HOME: dirs.home,
    XDG_DATA_HOME: dirs.data,
    XDG_CONFIG_HOME: dirs.config,
    XDG_STATE_HOME: dirs.state,
    XDG_CACHE_HOME: dirs.cache,
    XDG_RUNTIME_DIR: dirs.runtime,
    XDG_CONFIG_DIRS: dirs.configDirs,
    XDG_DATA_DIRS: dirs.dataDirs,
    OPENCHAMBER_DATA_DIR: dirs.openchamberData,
    OPENCHAMBER_MANAGED_PROCESS_REGISTRY: dirs.managedRegistry,
    OPENCODE_CONFIG_DIR: '',
    TMPDIR: dirs.tmp,
  };
  if (process.platform === 'win32') {
    next.USERPROFILE = dirs.home;
    next.TMP = dirs.tmp;
    next.TEMP = dirs.tmp;
  }
  delete next.OPENCODE_DB;
  delete next.OPENCODE_DATA_DIR;
  delete next.OPENCODE_CONFIG;
  delete next.OPENCODE_STATE_DIR;
  delete next.OPENCODE_CACHE_DIR;
  delete next.OPENCHAMBER_CHATS_DIR;

  if (options.explicitDb) {
    const dbDir = path.join(dirs.data, 'opencode');
    fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
    next.OPENCODE_DB = path.join(dbDir, 'opencode.db');
  }

  if (options.mutate === true) {
    for (const key of ['OPENCODE_DB', 'OPENCODE_DATA_DIR', 'OPENCODE_CONFIG', 'OPENCODE_STATE_DIR', 'OPENCODE_CACHE_DIR', 'OPENCHAMBER_CHATS_DIR']) {
      delete env[key];
    }
    for (const key of [
      'HOME',
      'XDG_DATA_HOME',
      'XDG_CONFIG_HOME',
      'XDG_STATE_HOME',
      'XDG_CACHE_HOME',
      'XDG_RUNTIME_DIR',
      'XDG_CONFIG_DIRS',
      'XDG_DATA_DIRS',
      'OPENCHAMBER_DATA_DIR',
      'OPENCHAMBER_MANAGED_PROCESS_REGISTRY',
      'OPENCODE_CONFIG_DIR',
      'TMPDIR',
      ...(process.platform === 'win32' ? ['USERPROFILE', 'TMP', 'TEMP'] : []),
      ...(options.explicitDb ? ['OPENCODE_DB'] : []),
    ]) {
      env[key] = next[key];
    }
  }

  return { dirs, env: next, canonicalRoot };
};
