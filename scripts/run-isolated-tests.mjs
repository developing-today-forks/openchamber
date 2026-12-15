#!/usr/bin/env node
// Runs every test file under the given roots, each in its own process.
//
// Two properties of this repository make that the working arrangement rather
// than a preference:
//
// - The shared UI and extension suites keep module-level singletons (runtime
//   endpoint, relay tunnel, stores, registries). Executed in one process they
//   leak state into each other and fail by load order, which is why the relay
//   guidance already says to run those files one at a time.
// - The same directories mix `bun:test` and `node:test` files, so no single
//   runner command covers them. The framework is read from the file's imports
//   instead of being listed here, so adding a test never requires editing a
//   list that then rots.
//
// Usage: node scripts/run-isolated-tests.mjs <root> [...roots] [--shard k/n]

import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveBunExecutable } from './lib/bun-executable.mjs';
import { assertSafeTestEnvironment, provisionIsolatedTestEnv } from './lib/test-env-guard.mjs';

// Earliest test-runner check: abort before collecting or spawning if live
// OpenCode/OpenChamber DB or data roots were inherited.
assertSafeTestEnvironment(process.env);
const GUARD_PRELOAD = fileURLToPath(new URL('./lib/test-env-guard-preload.mjs', import.meta.url));

// `.integration.` suites are collected too: each one carries an external
// precondition (for the theme porter suite, a sibling OpenCode checkout)
// and must report an explicit skip when that precondition is absent, so
// collecting it never turns a missing sibling into a failure here.
const TEST_FILE = /\.(test|spec|integration)\.(js|cjs|mjs|jsx|ts|tsx)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-bundle', 'build', 'out', '.git', 'ios', 'android']);
const MAX_PARALLEL = 4;
const bunExecutable = resolveBunExecutable();

const collect = (root, found = []) => {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collect(full, found);
      continue;
    }
    if (TEST_FILE.test(entry.name)) found.push(full);
  }
  return found;
};

