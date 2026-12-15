import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { sanitizeNonServerChildEnv, wrapNonServerChildLaunch } from '../protected-paths.js';

// The resolved launch target can be a native CLI or a runtime plus script.
// No request-supplied command, version, or installer method reaches this process.
// A stalled upgrade must not wedge the upgrade route: POST
// /api/opencode/upgrade clears its in-flight flag only when this promise
// settles, so an unbounded child would block every later attempt until a
// server restart (#866). The default gives a real package-manager upgrade
// generous room; on expiry execFile kills the child with SIGKILL and the
// callback below rejects with the usual generic message.
const DEFAULT_UPGRADE_TIMEOUT_MS = 10 * 60_000;

export const runOpenCodeCliUpgrade = (
  launch: { binary: string; args: readonly string[] },
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
) => new Promise<void>((resolve, reject) => {
  const rawEnv = options.env ?? process.env;
  const home = (rawEnv.HOME ?? '').trim() || os.homedir();
  const wrapped = wrapNonServerChildLaunch(launch.binary, [...launch.args, 'upgrade'], {
    env: rawEnv,
    extraAllowSubpaths: [path.join(home, '.opencode', 'bin')],
  });
  const child = execFile(wrapped.command, wrapped.args, {
    cwd: options.cwd,
    env: sanitizeNonServerChildEnv(rawEnv),
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    timeout: options.timeoutMs ?? DEFAULT_UPGRADE_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  }, (error) => {
    if (error) reject(new Error('OpenCode CLI upgrade failed. Run opencode upgrade in a terminal for details.'));
    else resolve();
  });
  child.stdin?.end();
});
