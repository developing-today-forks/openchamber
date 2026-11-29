import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ElectronSshManager } from './ssh-manager.mjs';

// Regression tests for #2681: the Electron settings writers must create
// their tmp sibling exclusively (flag 'wx') and fail closed when the
// would-be tmp path already exists — a pre-planted symlink must never be
// followed, and a pre-existing file must be left untouched.

const tempDirs = [];
const realDateNow = Date.now;
const realRandom = Math.random;

const FIXED_NOW = 1_700_000_000_000;
const FIXED_RANDOM = 0.5;

const tmpPathFor = (settingsFilePath) =>
  `${settingsFilePath}.tmp-${process.pid}-${FIXED_NOW}-${FIXED_RANDOM.toString(36).slice(2, 8)}`;

const freezeTmpSuffix = () => {
  Date.now = () => FIXED_NOW;
  Math.random = () => FIXED_RANDOM;
};

afterEach(async () => {
  Date.now = realDateNow;
  Math.random = realRandom;
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

const setup = async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'oc-settings-tmp-'));
  tempDirs.push(dir);
  const settingsFilePath = path.join(dir, 'settings.json');
  const original = JSON.stringify({ desktopSshInstances: [{ id: 'inst-1' }] });
  await fsp.writeFile(settingsFilePath, original);
  const manager = new ElectronSshManager({
    settingsFilePath,
    appVersion: '0.0.0-test',
    emit: () => undefined,
  });
  return { dir, settingsFilePath, original, manager };
};

describe('ElectronSshManager settings writer tmp exclusivity (#2681)', () => {
  test('a symlink planted at the tmp path fails the write closed', async () => {
    const { dir, settingsFilePath, original, manager } = await setup();
    const victim = path.join(dir, 'victim.json');
    await fsp.writeFile(victim, '{"auth":"original"}');
    freezeTmpSuffix();
    await fsp.symlink(victim, tmpPathFor(settingsFilePath));

    await expect(manager.persistLocalPort('inst-1', 4321)).rejects.toThrow();

    expect(await fsp.readFile(victim, 'utf8')).toBe('{"auth":"original"}');
    expect(await fsp.readFile(settingsFilePath, 'utf8')).toBe(original);
    // The planted link itself is not ours to delete.
    expect(fs.lstatSync(tmpPathFor(settingsFilePath)).isSymbolicLink()).toBe(true);
  });

  test('a regular file planted at the tmp path fails the write closed and is untouched', async () => {
    const { settingsFilePath, original, manager } = await setup();
    freezeTmpSuffix();
    await fsp.writeFile(tmpPathFor(settingsFilePath), 'pre-existing');

    await expect(manager.persistLocalPort('inst-1', 4321)).rejects.toThrow();

    expect(await fsp.readFile(tmpPathFor(settingsFilePath), 'utf8')).toBe('pre-existing');
    expect(await fsp.readFile(settingsFilePath, 'utf8')).toBe(original);
  });

  test('an unplanted write still persists and leaves no tmp behind', async () => {
    const { dir, settingsFilePath, manager } = await setup();

    await manager.persistLocalPort('inst-1', 4321);

    const saved = JSON.parse(await fsp.readFile(settingsFilePath, 'utf8'));
    expect(saved.desktopSshInstances[0].localForward.preferredLocalPort).toBe(4321);
    const leftovers = (await fsp.readdir(dir)).filter((name) => name.includes('.tmp-'));
    expect(leftovers).toEqual([]);
  });
});
