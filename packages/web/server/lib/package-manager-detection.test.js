import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every probe goes through this instead of spawning a package manager.
const spawnSync = vi.fn(() => ({ status: 0, stdout: '/usr/local/bin', stderr: '' }));

// Windows probes run a quoted absolute shim path through the shell; other
// shell strings are install commands.
function splitProbe(command, args) {
  if (Array.isArray(args)) return [command, args];
  const match = /^"([^"]+)"((?: \S+)*)$/.exec(command);
  if (!match) return [command, null];
  return [path.win32.basename(match[1]).replace(/\.[^.]+$/, ''), match[2].trim().split(' ').filter(Boolean)];
}

// The injected spawnSync sees Windows probes only for managers a PATH directory holds.
const windowsShimDir = process.platform === 'win32' ? fs.mkdtempSync(path.join(os.tmpdir(), 'oc-pm-shims-')) : null;
if (windowsShimDir) {
  for (const manager of ['npm', 'pnpm', 'yarn']) fs.writeFileSync(path.join(windowsShimDir, `${manager}.cmd`), '');
}
beforeEach(() => {
  if (windowsShimDir) vi.stubEnv('PATH', windowsShimDir);
});
afterAll(() => {
  if (windowsShimDir) fs.rmSync(windowsShimDir, { recursive: true, force: true });
});

