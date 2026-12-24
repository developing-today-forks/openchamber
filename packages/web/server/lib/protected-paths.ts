import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorCodeOf, isString } from './shared/object-guards.js';

const OPENCODE_DATA_SERVER_FILES = Object.freeze([
  'auth.json', 'account.json', 'antigravity-accounts.json', 'route-overrides.json', 'route-feedback.jsonl', 'plans.json', 'plan-notes.jsonl',
]);

const OPENCODE_DATA_SERVER_DIRS = Object.freeze([
  'backup', 'backups', 'blobs', 'storage', 'snapshot', 'shell', 'tool-output', 'artifacts', 'log', 'repos', 'files', '.opencode.db-litestream',
]);

const OPENCODE_DATA_DB_FILENAME = /^(?:opencode[^/]*\.db[^/]*|[^/]+\.(?:db|sqlite|sqlite3)(?:[.-][^/]*)?)$/i;

const STRIPPED_NON_SERVER_ENV_KEYS = Object.freeze([
  'OPENCODE_DB', 'OPENCODE_DATA_DIR', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_STATE_DIR', 'OPENCODE_CACHE_DIR', 'OPENCHAMBER_DATA_DIR', 'OPENCHAMBER_INJECTED_ENV', 'OPENCHAMBER_MANAGED_PROCESS_REGISTRY',
]);

const NEVER_CANONICAL_DENY_PREFIXES = ['/nix', '/usr', '/System', '/Library'];
const STOP_ANCESTOR_DIRS = new Set(['/', '/Users', '/home', '/tmp', '/private', '/private/tmp', '/var', '/private/var', '/nix', '/usr', '/System', '/Library']);

export class ProtectedPathError extends Error {
  readonly code = 'PROTECTED_PATH';
  readonly statusCode = 403;
  readonly targetPath: string;
  readonly reason: string;

  constructor(targetPath: string, reason: string) {
    super(`Refusing to modify protected OpenCode/OpenChamber path (${targetPath}): ${reason}`);
    this.name = 'ProtectedPathError';
    this.targetPath = targetPath;
    this.reason = reason;
  }
}

export class ProtectedSandboxError extends Error {
  readonly code = 'SANDBOX_UNAVAILABLE';

  constructor(message: string) {
    super(message);
    this.name = 'ProtectedSandboxError';
  }
}

export interface ProtectedPolicyOptions {
  env?: NodeJS.ProcessEnv;
  accountHome?: string;
  platform?: NodeJS.Platform;
  extraAllowSubpaths?: readonly string[];
  extraProtectedFiles?: readonly string[];
  extraProtectedDirs?: readonly string[];
  /** Walk protected config dirs to capture exact physical targets of symlinked config files (e.g. Nix links). */
  includeSymlinkWalk?: boolean;
}

export interface ProtectedPolicy {
  accountHome: string;
  openCodeDataDirs: string[];
  openChamberDenyDirs: string[];
  strictDenyDirs: string[];
  denyDirs: string[];
  denyFiles: string[];
  activeDbLiterals: string[];
  allowSubpaths: string[];
  ancestorLockDirs: string[];
  cloudStorageDirs: string[];
}

const stripTrailingSep = (value: string): string => {
  const resolved = path.resolve(value);
  const root = path.parse(resolved).root;
  return resolved.length > root.length ? resolved.replace(/[\\/]+$/, '') : resolved;
};

