#!/usr/bin/env node
// Command line: no arguments. Build the N-API helper that returns the path
// bound to an open file descriptor on Linux, macOS, and Windows.
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const usage = 'usage: node scripts/build-opened-file-path.mjs';
const argv = process.argv.slice(2);
if (argv.length) {
  console.error(`${usage}\nunexpected arguments: ${argv.join(' ')}`);
  process.exit(2);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const electronDir = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(electronDir, '../..');
const nativeDir = path.join(electronDir, 'native', 'opened-file-path');
const require = createRequire(import.meta.url);
const rebuildRequire = createRequire(require.resolve('@electron/rebuild'));
const nodeGyp = rebuildRequire.resolve('node-gyp/bin/node-gyp.js');
const electronVersion = require.resolve('electron/package.json');
const version = JSON.parse(await fsp.readFile(electronVersion, 'utf8')).version;
const arch = process.env.OPENCHAMBER_TARGET_ARCH || process.arch;
const args = [
  nodeGyp,
  'rebuild',
  `--directory=${nativeDir}`,
  `--target=${version}`,
  `--arch=${arch}`,
  '--dist-url=https://electronjs.org/headers',
];
const result = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status || 1);
