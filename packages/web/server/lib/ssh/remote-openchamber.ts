export type RunRemote = (script: string, options?: { executionTimeoutMs?: number }) => Promise<string>;

export type InstallMethod = 'auto' | 'npm' | 'bun';

export const REMOTE_USER_PREFIX = '$HOME/.openchamber/npm-global';
// A remote install (bun add / npm install -g) legitimately runs for minutes,
// past the default execution deadline of a remote command.
export const REMOTE_INSTALL_TIMEOUT_MS = 600 * 1000;
const REMOTE_BUN_CANDIDATE = '"${BUN_INSTALL:-$HOME/.bun}/bin/bun"';
const REMOTE_NVM_BIN = '${NVM_DIR:-$HOME/.nvm}/versions/node/v$(ls -1 "${NVM_DIR:-$HOME/.nvm}/versions/node" 2>/dev/null | sed "s/^v//" | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)/bin';
export const REMOTE_OPENCODE_CANDIDATES = [
  '"${OPENCODE_BINARY:-}"',
  '"$HOME/.opencode/bin/opencode"',
  '"${BUN_INSTALL:-$HOME/.bun}/bin/opencode"',
  '"${XDG_CACHE_HOME:-$HOME/.cache}/.bun/bin/opencode"',
  '"$HOME/.local/bin/opencode"',
  '"$HOME/.openchamber/npm-global/bin/opencode"',
  `"${REMOTE_NVM_BIN}/opencode"`,
];
export const REMOTE_PATH_PREFIX = `$HOME/.opencode/bin:\${BUN_INSTALL:-$HOME/.bun}/bin:\${XDG_CACHE_HOME:-$HOME/.cache}/.bun/bin:$HOME/.local/bin:$HOME/.openchamber/npm-global/bin:${REMOTE_NVM_BIN}`;
const REMOTE_BIN_CANDIDATES = [
  '"$HOME/.openchamber/npm-global/bin/openchamber"',
  '"${BUN_INSTALL:-$HOME/.bun}/bin/openchamber"',
  '"${XDG_CACHE_HOME:-$HOME/.cache}/.bun/bin/openchamber"',
];

export const shellQuote = (value: string | number) => `'${String(value).replace(/'/g, `'\\''`)}'`;

export const parseVersionToken = (raw: string) => {
  for (const token of String(raw).split(/\s+/)) {
    const candidate = token.trim().replace(/^v/, '').replace(/[,)]+$/g, '');
    if (/^\d+(\.\d+)+(-[0-9A-Za-z.]+)?$/.test(candidate)) return candidate;
  }
  return null;
};

// Every remote command runs through a login shell (`sh -lc`), whose
// banner/profile output can precede the script's own output, so no parser may
// treat the whole stdout as the script's answer. A genuine resolved path is
// absolute; a banner line usually is not. (Remote paths may contain spaces, so
// whitespace alone proves nothing.)
const isRemotePathLine = (value: string) => value.startsWith('/');

export const resolveRemoteTool = async (run: RunRemote, commandName: string, extraCandidates: string[] = []) => {
  const candidateList = [...extraCandidates, `"$(command -v ${commandName} 2>/dev/null)"`].join(' ');
  const marker = '__OPENCHAMBER_TOOL__=';
  const script = [
    `for candidate in ${candidateList}; do`,
    '  [ -f "$candidate" ] && [ -x "$candidate" ] || continue;',
    `  printf '${marker}%s' "$candidate";`,
    '  exit 0;',
    'done',
  ].join(' ');
  try {
    // The script prints its one answer last, with no trailing newline, and
    // banner lines are newline-terminated, so banner-only output leaves an
    // empty final segment. The marker admits an OPENCODE_BINARY override with a
    // custom basename without admitting a banner line that starts with '/';
    // untagged output (stubbed callers) must end in `/<commandName>`.
    const lines = (await run(script)).split(/\r?\n/);
    const last = (lines[lines.length - 1] || '').trim();
    if (last.startsWith(marker)) {
      const tagged = last.slice(marker.length);
      return isRemotePathLine(tagged) ? tagged : null;
    }
    return isRemotePathLine(last) && last.endsWith(`/${commandName}`) ? last : null;
  } catch {
    return null;
  }
};

export interface RemoteOpenChamber {
  binPath: string;
  version: string | null;
}

export const listRemoteOpenChambers = async (run: RunRemote): Promise<RemoteOpenChamber[]> => {
  const script = [
    `for candidate in ${REMOTE_BIN_CANDIDATES.join(' ')} "$(command -v openchamber 2>/dev/null)"; do`,
    '  [ -n "$candidate" ] || continue;',
    '  [ -x "$candidate" ] || continue;',
    `  printf '%s\t%s\n' "$candidate" "$("$candidate" --version 2>/dev/null | head -n 1)";`,
    'done',
  ].join(' ');
  let output = '';
  try {
    output = await run(script);
  } catch {
    return [];
  }
  const candidates: RemoteOpenChamber[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    // One `path<TAB>version` line per candidate; login-shell banner output has
    // no tab or no absolute first field.
    const tabIndex = line.indexOf('\t');
    if (tabIndex < 0) continue;
    const trimmed = line.slice(0, tabIndex).trim();
    if (!isRemotePathLine(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    candidates.push({ binPath: trimmed, version: parseVersionToken(line.slice(tabIndex + 1)) });
  }
  return candidates;
};

export type ResolveTool = (commandName: string, extraCandidates: string[]) => Promise<string | null>;

const PACKAGE_SPEC = /^[A-Za-z0-9@/._:+=~-]+$/;

export const installRemoteOpenChamber = async (run: RunRemote, packageSpec: string, preferred: InstallMethod = 'auto', resolveTool: ResolveTool = (name, extra) => resolveRemoteTool(run, name, extra)) => {
  if (!PACKAGE_SPEC.test(packageSpec)) throw new Error('The package to install has characters a shell would read');
  const bunPath = await resolveTool('bun', [REMOTE_BUN_CANDIDATE, '"${XDG_CACHE_HOME:-$HOME/.cache}/.bun/bin/bun"']);
  const npmPath = await resolveTool('npm', [`"${REMOTE_NVM_BIN}/npm"`]);
  const spec = packageSpec;
  const bunCommand = bunPath ? `${shellQuote(bunPath)} add -g ${spec}` : null;
  const npmCommand = npmPath
    ? `mkdir -p "${REMOTE_USER_PREFIX}" && PATH="$(dirname ${shellQuote(npmPath)}):$PATH" ${shellQuote(npmPath)} install -g --prefix "${REMOTE_USER_PREFIX}" ${spec}`
    : null;
  const commands = (preferred === 'npm' ? [npmCommand, bunCommand] : [bunCommand, npmCommand]).filter((command): command is string => command !== null);
  if (commands.length === 0) throw new Error('Remote host has neither bun nor npm available');
  let lastError: Error | null = null;
  for (const command of commands) {
    try {
      await run(command, { executionTimeoutMs: REMOTE_INSTALL_TIMEOUT_MS });
      return;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError ?? new Error('Failed to install OpenChamber on remote host');
};

export const remoteHasBundledOpenCode = async (run: RunRemote, binPath: string | null) => {
  if (!binPath) return false;
  const probeScript = [
    `PATH="${REMOTE_PATH_PREFIX}:$PATH"`,
    `node -e 'const fs=require("node:fs"),path=require("node:path");`,
    `if(process.versions.bun)process.exit(1);`,
    `const[maj,min]=(process.versions.node||"").split(".").map(Number);`,
    `if(!(maj>=24||(maj===22&&min>=16)))process.exit(1);`,
    `if(process.platform==="linux"&&!process.report?.getReport?.()?.header?.glibcVersionRuntime)process.exit(1);`,
    `const real=fs.realpathSync(process.argv[1]);`,
    `const dir=path.resolve(path.dirname(real),"..","opencode-server");`,
    `if(!fs.existsSync(path.join(dir,"serve.mjs"))||!fs.existsSync(path.join(dir,"assets","manifest.json")))process.exit(1);`,
    `process.stdout.write("bundled\\n");'`,
    shellQuote(binPath),
    '2>/dev/null || true',
  ].join(' ');
  try {
    return (await run(probeScript)).trim() === 'bundled';
  } catch {
    return false;
  }
};

