import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createWindowsAppDiscovery, isSafeWindowsAppName } from './windows-app-discovery.mjs';

const TEST_ENV = { ProgramFiles: '/nonexistent-openchamber-test-program-files', SystemRoot: '/nonexistent-openchamber-test-windows' };

const ON_PATH = new Map([
  ['code.exe', 'C:\\Tools\\VS Code\\Code.exe'],
  ['wt.exe', 'C:\\Tools\\wt.exe'],
  ['powershell.exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'],
]);

// A child-process runner that answers on a later turn of the event loop, the
// way execFile does, and records every program it was asked to run.
const createRunner = (calls, onPath = ON_PATH) => async (file, args) => {
  calls.push(file === 'where.exe' ? args[0] : file);
  await new Promise((resolve) => setImmediate(resolve));
  if (file === 'where.exe') {
    const resolved = onPath.get(args[0]);
    if (!resolved) throw Object.assign(new Error('not found'), { code: 1 });
    return { stdout: `${resolved}\r\n` };
  }
  return { stdout: '' };
};

const fakeIcon = (filePath) => ({ isEmpty: () => false, toDataURL: () => `data:icon,${filePath}` });

test('lists installed apps with icons from async lookups', async () => {
  const calls = [];
  const discovery = createWindowsAppDiscovery({
    run: createRunner(calls),
    getFileIcon: async (filePath) => fakeIcon(filePath),
    env: TEST_ENV,
  });

  const apps = await discovery.buildWindowsInstalledApps(['File Explorer', 'Terminal', 'Visual Studio Code', 'Cursor', 'Visual Studio Code']);

  assert.deepEqual(apps.map((app) => app.name), ['File Explorer', 'Terminal', 'Visual Studio Code']);
  assert.deepEqual(apps.map((app) => app.iconDataUrl), [
    'data:icon,explorer.exe',
    'data:icon,C:\\Tools\\wt.exe',
    'data:icon,C:\\Tools\\VS Code\\Code.exe',
  ]);
});

test('Open In finds and launches Antigravity and Antigravity IDE separately or together', async (t) => {
  const app = { appId: 'antigravity', appName: 'Antigravity', dir: 'antigravity' };
  const ide = { appId: 'antigravity-ide', appName: 'Antigravity IDE', dir: 'Antigravity IDE' };
  const onPath = new Map([['AntigravityIDE.exe', 'C:\\Tools\\AntigravityIDE.exe']]);
  for (const installed of [[app], [ide], [app, ide]]) {
    const local = await mkdtemp(path.join(os.tmpdir(), 'oc-apps-'));
    t.after(() => rm(local, { recursive: true, force: true }));
    const discovery = createWindowsAppDiscovery({
      run: createRunner([], onPath),
      getFileIcon: fakeIcon,
      env: { ...TEST_ENV, LOCALAPPDATA: local },
    });
    const executable = ({ dir, appName }) => path.join(local, 'Programs', dir, `${appName}.exe`);
    for (const product of installed) {
      const program = executable(product);
      await mkdir(path.dirname(program), { recursive: true });
      await writeFile(program, '');
    }
    const apps = await discovery.buildWindowsInstalledApps([app.appName, ide.appName]);
    assert.deepEqual(apps, installed.map((product) => ({
      name: product.appName, iconDataUrl: `data:icon,${executable(product)}`,
    })));
    for (const product of [app, ide]) {
      const { appName, appId } = product;
      const projectPath = 'C:\\my project';
      const specs = await discovery.buildWindowsOpenProjectSpecs({ appId, appName, projectPath });
      assert.deepEqual(specs, installed.includes(product) ? [{ program: executable(product), args: [projectPath] }] : []);
    }
  }
});

test('Open In finds Antigravity IDE on PATH with spaces in the executable name', async () => {
  const ideExecutable = 'C:\\Tools\\Antigravity IDE\\Antigravity IDE.exe';
  const onPath = new Map([...ON_PATH, ['Antigravity IDE.exe', ideExecutable]]);
  const calls = [];
  const discovery = createWindowsAppDiscovery({
    run: createRunner(calls, onPath),
    getFileIcon: fakeIcon,
    env: TEST_ENV,
  });
  const filePath = 'C:\\work\\a file.txt';
  const specs = await discovery.buildWindowsOpenFileSpecs({ appId: 'antigravity-ide', appName: 'Antigravity IDE', filePath });
  assert.deepEqual(specs, [{ program: ideExecutable, args: [filePath] }]);
  assert.deepEqual(calls, ['Antigravity IDE.exe']);
});

test('the PowerShell fallback opens a folder whose name PowerShell would expand', async () => {
  const discovery = createWindowsAppDiscovery({ run: createRunner([], ON_PATH), getFileIcon: fakeIcon, env: TEST_ENV });
  const specs = await discovery.buildWindowsOpenProjectSpecs({ appId: 'terminal', appName: 'Terminal', projectPath: "C:\\repos\\bob's Ann\u2019s $(app)" });
  const shell = specs.find((spec) => spec.args.includes('-Command'));
  assert.equal(shell.args.at(-1), "Set-Location -LiteralPath 'C:\\repos\\bob''s Ann\u2019\u2019s $(app)'");
});