export const canonicalizePath = (targetPath: string): string => {
  if (!isString(targetPath) || targetPath.trim().length === 0) {
    throw new Error('Path must be a non-empty string');
  }
  if (targetPath.includes('\0')) {
    throw new Error('Path must not contain NUL bytes');
  }
  const absolute = stripTrailingSep(targetPath);
  const tail: string[] = [];
  let current = absolute;
  while (true) {
    try {
      const real = stripTrailingSep(fs.realpathSync(current));
      return tail.length === 0 ? real : stripTrailingSep(path.join(real, ...tail.reverse()));
    } catch (error) {
      const code = errorCodeOf(error);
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

export const isPathWithin = (candidatePath: string, rootPath: string): boolean => {
  const candidate = stripTrailingSep(candidatePath);
  const root = stripTrailingSep(rootPath);
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

export const resolveRealAccountHome = (): string => {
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

const isUnsafeCanonicalDeny = (canonicalTarget: string, accountHome: string): boolean => {
  const nixConfig = canonicalizePath(path.join(accountHome, '.config', 'nix'));
  if (isPathWithin(canonicalTarget, nixConfig)) return true;
  for (const prefix of NEVER_CANONICAL_DENY_PREFIXES) {
    if (canonicalTarget === prefix || canonicalTarget.startsWith(`${prefix}/`)) return true;
  }
  return false;
};

const collectSafeDirForms = (targetPath: string, accountHome: string): string[] => {
  const lexical = stripTrailingSep(targetPath);
  const canonical = canonicalizePath(lexical);
  const forms = [lexical];
  if (canonical !== lexical && !isUnsafeCanonicalDeny(canonical, accountHome)) {
    forms.push(canonical);
  }
  return forms;
};

// Exact protected files (DBs, sidecars, exact server-owned/config files) ALWAYS protect
// both their lexical path and their canonical physical target — even if a symlink points
// into ~/.config/nix or /nix — without broadening directory denial to ~/.config/nix or /nix.
const collectExactFileForms = (targetPath: string): string[] => {
  const lexical = stripTrailingSep(targetPath);
  const canonical = canonicalizePath(lexical);
  return canonical !== lexical ? [lexical, canonical] : [lexical];
};

const addSymlinkedConfigFileTargets = (dir: string, denyFiles: Set<string>, depth = 0) => {
  if (depth > 3) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'chats') continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      for (const form of collectExactFileForms(full)) denyFiles.add(form);
    } else if (entry.isDirectory()) {
      addSymlinkedConfigFileTargets(full, denyFiles, depth + 1);
    }
  }
};

const resolveActiveDbPath = (env: NodeJS.ProcessEnv, fallbackHome: string): string | null => {
  const raw = (env.OPENCODE_DB ?? '').trim();
  if (!raw || raw === ':memory:') return null;
  const home = (env.HOME ?? '').trim() || fallbackHome;
  const dataHome = (env.XDG_DATA_HOME ?? '').trim() || path.join(home, '.local', 'share');
  const dataDir = (env.OPENCODE_DATA_DIR ?? '').trim() || path.join(dataHome, 'opencode');
  return path.resolve(dataDir, raw);
};

const addDbAndSiblings = (set: Set<string>, dbPath: string) => {
  for (const form of collectExactFileForms(dbPath)) {
    set.add(form);
    set.add(`${form}-wal`);
    set.add(`${form}-shm`);
    set.add(`${form}-journal`);
    set.add(`${form}.owner.json`);
  }
};

const collectAncestors = (targetPath: string, anchors: Set<string>, out: Set<string>, accountHome: string) => {
  let current = path.dirname(stripTrailingSep(targetPath));
  while (true) {
    if (STOP_ANCESTOR_DIRS.has(current)) break;
    if (isUnsafeCanonicalDeny(current, accountHome)) break;
    out.add(current);
    if (anchors.has(current)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
};

export const buildProtectedPolicy = (options: ProtectedPolicyOptions = {}): ProtectedPolicy => {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const accountHome = stripTrailingSep(options.accountHome ?? resolveRealAccountHome());
  const trimmedHome = (env.HOME ?? '').trim();
  const activeHome = trimmedHome ? stripTrailingSep(trimmedHome) : accountHome;
  const homes = [...new Set([accountHome, canonicalizePath(accountHome), activeHome, canonicalizePath(activeHome)])];

  const openCodeDataDirs = new Set<string>();
  const openChamberDenyDirs = new Set<string>();
  const strictDenyDirs = new Set<string>();
  const denyFiles = new Set<string>();
  const activeDbLiterals = new Set<string>();
  const allowSubpaths = new Set<string>();
  const cloudStorageDirs = new Set<string>();
  const pendingAllowCandidates: Array<{ dir: string; allowedParentRoots?: string[] }> = [];

  const addOpenCodeDataDir = (dir: string) => {
    for (const form of collectSafeDirForms(dir, accountHome)) {
      openCodeDataDirs.add(form);
      for (const file of OPENCODE_DATA_SERVER_FILES) {
        for (const fileForm of collectExactFileForms(path.join(form, file))) denyFiles.add(fileForm);
      }
      for (const subdir of OPENCODE_DATA_SERVER_DIRS) {
        for (const dirForm of collectSafeDirForms(path.join(form, subdir), accountHome)) strictDenyDirs.add(dirForm);
      }
      // Also capture any symlinked DB/sidecar files directly under <data> so their exact
      // physical target stays protected even if linked into ~/.config/nix or /nix.
      try {
        for (const entry of fs.readdirSync(form, { withFileTypes: true })) {
          if (entry.isSymbolicLink() && OPENCODE_DATA_DB_FILENAME.test(entry.name)) {
            for (const fileForm of collectExactFileForms(path.join(form, entry.name))) activeDbLiterals.add(fileForm);
          }
        }
      } catch {
        // Directory absent or unreadable.
      }
    }
  };

  const shouldWalkSymlinks = options.includeSymlinkWalk !== false;
  const addStrictDenyDir = (dir: string, walkSymlinks = false) => {
    for (const form of collectSafeDirForms(dir, accountHome)) strictDenyDirs.add(form);
    if (shouldWalkSymlinks && walkSymlinks) addSymlinkedConfigFileTargets(dir, denyFiles);
  };
  const addOpenChamberDenyDir = (dir: string, walkSymlinks = false) => {
    for (const form of collectSafeDirForms(dir, accountHome)) openChamberDenyDirs.add(form);
    if (shouldWalkSymlinks && walkSymlinks) addSymlinkedConfigFileTargets(dir, denyFiles);
  };

  const queueAllowDir = (dir: string, allowedParentRoots?: string[]) => {
    // Only set the property when a value exists: with exactOptionalPropertyTypes,
    // an explicitly-present `undefined` is not assignable to the optional property.
    pendingAllowCandidates.push(allowedParentRoots === undefined ? { dir } : { dir, allowedParentRoots });
  };

  for (const home of homes) {
    addOpenCodeDataDir(path.join(home, '.local', 'share', 'opencode'));
    addStrictDenyDir(path.join(home, '.local', 'state', 'opencode'));
    addStrictDenyDir(path.join(home, '.local', 'state', 'opencode-db-guard'));
    addStrictDenyDir(path.join(home, '.local', 'state', 'opencode-litestream'));
    addStrictDenyDir(path.join(home, '.config', 'opencode'), true);
    const chamberDir = path.join(home, '.config', 'openchamber');
    const chamberDevDir = path.join(home, '.config', 'openchamber-dev');
    addOpenChamberDenyDir(chamberDir, true);
    addOpenChamberDenyDir(chamberDevDir, true);
    addOpenChamberDenyDir(path.join(home, '.local', 'share', 'openchamber'));
    addStrictDenyDir(path.join(home, '.local', 'state', 'openchamber'), true);
    addStrictDenyDir(path.join(home, '.openchamber'));
    queueAllowDir(path.join(chamberDir, 'chats'), collectSafeDirForms(chamberDir, accountHome));
    queueAllowDir(path.join(chamberDevDir, 'chats'), collectSafeDirForms(chamberDevDir, accountHome));

    if (platform === 'darwin') {
      for (const form of collectSafeDirForms(path.join(home, 'Library', 'CloudStorage'), accountHome)) {
        cloudStorageDirs.add(form);
      }
      for (const appName of [
        'OpenCode',
        'opencode',
        'OpenChamber',
        'OpenChamber Dev',
        'openchamber',
        'ai.opencode.desktop',
        'ai.opencode.desktop.dev',
      ]) {
        addStrictDenyDir(path.join(home, 'Library', 'Application Support', appName));
      }
    } else if (platform === 'linux') {
      addStrictDenyDir(path.join(home, '.config', 'OpenChamber'));
    }
  }

  const xdgData = (env.XDG_DATA_HOME ?? '').trim();
  if (xdgData) {
    addOpenCodeDataDir(path.join(xdgData, 'opencode'));
    addOpenChamberDenyDir(path.join(xdgData, 'openchamber'));
  }
  const explicitOcData = (env.OPENCODE_DATA_DIR ?? '').trim();
  if (explicitOcData) addOpenCodeDataDir(explicitOcData);

  const xdgState = (env.XDG_STATE_HOME ?? '').trim();
  if (xdgState) {
    addStrictDenyDir(path.join(xdgState, 'opencode'));
    addStrictDenyDir(path.join(xdgState, 'opencode-db-guard'));
    addStrictDenyDir(path.join(xdgState, 'opencode-litestream'));
    addStrictDenyDir(path.join(xdgState, 'openchamber'));
  }
  const explicitOcState = (env.OPENCODE_STATE_DIR ?? '').trim();
  if (explicitOcState) addStrictDenyDir(explicitOcState);

  const xdgConfig = (env.XDG_CONFIG_HOME ?? '').trim();
  if (xdgConfig) {
    addStrictDenyDir(path.join(xdgConfig, 'opencode'), true);
    const xdgChamber = path.join(xdgConfig, 'openchamber');
    addOpenChamberDenyDir(xdgChamber, true);
    queueAllowDir(path.join(xdgChamber, 'chats'), collectSafeDirForms(xdgChamber, accountHome));
  }
  const explicitOcConfigDir = (env.OPENCODE_CONFIG_DIR ?? '').trim();
  if (explicitOcConfigDir) addStrictDenyDir(explicitOcConfigDir, true);
  const explicitOcConfigFile = (env.OPENCODE_CONFIG ?? '').trim();
  if (explicitOcConfigFile) {
    for (const form of collectExactFileForms(explicitOcConfigFile)) denyFiles.add(form);
  }

  const chamberData = (env.OPENCHAMBER_DATA_DIR ?? '').trim();
  if (chamberData) {
    addOpenChamberDenyDir(chamberData);
    queueAllowDir(path.join(chamberData, 'chats'), collectSafeDirForms(chamberData, accountHome));
  }
  const chamberRegistry = (env.OPENCHAMBER_MANAGED_PROCESS_REGISTRY ?? '').trim();
  if (chamberRegistry) addStrictDenyDir(chamberRegistry);
  const chamberChats = (env.OPENCHAMBER_CHATS_DIR ?? '').trim();
  if (chamberChats) queueAllowDir(chamberChats);

  for (const dir of options.extraProtectedDirs ?? []) {
    if (dir.trim()) addStrictDenyDir(dir);
  }
  for (const file of options.extraProtectedFiles ?? []) {
    if (file.trim()) addDbAndSiblings(activeDbLiterals, file);
  }

  const activeDb = resolveActiveDbPath(env, accountHome);
  if (activeDb) {
    addDbAndSiblings(activeDbLiterals, activeDb);
    for (const form of collectExactFileForms(activeDb)) addStrictDenyDir(path.join(path.dirname(form), `.${path.basename(form)}-litestream`));
  }

  for (const allowDir of options.extraAllowSubpaths ?? []) {
    if (allowDir.trim()) queueAllowDir(allowDir);
  }

  // Ensure no OpenChamber parent root is duplicated into strictDenyDirs (emitted after allows),
  // which would override a validated `chats/` carve-out when OPENCHAMBER_DATA_DIR shares an XDG path.
  for (const ocDir of openChamberDenyDirs) {
    strictDenyDirs.delete(ocDir);
  }
  const denyDirs = new Set<string>([...openChamberDenyDirs, ...strictDenyDirs]);
  const overlapsStrictProtected = (candidate: string): boolean => {
    for (const dataDir of openCodeDataDirs) {
      if (isPathWithin(candidate, dataDir) || isPathWithin(dataDir, candidate)) return true;
    }
    for (const dir of strictDenyDirs) {
      if (isPathWithin(candidate, dir) || isPathWithin(dir, candidate)) return true;
    }
    for (const file of [...denyFiles, ...activeDbLiterals]) {
      if (isPathWithin(candidate, file) || isPathWithin(file, candidate)) return true;
    }
    return false;
  };

  // Validate every allow path AFTER all protected paths are collected: refuse symlinks and
  // any resolved allow path that equals, contains, or lies inside any protected OpenCode
  // or non-allowlisted OpenChamber path.
  for (const { dir, allowedParentRoots } of pendingAllowCandidates) {
    const lexical = stripTrailingSep(dir);
    const lstat = fs.lstatSync(lexical, { throwIfNoEntry: false });
    if (lstat?.isSymbolicLink()) continue;
    const canonical = canonicalizePath(lexical);
    if (overlapsStrictProtected(lexical) || overlapsStrictProtected(canonical)) continue;
    let conflictsWithOpenChamberRoot = false;
    for (const ocDir of openChamberDenyDirs) {
      // Never allow an openchamber root itself or an ancestor containing it.
      if (canonical === ocDir || lexical === ocDir || isPathWithin(ocDir, canonical) || isPathWithin(ocDir, lexical)) {
        conflictsWithOpenChamberRoot = true;
        break;
      }
      // If the allow path sits inside an OpenChamber config root, refuse sensitive subdirs
      // (`managed-opencode`, `run`) and refuse cross-root escapes.
      if (isPathWithin(canonical, ocDir)) {
        const rel = path.relative(ocDir, canonical).split(path.sep)[0] ?? '';
        if (rel === 'managed-opencode' || rel === 'run') {
          conflictsWithOpenChamberRoot = true;
          break;
        }
        if (allowedParentRoots && !allowedParentRoots.some((root) => isPathWithin(canonical, root))) {
          conflictsWithOpenChamberRoot = true;
          break;
        }
      }
    }
    if (conflictsWithOpenChamberRoot) continue;
    for (const form of collectSafeDirForms(lexical, accountHome)) {
      if (!overlapsStrictProtected(form)) allowSubpaths.add(form);
    }
  }

  const anchors = new Set<string>(homes);
  const ancestorLockDirs = new Set<string>();
  for (const dataDir of openCodeDataDirs) {
    ancestorLockDirs.add(dataDir);
    collectAncestors(dataDir, anchors, ancestorLockDirs, accountHome);
  }
  for (const dir of denyDirs) {
    collectAncestors(dir, anchors, ancestorLockDirs, accountHome);
  }
  for (const file of [...denyFiles, ...activeDbLiterals]) {
    collectAncestors(file, anchors, ancestorLockDirs, accountHome);
  }

  return {
    accountHome,
    openCodeDataDirs: [...openCodeDataDirs],
    openChamberDenyDirs: [...openChamberDenyDirs],
    strictDenyDirs: [...strictDenyDirs],
    denyDirs: [...denyDirs],
    denyFiles: [...denyFiles],
    activeDbLiterals: [...activeDbLiterals],
    allowSubpaths: [...allowSubpaths],
    ancestorLockDirs: [...ancestorLockDirs],
    cloudStorageDirs: [...cloudStorageDirs],
  };
};

export interface MutationCheckResult {
  blocked: boolean;
  reason?: string;
  matched?: string;
}

export interface MutationCheckOptions extends ProtectedPolicyOptions {
  /** `mkdir` creates a directory and allows targeting an existing ancestor (e.g. `~` when creating `~/repo`); `write` (default) refuses ancestors. */
  mode?: 'write' | 'mkdir';
}

export const checkProtectedMutationTarget = (
  targetPath: string,
  options: MutationCheckOptions = {},
): MutationCheckResult => {
  const mode = options.mode ?? 'write';
  const checkAncestors = mode !== 'mkdir';
  const policy = buildProtectedPolicy(options);
  const lexical = stripTrailingSep(targetPath);
  const canonical = canonicalizePath(lexical);
  const candidateForms = [lexical, canonical];

  let symlinkTarget: string | null = null;
  let existingStat: fs.Stats | null = null;
  try {
    const lstat = fs.lstatSync(lexical);
    if (lstat.isSymbolicLink()) {
      symlinkTarget = path.resolve(path.dirname(lexical), fs.readlinkSync(lexical));
      candidateForms.push(stripTrailingSep(symlinkTarget), canonicalizePath(symlinkTarget));
    } else {
      existingStat = lstat;
    }
  } catch {
    // Missing target is normal for create/write.
  }

  const caseInsensitive = (options.platform ?? process.platform) === 'darwin' || (options.platform ?? process.platform) === 'win32';
  const samePath = (a: string, b: string) => (caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b);
  const sameLeafPrefix = (candidate: string, base: string) => (caseInsensitive ? candidate.toLowerCase().startsWith(base.toLowerCase()) : candidate.startsWith(base));

  // 1. Active DB, any no-slash suffix on an active `.db` path (e.g. `.db.tmp`, `.db.owner.uuid.json.tmp`),
  //    and siblings are always blocked regardless of any allowlist.
  for (const form of candidateForms) {
    for (const dbFile of policy.activeDbLiterals) {
      if (samePath(form, dbFile)) {
        return { blocked: true, reason: 'matches active OpenCode database or sidecar', matched: dbFile };
      }
      if (/\.db$/i.test(dbFile) && samePath(path.dirname(form), path.dirname(dbFile)) && sameLeafPrefix(path.basename(form), path.basename(dbFile))) {
        return { blocked: true, reason: 'matches active OpenCode database suffix family', matched: dbFile };
      }
      if (checkAncestors && isPathWithin(dbFile, form) && form !== dbFile) {
        return { blocked: true, reason: 'is an ancestor directory containing active OpenCode database', matched: dbFile };
      }
    }
  }

  // 2. OpenCode data-root DB/sidecars and exact server-owned files.
  for (const form of candidateForms) {
    for (const dataDir of policy.openCodeDataDirs) {
      if (samePath(form, dataDir)) {
        return { blocked: true, reason: 'is a protected OpenCode data root', matched: dataDir };
      }
      if (checkAncestors && isPathWithin(dataDir, form) && form !== dataDir) {
        return { blocked: true, reason: 'is an ancestor directory containing protected OpenCode data', matched: dataDir };
      }
      if (samePath(path.dirname(form), dataDir) && OPENCODE_DATA_DB_FILENAME.test(path.basename(form))) {
        return { blocked: true, reason: 'matches protected OpenCode database or sidecar', matched: form };
      }
    }
    for (const file of policy.denyFiles) {
      if (samePath(form, file)) {
        return { blocked: true, reason: 'matches protected server-owned file', matched: file };
      }
      if (checkAncestors && isPathWithin(file, form) && form !== file) {
        return { blocked: true, reason: 'is an ancestor directory containing a protected file', matched: file };
      }
    }
  }

  // 3. CloudStorage off-machine backup target (<home>/Library/CloudStorage/<provider>/opencode-backup/).
  for (const form of candidateForms) {
    for (const cloudDir of policy.cloudStorageDirs) {
      if (checkAncestors && samePath(form, cloudDir)) {
        return { blocked: true, reason: 'is an ancestor directory containing protected CloudStorage backup root', matched: cloudDir };
      }
      const rel = path.relative(cloudDir, form);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const parts = rel.split(/[\\/]/);
        if (parts.length >= 2 && (parts[1] ?? '').toLowerCase() === 'opencode-backup') {
          return { blocked: true, reason: 'is inside protected CloudStorage opencode-backup directory', matched: path.join(cloudDir, parts[0] ?? '', parts[1] ?? '') };
        }
      }
    }
  }

  // 4. Ancestor directory containing any denied dir.
  if (checkAncestors) {
    for (const form of candidateForms) {
      for (const dir of policy.denyDirs) {
        if (isPathWithin(dir, form) && form !== dir) {
          return { blocked: true, reason: 'is an ancestor directory containing a protected directory', matched: dir };
        }
      }
    }
  }

  // 4. Denied dirs, respecting explicit chats/ allowlist only when all forms stay strictly inside allowlist.
  const strictlyAllowlisted = candidateForms.every((form) => (
    policy.allowSubpaths.some((allowed) => isPathWithin(form, allowed))
  ));
  if (!strictlyAllowlisted) {
    for (const form of candidateForms) {
      for (const dir of policy.denyDirs) {
        if (isPathWithin(form, dir)) {
          return { blocked: true, reason: 'is inside a protected OpenCode/OpenChamber directory', matched: dir };
        }
      }
    }
  }

  // 5. Hardlink alias check (fail-closed): refuse any multiply-linked regular file target
  //    (nlink > 1) rather than relying on bounded inode scans that could miss deep aliases.
  if (existingStat?.isFile() && existingStat.nlink > 1) {
    return {
      blocked: true,
      reason: `is a multiply-linked regular file (nlink=${existingStat.nlink}) and may alias a protected file`,
      matched: canonical,
    };
  }

  return { blocked: false };
};

export const assertNotProtectedMutationTarget = (
  targetPath: string,
  options: ProtectedPolicyOptions = {},
): void => {
  const verdict = checkProtectedMutationTarget(targetPath, options);
  if (verdict.blocked) {
    throw new ProtectedPathError(targetPath, verdict.reason ?? 'protected path');
  }
};

export const sanitizeNonServerChildEnv = (
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  _options: ProtectedPolicyOptions = {},
): NodeJS.ProcessEnv => {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    next[key] = value;
  }
  for (const key of STRIPPED_NON_SERVER_ENV_KEYS) {
    delete next[key];
  }
  // Prevent non-interactive bash/sh wrappers from executing user startup code or exported
  // shell functions before inherited FDs are closed. Standard XDG_*, HOME, and GIT_*
  // variables stay intact so guest services and repository tools keep working.
  delete next.BASH_ENV;
  delete next.ENV;
  for (const key of Object.keys(next)) {
    if (key.startsWith('BASH_FUNC_')) delete next[key];
  }
  return next;
};

export {
  buildMacOsSandboxProfile,
  formatSandboxApplyFailure,
  listOpenExtraFds,
  outerSandboxTestAdapter,
  resolveFdCloser,
  shouldSandboxLaunchOrigin,
  wrapNonServerChildLaunch,
  type ChildLaunchOrigin,
  type FdCloserSpec,
  type NonServerLaunchOptions,
  type WrappedChildLaunch,
} from './protected-paths-sandbox.js';
