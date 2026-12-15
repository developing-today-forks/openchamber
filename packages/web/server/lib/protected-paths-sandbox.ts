import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ProtectedSandboxError,
  buildProtectedPolicy,
  type ProtectedPolicy,
  type ProtectedPolicyOptions,
} from './protected-paths.js';

// macOS Seatbelt SBPL uses POSIX ERE (no PCRE `(?:...)` or `(?i)`), so encode case-insensitivity with per-letter classes.
const OPENCODE_DATA_DB_SBPL_SUFFIX = '([oO][pP][eE][nN][cC][oO][dD][eE][^/]*\\.[dD][bB][^/]*|[^/]+\\.([dD][bB]|[sS][qQ][lL][iI][tT][eE]|[sS][qQ][lL][iI][tT][eE]3)([.-][^/]*)?)';
const CLOUD_BACKUP_SBPL_LEAF = '[oO][pP][eE][nN][cC][oO][dD][eE]-[bB][aA][cC][kK][uU][pP]';
const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec';

type OuterSandboxAdapterState = { active: boolean; suspended: boolean };

declare global {
  var __openchamberOuterSandboxTestAdapter: OuterSandboxAdapterState | undefined;
}

const outerSandboxAdapterState = (): OuterSandboxAdapterState => {
  if (!globalThis.__openchamberOuterSandboxTestAdapter) {
    globalThis.__openchamberOuterSandboxTestAdapter = { active: false, suspended: false };
  }
  return globalThis.__openchamberOuterSandboxTestAdapter;
};

const assertSafeSbplPath = (value: string): string => {
  if (/[\r\n\0]/.test(value)) {
    throw new ProtectedSandboxError(`Refusing to embed path containing control characters in macOS Seatbelt profile: ${JSON.stringify(value)}`);
  }
  return value;
};

const escapeSbplString = (value: string): string => assertSafeSbplPath(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const escapeSbplRegex = (value: string): string => assertSafeSbplPath(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/"/g, '\\"');
const escapeSbplRegexCaseInsensitive = (value: string): string => [...assertSafeSbplPath(value)]
  .map((ch) => (/[A-Za-z]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&')))
  .join('');
const sbplCaseInsensitiveLeafRegex = (filePath: string, suffix = ''): string => {
  const dir = escapeSbplRegex(path.dirname(filePath));
  const base = escapeSbplRegexCaseInsensitive(path.basename(filePath));
  return `^${dir === '/' ? '' : dir}/${base}${suffix}$`;
};

export const buildMacOsSandboxProfile = (policy: ProtectedPolicy): string => {
  const lines = ['(version 1)', '(allow default)'];

  // Broad OpenChamber config-root denies precede validated carve-out allows (`chats/`, guest `dataDir`).
  for (const dir of policy.openChamberDenyDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(dir)}"))`);
  }
  for (const allowDir of policy.allowSubpaths) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(allowDir)}"))`);
  }

  // Every protective OpenCode/strict deny, exact file deny, DB suffix regex, active DB literal,
  // CloudStorage backup deny, ancestor lock, and allow-root entry lock is emitted AFTER all allows.
  for (const dir of policy.strictDenyDirs) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(dir)}"))`);
  }
  for (const file of policy.denyFiles) {
    lines.push(`(deny file-write* (literal "${escapeSbplString(file)}"))`);
    lines.push(`(deny file-write* (regex #"${sbplCaseInsensitiveLeafRegex(file)}"))`);
  }
  for (const dataDir of policy.openCodeDataDirs) {
    const escapedDir = escapeSbplRegex(dataDir);
    lines.push(`(deny file-write* (regex #"^${escapedDir}/${OPENCODE_DATA_DB_SBPL_SUFFIX}$"))`);
  }
  for (const file of policy.activeDbLiterals) {
    lines.push(`(deny file-write* (literal "${escapeSbplString(file)}"))`);
    lines.push(`(deny file-write* (regex #"${sbplCaseInsensitiveLeafRegex(file)}"))`);
    if (/\.db$/i.test(file)) {
      lines.push(`(deny file-write* (regex #"${sbplCaseInsensitiveLeafRegex(file, '[^/]*')}"))`);
    }
  }
  for (const cloudDir of policy.cloudStorageDirs) {
    const escapedCloud = escapeSbplRegex(cloudDir);
    lines.push(`(deny file-write* (regex #"^${escapedCloud}/[^/]+/${CLOUD_BACKUP_SBPL_LEAF}(/.*)?$"))`);
    lines.push(`(deny file-write-unlink (regex #"^${escapedCloud}/[^/]+/${CLOUD_BACKUP_SBPL_LEAF}$"))`);
    lines.push(`(deny file-write-create (regex #"^${escapedCloud}/[^/]+/${CLOUD_BACKUP_SBPL_LEAF}$"))`);
  }
  const lockedLiterals = new Set<string>([...policy.ancestorLockDirs, ...policy.allowSubpaths]);
  for (const locked of lockedLiterals) {
    const escaped = escapeSbplString(locked);
    lines.push(`(deny file-write-unlink (literal "${escaped}"))`);
    lines.push(`(deny file-write-create (literal "${escaped}"))`);
  }

  return `${lines.join('\n')}\n`;
};

