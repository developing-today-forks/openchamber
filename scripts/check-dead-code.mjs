#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withKnipSnapshot } from './check-changed.mjs';
import { resolveBunExecutable } from './lib/bun-executable.mjs';

// The runtime check and its deliberate-unused-method fixture share every option.
const KNIP_ISSUE_TYPES = ['files', 'exports', 'nsExports', 'types', 'nsTypes', 'enumMembers', 'duplicates', 'classMembers'];
export const KNIP_ARGS = ['x', 'knip@5.80.0', '--include', KNIP_ISSUE_TYPES.join(',')];

const run = (binary, args, cwd) => {
  const result = spawnSync(binary, args, { cwd, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error(`${binary} terminated by ${result.signal}`);
  return result.status;
};

const main = () => {
  const root = path.resolve(import.meta.dirname, '..');
  // Every CI/local analysis must first prove that class checks still execute.
  process.exitCode = run(process.execPath, [path.join(root, 'fixtures/knip-class-members/check.mjs')], root);
  if (process.exitCode !== 0) return;
  withKnipSnapshot(root, (cwd) => {
    process.exitCode = run(resolveBunExecutable(), KNIP_ARGS, cwd);
  }, { force: true });
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