test('scans that overlap ask PowerShell for Windows Terminal once', async () => {
  const calls = [];
  const discovery = createWindowsAppDiscovery({
    run: createRunner(calls),
    getFileIcon: async (filePath) => fakeIcon(filePath),
    env: TEST_ENV,
  });

  await Promise.all([
    discovery.buildWindowsInstalledApps(['Terminal']),
    discovery.buildWindowsInstalledApps(['Terminal']),
  ]);

  assert.equal(calls.filter((program) => program === ON_PATH.get('powershell.exe')).length, 1);
});

test('builds editor launch specs from the CLI, the executable and the app name', async () => {
  const discovery = createWindowsAppDiscovery({
    run: createRunner([]),
    getFileIcon: async (filePath) => fakeIcon(filePath),
    env: TEST_ENV,
  });

  const specs = await discovery.buildWindowsOpenFileSpecs({ filePath: 'C:\\work\\a.txt', appId: 'vscode', appName: 'Visual Studio Code' });

  assert.deepEqual(specs, [{ program: 'C:\\Tools\\VS Code\\Code.exe', args: ['C:\\work\\a.txt'] }]);
});

test('fetchWindowsAppIcons dedupes names before resolving icons', async () => {
  const calls = [];
  const discovery = createWindowsAppDiscovery({
    run: createRunner(calls),
    getFileIcon: async (filePath) => fakeIcon(filePath),
    env: TEST_ENV,
  });

  const icons = await discovery.fetchWindowsAppIcons(['Visual Studio Code', 'Visual Studio Code', 'Visual Studio Code']);

  assert.equal(icons.length, 1);
  assert.equal(icons[0].app, 'Visual Studio Code');
  assert.equal(calls.filter((program) => program === 'code.exe').length, 1);
});

test('installed-app lookups skip oversize entries and stop at the cap', async () => {
  const calls = [];
  const discovery = createWindowsAppDiscovery({
    run: createRunner(calls),
    getFileIcon: async (filePath) => fakeIcon(filePath),
    env: TEST_ENV,
  });

  const oversize = 'A'.repeat(1024 * 1024);
  const apps = await discovery.buildWindowsInstalledApps([
    oversize,
    ...Array.from({ length: 5000 }, (_, i) => `Missing App ${i}`),
  ]);

  assert.deepEqual(apps, []);
  // 100 capped names, each probed by name only (no known app id): the
  // oversize entry never reaches where.exe, and neither do names past
  // the cap.
  assert.equal(calls.length, 100);
  assert.ok(calls.every((program) => program.length <= 128 + '.exe'.length));
});

test('unsafe renderer app names are rejected as bare names', () => {
  assert.equal(isSafeWindowsAppName('calc'), true);
  assert.equal(isSafeWindowsAppName('Visual Studio Code'), true);
  assert.equal(isSafeWindowsAppName('../../evil/payload'), false);
  assert.equal(isSafeWindowsAppName('..\\..\\evil\\payload'), false);
  assert.equal(isSafeWindowsAppName('C:\\Windows\\System32\\calc'), false);
  assert.equal(isSafeWindowsAppName('C:/Windows/System32/calc'), false);
  assert.equal(isSafeWindowsAppName('foo:bar'), false);
  assert.equal(isSafeWindowsAppName('..'), false);
  assert.equal(isSafeWindowsAppName(''), false);
  assert.equal(isSafeWindowsAppName(undefined), false);
});

test('separator and absolute-path app names never reach where.exe or a launch spec', async () => {
  const calls = [];
  // This runner resolves ANY program where.exe is asked about, so a spec
  // can only be missing if the name was rejected before the lookup.
  const run = async (file, args) => {
    calls.push(file === 'where.exe' ? args[0] : file);
    await new Promise((resolve) => setImmediate(resolve));
    if (file === 'where.exe') return { stdout: `C:\\resolved\\${args[0]}\r\n` };
    return { stdout: '' };
  };
  const discovery = createWindowsAppDiscovery({
    run,
    getFileIcon: async (filePath) => fakeIcon(filePath),
    env: TEST_ENV,
  });

  for (const appName of ['../../evil/payload', '..\\..\\evil\\payload', 'C:\\Windows\\System32\\calc', 'C:/Windows/System32/calc', '..']) {
    const specs = await discovery.buildWindowsOpenProjectSpecs({ projectPath: 'C:\\work\\proj', appId: 'no-such-app', appName });
    assert.deepEqual(specs, []);
  }
  assert.deepEqual(calls, []);

  // A bare name for an installed app still resolves through the fallback.
  const specs = await discovery.buildWindowsOpenProjectSpecs({ projectPath: 'C:\\work\\proj', appId: 'no-such-app', appName: 'calc' });
  assert.deepEqual(specs, [{ program: 'C:\\resolved\\calc.exe', args: ['C:\\work\\proj'] }]);
});
