import fs from 'node:fs';
import path from 'node:path';
import { afterAll, inject } from 'vitest';

import { assertSafeTestEnvironment, provisionIsolatedTestEnv } from '../../../scripts/lib/test-env-guard.mjs';
import { outerSandboxTestAdapter } from '../server/lib/protected-paths.js';
import { removeTestDirectory as removeSuiteDirectory } from './remove-test-directory.js';

// Earliest worker check: never silently accept inherited live DB or data roots.
assertSafeTestEnvironment(process.env);
outerSandboxTestAdapter.install();

const runTemp = inject('webTestTemporaryDirectory');
const temp = fs.mkdtempSync(path.join(runTemp, `suite-${process.pid}-`));
const managedKeys = [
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
  'OPENCHAMBER_CHATS_DIR',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_DB',
  'OPENCODE_DATA_DIR',
  'OPENCODE_CONFIG',
  'OPENCODE_STATE_DIR',
  'OPENCODE_CACHE_DIR',
  ...(process.platform === 'win32' ? ['USERPROFILE', 'TMPDIR', 'TMP', 'TEMP'] : ['TMPDIR']),
];
const previousEnv = managedKeys.map((key) => process.env[key]);

// Every test file starts with its own isolated temp HOME, XDG roots, OpenChamber
// data directory, and managed-process registry, with OPENCODE_DB/OPENCODE_DATA_DIR
// cleared after live-path refusal above.
provisionIsolatedTestEnv(temp, process.env, { mutate: true });

afterAll(() => {
  managedKeys.forEach((key, index) => {
    const value = previousEnv[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
  removeSuiteDirectory(temp);
});
