import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const SSH_STOP_COMMAND_TIMEOUT_MS = 5_000;
const SSH_CONTROL_MASTER_EXIT_TIMEOUT_MS = 5_000;
const SSH_CONTROL_MASTER_EXIT_MIN_MS = 500;
export const SSH_SHUTDOWN_REMOTE_BUDGET_MS = 10_000;

export const sshShutdownLimits = (deadlineAt) => {
  const remaining = (cap, floor) => (deadlineAt === undefined ? undefined : Math.min(cap, Math.max(floor, deadlineAt - Date.now())));
  return {
    remoteStop: () => remaining(SSH_STOP_COMMAND_TIMEOUT_MS, 0),
    masterExit: () => remaining(SSH_CONTROL_MASTER_EXIT_TIMEOUT_MS, SSH_CONTROL_MASTER_EXIT_MIN_MS),
  };
};

export const sshSessionChildren = (session, auth) => new Set([
  session.mainForward,
  session.master,
  ...session.extraForwards.map((entry) => entry.child),
  ...(auth?.children || []),
].filter(Boolean));

export const tearDownSshLocally = (manager) => {
  for (const id of [...manager.connecting.keys()]) manager.connecting.cancel(id);
  for (const session of [...manager.sessions.values(), ...manager.disconnecting]) {
    for (const child of sshSessionChildren(session, manager.sshAuth.get(session.parsed))) {
      try {
        child.kill('SIGKILL');
      } catch {
      }
    }
    void manager.stopControlMasterBestEffort(session.parsed, session.controlPath);
    for (const filePath of session.askpassCleanupPaths) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
      }
    }
  }
};

const asBuffer = (chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));

// The remote host controls both how much a command prints and whether it exits,
// so stdout is capped in bytes and the run is timed: an unbounded, timeless read
// lets a verbose or wedged remote grow or hang the desktop app.
export const runBoundedSshOutput = ({
  spawnChild,
  getErrorDetail,
  sanitizeStderr,
  maxCaptureChars,
  maxStdoutBytes = Number.POSITIVE_INFINITY,
  timeoutMs,
  onTimeout,
}) => new Promise((resolve, reject) => {
  const child = spawnChild();
  let stdout = '';
  let stderr = '';
  // Decode incrementally: a multi-byte character split across pipe chunks must
  // round-trip exactly, because callers parse this output as data (#1577).
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let stdoutBytes = 0;
  let settled = false;
  let timer = null;

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    child.stdout?.removeListener?.('data', onStdout);
    child.stderr?.removeListener?.('data', onStderr);
    child.removeListener?.('error', onError);
    child.removeListener?.('close', onClose);
  };

  const killChild = () => {
    try {
      child.kill('SIGKILL');
    } catch {
      // The process already exited.
    }
    child.stdout?.once?.('error', () => {});
    child.stderr?.once?.('error', () => {});
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
  };

  const onStdout = (chunk) => {
    if (settled) return;
    const buffer = asBuffer(chunk);
    stdoutBytes += buffer.length;
    if (stdoutBytes > maxStdoutBytes) {
      settled = true;
      cleanup();
      killChild();
      reject(new Error(`SSH command output exceeded the ${maxStdoutBytes} byte limit (output-too-large)`));
      return;
    }
    stdout += stdoutDecoder.write(buffer);
  };

  const onStderr = (chunk) => {
    stderr = `${stderr}${stderrDecoder.write(asBuffer(chunk))}`.slice(-maxCaptureChars);
  };

  const onError = () => {
    if (settled) return;
    settled = true;
    cleanup();
    reject(new Error(getErrorDetail(child)));
  };

  const onClose = (code) => {
    if (settled) return;
    settled = true;
    cleanup();
    stdout += stdoutDecoder.end();
    stderr = `${stderr}${stderrDecoder.end()}`.slice(-maxCaptureChars);
    resolve({
      code: Number.isInteger(code) ? code : -1,
      stdout,
      stderr: sanitizeStderr(stderr),
    });
  };

  child.stdout?.on('data', onStdout);
  child.stderr?.on('data', onStderr);
  child.on('error', onError);
  child.on('close', onClose);

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      onTimeout?.(child);
      killChild();
      resolve({
        code: -1,
        stdout,
        stderr: sanitizeStderr(stderr || `SSH command timed out after ${timeoutMs}ms`),
      });
    }, timeoutMs);
    timer?.unref?.();
  }
});