// `serve --quiet` reports its bound port as a line containing only the port
// (plus a trailing `pass:<generated>` when it generated a UI password). Login
// shell banner output can precede that line and contain arbitrary numbers, so
// the port is read from an anchored whole-line match in its canonical spelling
// (no leading zeros) and range-checked.
const parseServedPortLine = (output: string) => {
  for (const line of String(output ?? '').split('\n')) {
    const match = line.trim().match(/^([1-9]\d{0,4})(?:\s+pass:\S+)?$/);
    if (!match) continue;
    const value = Number.parseInt(match[1] ?? '', 10);
    if (value >= 1 && value <= 65535) return value;
  }
  return null;
};

export const startRemoteOpenChamber = async (run: RunRemote, { binPath, port, bindHost, password, accountApiUrl = null }: { binPath: string; port: number; bindHost: '127.0.0.1' | '0.0.0.0'; password: string | null; accountApiUrl?: string | null }, {
  resolveTool = (name, extra) => resolveRemoteTool(run, name, extra),
  hasBundledOpenCode: probeBundled = (path) => remoteHasBundledOpenCode(run, path),
}: { resolveTool?: ResolveTool; hasBundledOpenCode?: (binPath: string) => Promise<boolean> } = {}) => {
  const hasBundledOpenCode = await probeBundled(binPath);
  const opencodePath = hasBundledOpenCode ? null : await resolveTool('opencode', REMOTE_OPENCODE_CANDIDATES);
  if (!hasBundledOpenCode && !opencodePath) {
    throw new Error('The opencode CLI is not installed on the remote machine. Install it there, then connect again');
  }
  if (bindHost === '0.0.0.0' && !password) throw new Error('Exposing the remote server to its network requires a UI password');
  let envPrefix = `PATH="${REMOTE_PATH_PREFIX}:$PATH" OPENCHAMBER_RUNTIME=ssh-remote`;
  if (opencodePath) envPrefix += ` OPENCODE_BINARY=${shellQuote(opencodePath)}`;
  if (password) envPrefix += ` OPENCHAMBER_UI_PASSWORD=${shellQuote(password)}`;
  if (accountApiUrl) envPrefix += ` OPENCHAMBER_ACCOUNT_API_URL=${shellQuote(accountApiUrl)}`;
  const output = await run(`${envPrefix} ${shellQuote(binPath)} serve --quiet --hostname ${bindHost} --port ${port}`);
  return parseServedPortLine(output) || port;
};
