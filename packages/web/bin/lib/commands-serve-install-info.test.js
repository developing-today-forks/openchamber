import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installManifestCandidates, readInstallManifest } from './commands-serve.js';

// The build copies the CLI to build/bin/cli.js and does not emit
// build/package.json, so the manifest lookup that feeds handoffProtocol must
// look one level higher than dirname(entry)/.. (#3184).

let root;

const writeManifest = (relativePath, manifest) => {
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(manifest));
  return file;
};

const webManifest = { name: '@openchamber/web', version: '2.8.0' };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-install-info-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('install manifest resolution', () => {
  it('names both the packaged and the built entry layouts', () => {
    expect(installManifestCandidates(path.join(root, 'packages/web/build/bin/cli.js'))).toEqual([
      path.join(root, 'packages/web/build/package.json'),
      path.join(root, 'packages/web/package.json'),
    ]);
  });

  it('reads the version when package.json sits beside the build directory', () => {
    const entry = path.join(root, 'packages/web/build/bin/cli.js');
    writeManifest('packages/web/package.json', webManifest);

    expect(readInstallManifest(entry)).toEqual({ version: '2.8.0' });
  });

  it('prefers package.json beside the entry when it exists', () => {
    const entry = path.join(root, 'bin/cli.js');
    writeManifest('bin/../package.json', webManifest);

    expect(readInstallManifest(entry)).toEqual({ version: '2.8.0' });
  });

  it('returns null when no candidate is the web package', () => {
    const entry = path.join(root, 'build/bin/cli.js');
    writeManifest('build/package.json', { name: 'something-else', version: '1.0.0' });

    expect(readInstallManifest(entry)).toBeNull();
  });

  it('returns null when no manifest exists at all', () => {
    expect(readInstallManifest(path.join(root, 'build/bin/cli.js'))).toBeNull();
  });
});