// Upstream's detection cases, with the probe injected as the fork's own
// detection tests do (package-manager.test.js).
describe('detectPackageManagerDetails', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    spawnSync.mockReset();
    vi.unstubAllEnvs();
  });

  it.skipIf(process.platform === 'win32')('finds global-bin ownership when the CLI is nested under build', async () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-global-bin-owner-')));
    const root = path.join(directory, 'package');
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(path.join(root, 'build/bin'), { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: '@openchamber/web',
      main: './build/server/index.js',
      bin: { openchamber: './build/bin/cli.js' },
    }));
    fs.writeFileSync(path.join(root, 'build/bin/cli.js'), '');
    fs.symlinkSync(path.join(root, 'build/bin/cli.js'), path.join(bin, 'openchamber'));
    try {
      vi.stubEnv('OPENCHAMBER_RUNTIME', '');
      vi.stubEnv('OPENCHAMBER_PACKAGE_MANAGER', '');
      spawnSync.mockImplementation((command, args) => {
        if (command !== 'npm') return { status: 1, stdout: '', stderr: '' };
        if (args[0] === '--version') return { status: 0, stdout: '10.0.0', stderr: '' };
        if (args[0] === 'prefix') return { status: 0, stdout: directory, stderr: '' };
        return { status: 1, stdout: '', stderr: '' };
      });
      vi.resetModules();
      const { detectPackageManagerDetails } = await import('./package-manager.js');
      const packagePaths = await import('./web-package-paths.js');
      const resolvePaths = packagePaths.getWebPackagePaths;
      vi.spyOn(packagePaths, 'getWebPackagePaths').mockImplementation((url) =>
        url ? resolvePaths(url) : { ...packagePaths.webPackagePaths, root });
      expect(detectPackageManagerDetails({ spawnSync })).toMatchObject({
        packageManager: 'npm',
        packagePath: root,
        reason: 'global-root-owner',
      });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['Windows pnpm store', String.raw`D:\pnpm-store\v11\links\@openchamber\web\2.5.1\hash\node_modules\@openchamber\web`, 'pnpm'],
    ['POSIX pnpm store', '/home/user/.local/share/pnpm-store/v11/links/@openchamber/web/2.5.1/hash/node_modules/@openchamber/web', 'pnpm'],
    ['case-insensitive Windows pnpm store', String.raw`D:\PNPM-STORE\v11\links\@openchamber\web\2.5.1\hash\node_modules\@openchamber\web`, 'pnpm'],
    ['pnpm virtual store', '/opt/global/node_modules/.pnpm/@openchamber+web@2.5.1/node_modules/@openchamber/web', 'pnpm'],
    ['Windows npm install', String.raw`C:\Users\100%PATH%\npm\node_modules\@openchamber\web`, 'npm'],
    ['unrelated store name', '/opt/pnpm-store-backup/node_modules/@openchamber/web', 'npm'],
  ])('uses the install path for %s when global roots cannot establish ownership', async (_name, packagePath, packageManager) => {
    vi.stubEnv('OPENCHAMBER_RUNTIME', '');
    vi.stubEnv('OPENCHAMBER_PACKAGE_MANAGER', '');
    vi.stubEnv('npm_config_user_agent', '');
    vi.stubEnv('npm_execpath', '');
    spawnSync.mockImplementation((rawCommand, rawArgs) => {
      const [command, args] = splitProbe(rawCommand, rawArgs);
      if (!args || (command !== 'npm' && command !== 'pnpm')) {
        return { status: 1, stdout: '', stderr: '' };
      }
      if (args[0] === '--version') {
        return { status: 0, stdout: '10.0.0', stderr: '' };
      }
      if (args[0] === 'list') {
        return { status: 0, stdout: '@openchamber/web 2.5.1', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: '' };
    });
    vi.resetModules();
    const { detectPackageManagerDetails, getUpdateCommand } = await import('./package-manager.js');
    const packagePaths = await import('./web-package-paths.js');
    vi.spyOn(packagePaths, 'getWebPackagePaths').mockReturnValue({
      ...packagePaths.webPackagePaths,
      root: packagePath,
    });

    expect(detectPackageManagerDetails({ spawnSync })).toMatchObject({
      packageManager,
      packagePath,
      reason: 'hinted-visible-install',
      globalNodeModulesRoot: null,
    });
    expect(getUpdateCommand(packageManager, { spawnSync })).toBe(packageManager === 'pnpm'
      ? 'pnpm add -g @openchamber/web@latest'
      : 'npm install -g @openchamber/web@latest');
  });

  it('keeps reporting a copy no package manager installed after the first detection', async () => {
    vi.stubEnv('OPENCHAMBER_RUNTIME', '');
    vi.stubEnv('OPENCHAMBER_PACKAGE_MANAGER', '');
    // No package manager answers, as on a server where an unpacked tarball runs.
    spawnSync.mockImplementation(() => ({ status: 1, stdout: '', stderr: '' }));
    vi.resetModules();
    const { detectPackageManagerDetails, isUnmanagedInstall } = await import('./package-manager.js');

    expect(detectPackageManagerDetails({ spawnSync }).reason).toBe('unmanaged-install');
    expect(detectPackageManagerDetails({ spawnSync }).reason).toBe('unmanaged-install');
    expect(isUnmanagedInstall()).toBe(true);
  });

  it('answers a repeated detection without running a package manager', async () => {
    vi.stubEnv('OPENCHAMBER_RUNTIME', '');
    vi.stubEnv('OPENCHAMBER_PACKAGE_MANAGER', 'npm');
    spawnSync.mockImplementation(() => ({ status: 0, stdout: '/usr/local/lib/node_modules', stderr: '' }));
    vi.resetModules();
    const { detectPackageManager, detectPackageManagerDetails } = await import('./package-manager.js');
    expect(detectPackageManagerDetails({ spawnSync }).packageManager).toBe('npm');
    expect(spawnSync).toHaveBeenCalled();
    spawnSync.mockClear();

    // Every update check asks again, and a synchronous spawn stops the server until it exits.
    expect(detectPackageManager()).toBe('npm');
    expect(spawnSync).not.toHaveBeenCalled();
    expect(detectPackageManagerDetails()).toMatchObject({ packageManager: 'npm' });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('answers a repeated details detection without running a package manager', async () => {
    vi.stubEnv('OPENCHAMBER_RUNTIME', '');
    vi.stubEnv('OPENCHAMBER_PACKAGE_MANAGER', 'npm');
    spawnSync.mockImplementation(() => ({ status: 0, stdout: '/usr/local/lib/node_modules', stderr: '' }));
    vi.resetModules();
    const { detectPackageManagerDetails, detectPackageManager, isUnmanagedInstall } = await import('./package-manager.js');

    const first = detectPackageManagerDetails({ spawnSync });
    expect(first.packageManager).toBe('npm');
    expect(spawnSync).toHaveBeenCalled();
    spawnSync.mockClear();

    // Installing an update asks for details after the update check has already detected
    // the package manager. The check itself asks only for the name.
    first.packageManager = 'pnpm';
    const repeated = detectPackageManagerDetails();
    expect(repeated).not.toBe(first);
    expect(repeated.packageManager).toBe('npm');
    expect(spawnSync).not.toHaveBeenCalled();
    expect(detectPackageManager()).toBe('npm');
    expect(isUnmanagedInstall()).toBe(false);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32').each([
    ['points elsewhere', { status: 0, stdout: '/usr/local', stderr: '' }],
    ['fails', { status: 1, stdout: '', stderr: '' }],
  ])('detects an SSH prefix install and names its prefix in the command when npm prefix -g %s', async (_name, prefixProbe) => {
    const customPrefix = '/home/user/.openchamber/npm-global';
    const packagePath = `${customPrefix}/lib/node_modules/@openchamber/web`;
    const executedCommands = [];

    vi.stubEnv('OPENCHAMBER_RUNTIME', '');
    vi.stubEnv('OPENCHAMBER_PACKAGE_MANAGER', '');
    vi.stubEnv('npm_config_user_agent', '');
    vi.stubEnv('npm_execpath', '');
    spawnSync.mockImplementation((rawCommand, rawArgs) => {
      const [command, args] = splitProbe(rawCommand, rawArgs);
      if (!args) {
        executedCommands.push(rawCommand);
        return { status: 0, stdout: '', stderr: '' };
      }
      if (command === 'bun') {
        if (args[0] === '--version') return { status: 0, stdout: '1.2.0', stderr: '' };
        if (args[0] === 'pm' && args[1] === 'bin') return { status: 0, stdout: '/home/user/.bun/bin', stderr: '' };
        if (args[0] === 'pm' && args[1] === 'ls') return { status: 0, stdout: '└── @openchamber/web@2.9.0', stderr: '' };
        return { status: 1, stdout: '', stderr: '' };
      }
      if (command !== 'npm') {
        return { status: 1, stdout: '', stderr: '' };
      }
      if (args[0] === '--version') return { status: 0, stdout: '10.9.0', stderr: '' };
      if (args[0] === 'prefix') return prefixProbe;
      if (args[0] === 'root') return { status: 0, stdout: '/usr/local/lib/node_modules', stderr: '' };
      if (args[0] === 'list') {
        const prefixIndex = args.indexOf('--prefix');
        if (prefixIndex !== -1 && args[prefixIndex + 1] === customPrefix) {
          return { status: 0, stdout: '└── @openchamber/web@2.10.2', stderr: '' };
        }
        // A second copy sits at npm's default prefix.
        return { status: 0, stdout: '└── @openchamber/web@2.9.0', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: '' };
    });

    vi.resetModules();
    const {
      detectPackageManagerDetails,
      executeUpdate: runUpdate,
      getUpdateCommand: buildCommand,
      isUnmanagedInstall,
    } = await import('./package-manager.js');
    const packagePaths = await import('./web-package-paths.js');
    vi.spyOn(packagePaths, 'getWebPackagePaths').mockReturnValue({
      ...packagePaths.webPackagePaths,
      root: packagePath,
    });

    expect(detectPackageManagerDetails({ spawnSync })).toMatchObject({
      packageManager: 'npm',
      reason: 'install-path-owner',
      packagePath,
      globalNodeModulesRoot: `${customPrefix}/lib/node_modules`,
    });
    expect(isUnmanagedInstall()).toBe(false);
    expect(buildCommand('npm', { targetVersion: '2.10.2', spawnSync })).toBe(
      `npm install -g --prefix ${customPrefix} @openchamber/web@2.10.2`,
    );
    // This build installs releases by hand, so nothing is run even for an owned prefix.
    expect(runUpdate('npm', { targetVersion: '2.10.2', silent: true })).toMatchObject({ success: false, manualUpdate: true });
    expect(executedCommands).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('quotes a custom npm prefix containing spaces and omits --prefix when symlinked to npm prefix -g', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-prefix-alias-'));
    const realPrefix = path.join(baseDir, 'real-prefix');
    const aliasPrefix = path.join(baseDir, 'alias-prefix');
    fs.mkdirSync(path.join(realPrefix, 'lib/node_modules/@openchamber/web'), { recursive: true });
    fs.symlinkSync(realPrefix, aliasPrefix);

    try {
      vi.stubEnv('OPENCHAMBER_RUNTIME', '');
      vi.stubEnv('OPENCHAMBER_PACKAGE_MANAGER', '');
      let reportedPrefix = '/usr/local';
      spawnSync.mockImplementation((rawCommand, rawArgs) => {
        const [command, args] = splitProbe(rawCommand, rawArgs);
        if (command !== 'npm' || !args) return { status: 1, stdout: '', stderr: '' };
        if (args[0] === '--version') return { status: 0, stdout: '10.9.0', stderr: '' };
        if (args[0] === 'prefix') return { status: 0, stdout: reportedPrefix, stderr: '' };
        return { status: 1, stdout: '', stderr: '' };
      });

      vi.resetModules();
      const { getUpdateCommand: buildCommand } = await import('./package-manager.js');
      const packagePaths = await import('./web-package-paths.js');
      const spy = vi.spyOn(packagePaths, 'getWebPackagePaths').mockReturnValue({
        ...packagePaths.webPackagePaths,
        root: '/home/Alice Smith/.openchamber/npm-global/lib/node_modules/@openchamber/web',
      });

      expect(buildCommand('npm', { targetVersion: '2.10.2', spawnSync })).toBe(
        "npm install -g --prefix '/home/Alice Smith/.openchamber/npm-global' @openchamber/web@2.10.2",
      );

      reportedPrefix = aliasPrefix;
      spy.mockReturnValue({
        ...packagePaths.webPackagePaths,
        root: path.join(realPrefix, 'lib/node_modules/@openchamber/web'),
      });
      expect(buildCommand('npm', { targetVersion: '2.10.2', spawnSync })).toBe(
        'npm install -g @openchamber/web@2.10.2',
      );
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