export const listOpenExtraFds = ({
  platform = process.platform,
  keepFds = [],
}: { platform?: NodeJS.Platform; keepFds?: readonly number[] } = {}): number[] => {
  if (platform === 'win32') return [];
  const keep = new Set<number>([0, 1, 2, ...keepFds]);
  const fdDir = platform === 'darwin' ? '/dev/fd' : '/proc/self/fd';
  let entries: string[];
  try {
    entries = fs.readdirSync(fdDir);
  } catch {
    return [];
  }
  return entries
    .map((name) => Number(name))
    .filter((fd) => Number.isInteger(fd) && fd > 2 && !keep.has(fd))
    .sort((a, b) => a - b);
};

export type FdCloserSpec =
  | { kind: 'bash'; executable: string }
  | { kind: 'python3'; executable: string }
  | { kind: 'posix-sh'; executable: string };

export type ChildLaunchOrigin = 'user' | 'agent' | 'unknown';

export const shouldSandboxLaunchOrigin = (origin?: ChildLaunchOrigin): boolean => origin !== 'user';

export interface NonServerLaunchOptions extends ProtectedPolicyOptions {
  origin?: ChildLaunchOrigin;
  sandbox?: boolean;
  closeExtraFds?: boolean;
  keepFds?: readonly number[];
  sandboxExecPath?: string;
  fdCloser?: FdCloserSpec;
  fdDir?: string;
}

export interface WrappedChildLaunch {
  command: string;
  args: string[];
}