// A suite that loads the `vscode` module runs inside the VS Code extension
// host (`--extensionTestsPath`, packages/vscode/README.md); no runner here can
// load it, so it is reported as skipped with that reason.
const EXTENSION_HOST_SUITE = /(?:from\s+|require\(\s*)['"]vscode['"]/;

/** `null` when the file names no known runner, so it is reported instead of skipped silently. */
const resolveCommand = (file) => {
  const source = readFileSync(file, 'utf8');
  const isTypeScript = /\.tsx?$/.test(file);
  // TypeScript goes to Bun even when the file imports `node:test`, which Bun
  // implements. Node's ESM loader cannot resolve the extensionless local
  // specifiers these files use (`./sseProxy`), so it never ran them at all.
  // `@openchamber/web` exports its emitted build by default; tests run on its
  // sources, which CI's test job never builds.
  if (isTypeScript || /(?:from\s+|require\(\s*)['"]bun:test['"]/.test(source)) {
    return { label: 'bun', command: bunExecutable, args: ['test', '--preload', GUARD_PRELOAD, '--conditions=openchamber-source', file] };
  }
  // --test-force-exit: a browser suite that fails while Vite is still
  // transforming leaves the dev server's native work alive after close, so
  // the file sat finished but unexited until FILE_TIMEOUT_MS and its failure
  // read as a timeout. The results are already reported when it exits.
  if (/(?:from\s+|require\(\s*)['"]node:test['"]/.test(source)) {
    return { label: 'node', command: 'node', args: ['--import', GUARD_PRELOAD, '--test', '--test-force-exit', file] };
  }
  if (EXTENSION_HOST_SUITE.test(source)) return { skip: 'runs in the VS Code extension host' };
  return null;
};

// Only the tail of a file's output is kept for its failure report. A test that
// logs in a loop otherwise grows the buffer past V8's string limit and takes
// the whole run down with a RangeError that names no file.
const OUTPUT_TAIL_BYTES = 1024 * 1024;

// A hung file is killed so it cannot block the run. The whole CI test step
// takes about two minutes, so this leaves room for slower machines.
const FILE_TIMEOUT_MS = 5 * 60 * 1000;

const run = ({ command, args }) => new Promise((resolve) => {
  const fileTempRoot = mkdtempSync(path.join(os.tmpdir(), 'oc-isolated-test-'));
  const cleanupTemp = () => {
    if (process.env.DB_PREVENTION_KEEP_PROOF_FIXTURES === '1') return;
    try { rmSync(fileTempRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
  };
  const { env: isolatedChildEnv } = provisionIsolatedTestEnv(fileTempRoot, process.env);
  const child = spawn(command, args, {
    // A shell that exports NODE_ENV=production makes React load a build without
    // `act`, so the DOM suites fail for a reason that is not in the code.
    env: { ...isolatedChildEnv, NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // A process the test started can hold the pipes open after the kill, so
    // `close` may never come. Stop reading and settle on `exit`. The file may
    // also have exited on its own long ago with only that process left; then
    // `exit` is over and the settle happens right away.
    const settle = () => {
      child.stdout.destroy();
      child.stderr.destroy();
      cleanupTemp();
      resolve({ code: 1, output: report(), dropped, timedOut });
    };
    if (child.exitCode !== null || child.signalCode !== null) {
      settle();
      return;
    }
    child.once('exit', settle);
    child.kill('SIGKILL');
  }, FILE_TIMEOUT_MS);
  let output = '';
  let dropped = 0;
  const append = (chunk) => {
    output += chunk;
    if (output.length > 2 * OUTPUT_TAIL_BYTES) {
      dropped += output.length - OUTPUT_TAIL_BYTES;
      output = output.slice(-OUTPUT_TAIL_BYTES);
    }
  };
  const report = () => (dropped > 0 ? `[${dropped} earlier characters of output dropped]\n${output}` : output);
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  child.on('error', (error) => {
    clearTimeout(timer);
    cleanupTemp();
    resolve({ code: 1, output: `${report()}${error.message}`, dropped, timedOut });
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    cleanupTemp();
    resolve({ code: code ?? 1, output: report(), dropped, timedOut });
  });
});

const args = process.argv.slice(2);
// `--shard k/n` runs only slice k of n of the collected files, so a large
// suite can be split across parallel CI jobs without changing what any file
// runs in: every file still gets its own process, only fewer of them run
// here. Slices are dealt round-robin over the sorted list so files that sit
// next to each other (and tend to cost alike) land in different slices.
let shard = null;
const roots = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--shard') {
    const spec = /^([1-9]\d*)\/([1-9]\d*)$/.exec(args[i + 1] ?? '');
    if (!spec || Number(spec[1]) > Number(spec[2])) {
      console.error(`run-isolated-tests: --shard expects k/n with 1 <= k <= n, got ${args[i + 1] ?? '(missing)'}`);
      process.exit(1);
    }
    shard = { index: Number(spec[1]) - 1, count: Number(spec[2]) };
    i += 1;
    continue;
  }
  roots.push(args[i]);
}
if (roots.length === 0) {
  console.error('run-isolated-tests: expected at least one root directory');
  process.exit(1);
}

const collected = [];
for (const root of roots) {
  const resolved = path.resolve(root);
  if (!statSync(resolved).isDirectory()) {
    console.error(`run-isolated-tests: not a directory: ${root}`);
    process.exit(1);
  }
  collected.push(...collect(resolved));
}
collected.sort();
const files = shard
  ? collected.filter((_, position) => position % shard.count === shard.index)
  : collected;
if (shard) {
  console.log(`run-isolated-tests: shard ${shard.index + 1}/${shard.count} runs ${files.length} of ${collected.length} test files`);
}

const failures = [];
const unknown = [];
const skipped = [];
let passed = 0;
let next = 0;

const worker = async () => {
  while (next < files.length) {
    const file = files[next++];
    const relative = path.relative(process.cwd(), file);
    const resolved = resolveCommand(file);
    if (!resolved) {
      unknown.push(relative);
      continue;
    }
    if (resolved.skip) {
      skipped.push({ relative, reason: resolved.skip });
      continue;
    }
    const { code, output, dropped, timedOut } = await run(resolved);
    if (dropped > 0) console.error(`NOISY (${resolved.label}) ${relative}: ${dropped} characters of output dropped`);
    if (timedOut) {
      failures.push({ relative, label: resolved.label, output: `${output}\n[killed after ${FILE_TIMEOUT_MS / 1000}s]` });
      console.error(`TIMEOUT (${resolved.label}) ${relative}`);
    } else if (code === 0) {
      passed += 1;
    } else {
      failures.push({ relative, label: resolved.label, output });
      console.error(`FAIL (${resolved.label}) ${relative}`);
    }
  }
};

await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, files.length) }, worker));

for (const failure of failures) {
  console.error(`\n===== ${failure.relative} (${failure.label}) =====\n${failure.output}`);
}

for (const { relative, reason } of skipped) {
  console.error(`SKIP ${relative}: ${reason}`);
}

for (const file of unknown) {
  console.error(`UNKNOWN RUNNER ${file}: imports neither bun:test nor node:test`);
}

console.log(`\n${passed}/${files.length} test files passed${failures.length ? `, ${failures.length} failed` : ''}${skipped.length ? `, ${skipped.length} skipped` : ''}${unknown.length ? `, ${unknown.length} with no known runner` : ''}`);

process.exit(failures.length > 0 || unknown.length > 0 ? 1 : 0);
