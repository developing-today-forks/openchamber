import { StringDecoder } from 'node:string_decoder';
import * as net from 'node:net';
import { spawnOwnedProcess } from './owned-process';
import type { ManagedProcessRegistry } from './opencodeProcessRegistry';
import { canUseDarwinProcessLease } from '../../web/server/lib/opencode/darwin-process-lease.js';

export async function allocateManagedOpenCodePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();

    server.once('error', (error) => {
      reject(error);
    });

    server.once('listening', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => {
        if (port > 0) {
          resolve(port);
          return;
        }
        reject(new Error('Failed to allocate OpenCode port'));
      });
    });

    server.listen(0, '127.0.0.1');
  });
}

export async function spawnManagedOpenCodeProcess(
  binary: string,
  args: string[],
  options: { registry: ManagedProcessRegistry; cwd: string; env: NodeJS.ProcessEnv; port: number; timeoutMs: number; signal: AbortSignal; sourceBinary: string; appBundleHint: string; stdinLeaseGraceMs?: number },
) {
  options.signal.throwIfAborted();
  const darwinLease = process.platform === 'darwin' && await canUseDarwinProcessLease(options);
  const darwinDirect = process.platform === 'darwin' && !darwinLease;
  options.signal.throwIfAborted();
  const owned = spawnOwnedProcess(binary, args, { cwd: options.cwd, env: options.env, stdinLeaseGraceMs: options.stdinLeaseGraceMs, darwinLease, darwinDirect });
  const registration = options.registry.registerManagedProcess({
    child: owned.child, ownerPid: process.pid, port: options.port, binary, runtime: 'vscode', darwinLease, darwinDirect,
  });
  let closing: Promise<void> | null = null;
  const exited = () => owned.child.exitCode !== null || owned.child.signalCode !== null;
  const close = () => {
    if (!closing) closing = (async () => {
      const exitedBeforeClose = exited();
      await registration;
      try {
        await owned.terminate();
      } catch (error) {
        if (!exitedBeforeClose) throw error;
        console.warn('[opencode] OpenCode exited, but its cleanup did not finish; keeping its registry record:', error instanceof Error ? error.message : error);
        return;
      }
      if (!darwinLease && !darwinDirect) await options.registry.unregisterManagedProcess(owned.child.pid, owned.child);
    })();
    return closing;
  };
  let url: string | null = null;
  const ready = new Promise<void>((resolve, reject) => {
    let stdout = '';
    let output = '';
    let settled = false;
    // Decode per stream through StringDecoder: a multi-byte UTF-8 character
    // split across pipe chunks must survive intact in the line buffer and in
    // the captured output startupError quotes (per-chunk chunk.toString()
    // silently corrupts the split character to U+FFFD).
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let decodersFlushed = false;
    const captureText = (text: string) => { output = (output + text).slice(-32 * 1024); };
    const capture = (chunk: Buffer) => captureText(stderrDecoder.write(chunk));
    const flushDecoders = () => {
      if (decodersFlushed) return;
      decodersFlushed = true;
      captureText(stderrDecoder.end());
      const tail = stdoutDecoder.end();
      captureText(tail);
      stdout += tail;
    };
    const startupError = (message: string) => new Error(`${message} Binary used: ${options.sourceBinary}.${options.appBundleHint} Output: ${output.trim() || '(none)'}`);
    const finish = (error?: Error) => {
      if (settled) return;
      flushDecoders();
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      owned.child.stdout.off('data', onStdout);
      owned.child.stderr.off('data', capture);
      owned.child.stdout.resume();
      owned.child.stderr.resume();
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(new Error('OpenCode startup cancelled'));
    const onStdout = (chunk: Buffer) => {
      const text = stdoutDecoder.write(chunk);
      captureText(text);
      stdout += text;
      const lines = stdout.split('\n');
      stdout = (lines.pop() ?? '').slice(-32 * 1024);
      for (const line of lines) {
        const match = line.match(/(?:^|\s)server listening on\s+(https?:\/\/[^\s]+)/)
          ?? line.match(/^\s*\{"url":"(https?:\/\/[^"\s]+)"\}\s*$/);
        if (!match) continue;
        url = match[1];
        finish();
        return;
      }
    };
    const timer = setTimeout(() => { flushDecoders(); finish(startupError(`Timeout waiting for server to start after ${options.timeoutMs}ms.`)); }, options.timeoutMs);
    owned.child.stdout.on('data', onStdout);
    owned.child.stderr.on('data', capture);
    void owned.closed.then((exit) => { flushDecoders(); finish(exit.error ?? startupError(`OpenCode process exited before serving with code ${exit.code}, signal ${exit.signal}.`)); });
    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) onAbort();
  }).catch(async (error) => {
    await close();
    throw error;
  });
  const unexpectedExit = new Promise<{ code: number | null } | null>((resolve) => {
    owned.child.once('exit', (code) => resolve(closing ? null : { code }));
  });
  return { get url() { return url; }, get exited() { return exited(); }, ready, close, unexpectedExit };
}