const isExecutableFile = (filePath: string): boolean => {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const resolveFdCloser = (platform: NodeJS.Platform): FdCloserSpec => {
  // On macOS, /bin/bash always ships (unlike /bin/sh which a user can point at dash via
  // /private/var/select/sh). On Linux, prefer bash, then python3 (closes FDs >= 10 without
  // relying on dash), and only fall back to POSIX /bin/sh when neither is installed.
  if (platform === 'darwin') {
    return { kind: 'bash', executable: '/bin/bash' };
  }
  for (const candidate of ['/bin/bash', '/usr/bin/bash']) {
    if (isExecutableFile(candidate)) return { kind: 'bash', executable: candidate };
  }
  for (const candidate of ['/usr/bin/python3', '/bin/python3']) {
    if (isExecutableFile(candidate)) return { kind: 'python3', executable: candidate };
  }
  return { kind: 'posix-sh', executable: '/bin/sh' };
};

export const formatSandboxApplyFailure = (
  exitCode: number | null | undefined,
  stderr: string | null | undefined,
): string | null => {
  const text = String(stderr ?? '');
  if (exitCode === 71 && /sandbox_apply:\s*Operation not permitted/i.test(text)) {
    return 'macOS Seatbelt sandbox_apply failed (exit 71: Operation not permitted) due to macOS nested-profile restriction: the parent server process is already running inside a macOS Seatbelt sandbox that disallows applying a different child profile. Start the OpenChamber server outside a conflicting outer Seatbelt sandbox so it can enforce its own child deny-write policy.';
  }
  return null;
};

/**
 * TEST-ONLY: called exclusively from test worker setup (`packages/web/test/isolated-data-dir.ts`).
 * Never imported or invoked by production code paths. Activates only when a real macOS kernel probe
 * confirms this test process already runs inside an outer Seatbelt profile that refuses nested
 * `sandbox_apply` (exit 71), skipping only `sandbox-exec` while keeping env stripping and FD closure.
 */
export const outerSandboxTestAdapter = {
  install(probe?: () => { status: number | null; stderr: string }): boolean {
    const state = outerSandboxAdapterState();
    if (process.platform !== 'darwin') {
      state.active = false;
      return false;
    }
    const result = probe
      ? probe()
      : spawnSync(SANDBOX_EXEC_PATH, ['-p', '(version 1)\n(allow default)\n', '/usr/bin/true'], { encoding: 'utf8' });
    state.active = formatSandboxApplyFailure(result.status, result.stderr) !== null;
    return state.active;
  },
  setSuspended(suspended: boolean): void {
    outerSandboxAdapterState().suspended = suspended;
  },
  isActive(): boolean {
    const state = outerSandboxAdapterState();
    return state.active && !state.suspended;
  },
};

export const wrapNonServerChildLaunch = (
  command: string,
  args: readonly string[],
  options: NonServerLaunchOptions = {},
): WrappedChildLaunch => {
  const platform = options.platform ?? process.platform;
  let nextCommand = command;
  let nextArgs = [...args];

  if (platform !== 'win32' && options.closeExtraFds !== false) {
    const keepSet = new Set<number>([0, 1, 2, ...(options.keepFds ?? [])]);
    const closer = options.fdCloser ?? resolveFdCloser(platform);
    const fdDir = options.fdDir ?? (platform === 'darwin' ? '/dev/fd' : '/proc/self/fd');
    if (closer.kind === 'python3') {
      const keepLiteral = [...keepSet].sort((a, b) => a - b).join(',');
      const pyScript = `import os,sys\nkeep={${keepLiteral}}\nd=${JSON.stringify(fdDir)}\nfor x in (os.listdir(d) if os.path.isdir(d) else []):\n  if x.isdigit() and int(x) not in keep:\n    try: os.close(int(x))\n    except OSError: pass\nos.execvp(sys.argv[1], sys.argv[1:])`;
      nextCommand = closer.executable;
      nextArgs = ['-I', '-c', pyScript, command, ...args];
    } else {
      // Close inherited FDs visible inside the child's own /dev/fd or /proc/self/fd without
      // emitting parent CLOEXEC descriptors. bash runs with `-p` so BASH_ENV and exported
      // BASH_FUNC_* functions cannot execute before FDs are closed. Never attach `2>/dev/null`
      // to redirection-only `exec`: in POSIX sh that permanently redirects stderr to /dev/null.
      const keepCheck = [...keepSet].map((fd) => `[ "$n" = "${fd}" ]`).join(' || ');
      const maxGuard = closer.kind === 'bash' ? '' : '[ "$n" -le 9 ] || continue; ';
      const script = `if [ -d ${fdDir} ]; then for p in ${fdDir}/*; do n=\${p##*/}; case "$n" in ''|*[!0-9]*) continue;; esac; ${maxGuard}if ${keepCheck}; then continue; fi; eval "exec \${n}>&-"; done; fi; exec "$0" "$@"`;
      nextCommand = closer.executable;
      nextArgs = closer.kind === 'bash'
        ? ['-p', '-c', script, command, ...args]
        : ['-c', script, command, ...args];
    }
  }

  const sandboxEnabled = options.sandbox !== undefined ? options.sandbox : shouldSandboxLaunchOrigin(options.origin);
  const adapterState = outerSandboxAdapterState();
  const adapterSkipsSandbox = adapterState.active
    && !adapterState.suspended
    && options.sandbox !== true
    && options.sandboxExecPath === undefined;
  if (platform === 'darwin' && sandboxEnabled && !adapterSkipsSandbox) {
    const sandboxBin = options.sandboxExecPath ?? SANDBOX_EXEC_PATH;
    try {
      fs.accessSync(sandboxBin, fs.constants.X_OK);
    } catch {
      throw new ProtectedSandboxError(`macOS deny-write sandbox enforcement requires executable ${sandboxBin}; refusing to spawn unsandboxed child`);
    }
    const policy = buildProtectedPolicy(options);
    const profile = buildMacOsSandboxProfile(policy);
    return {
      command: sandboxBin,
      args: nextCommand.startsWith('-')
        ? ['-p', profile, '--', nextCommand, ...nextArgs]
        : ['-p', profile, nextCommand, ...nextArgs],
    };
  }

  return { command: nextCommand, args: nextArgs };
};
