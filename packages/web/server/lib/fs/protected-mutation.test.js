import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { containedMkdirPath, containedRenamePaths, containedWritePath, isProtectedFsMutationTarget } from './workspace-target.js';
import { createImageGenerationAction } from '../openchamber-control/generate-image.js';
import { writeScreenshot } from '../openchamber-control/screenshots.js';

const SENTINEL = 'PROTECTED-MUTATION-SENTINEL';

const savedEnvKeys = ['HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'OPENCHAMBER_DATA_DIR', 'OPENCODE_DB'];
let savedEnv = {};

const setupMirror = () => {
  savedEnv = Object.fromEntries(savedEnvKeys.map((key) => [key, process.env[key]]));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-fs-guard-'));
  const home = path.join(root, 'home');
  const ocData = path.join(home, '.local', 'share', 'opencode');
  const ocConfig = path.join(home, '.config', 'opencode');
  const chamberData = path.join(home, '.config', 'openchamber');
  const chamberChats = path.join(chamberData, 'chats', '2026-12-15', 'session-1');
  const workspace = path.join(root, 'workspace');

  for (const dir of [ocData, ocConfig, chamberData, chamberChats, workspace]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const dbPath = path.join(ocData, 'opencode.db');
  const configPath = path.join(ocConfig, 'opencode.json');
  const settingsPath = path.join(chamberData, 'settings.json');
  for (const file of [dbPath, configPath, settingsPath]) {
    fs.writeFileSync(file, SENTINEL, 'utf8');
  }

  process.env.HOME = home;
  process.env.XDG_DATA_HOME = path.join(home, '.local', 'share');
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  process.env.XDG_STATE_HOME = path.join(home, '.local', 'state');
  process.env.OPENCHAMBER_DATA_DIR = chamberData;
  process.env.OPENCODE_DB = dbPath;

  return { root, home, ocData, ocConfig, chamberData, chamberChats, workspace, dbPath, configPath, settingsPath };
};

afterEach(() => {
  for (const key of savedEnvKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  savedEnv = {};
});

describe('direct FS mutation and agent-control file-write protection', () => {
  it('blocks containedWritePath, containedMkdirPath, and containedRenamePaths on protected paths, ancestors, and hardlink aliases', async () => {
    const mirror = setupMirror();
    const deps = { fsPromises: fsp, path, os };

    // Direct write into protected config/DB/OpenChamber settings returns null (403)
    expect(await containedWritePath({ base: mirror.home, resolved: mirror.dbPath }, deps)).toBeNull();
    expect(await containedWritePath({ base: mirror.home, resolved: mirror.configPath }, deps)).toBeNull();
    expect(await containedWritePath({ base: mirror.home, resolved: mirror.settingsPath }, deps)).toBeNull();

    // Writing inside allowlisted chats/ succeeds
    const chatFile = path.join(mirror.chamberChats, 'note.md');
    expect(await containedWritePath({ base: mirror.chamberData, resolved: chatFile }, deps)).toBe(fs.realpathSync(mirror.chamberChats) + '/note.md');

    // Ancestor rename of ~/.local/share/opencode is blocked
    expect(await containedRenamePaths(
      { base: mirror.home, resolved: mirror.ocData },
      { base: mirror.home, resolved: path.join(mirror.home, '.local', 'share', 'moved-opencode') },
      deps,
    )).toBeNull();

    // Mkdir inside protected ~/.config/opencode is blocked
    expect(await containedMkdirPath(
      { base: mirror.home, resolved: path.join(mirror.ocConfig, 'injected-dir') },
      [path.join(mirror.chamberData, 'chats')],
      deps,
    )).toBeNull();

    // Pre-existing hardlink alias inside workspace pointing to protected DB is blocked
    const alias = path.join(mirror.workspace, 'hardlink-alias.txt');
    fs.linkSync(mirror.dbPath, alias);
    expect(isProtectedFsMutationTarget(alias)).toBe(true);
    expect(await containedWritePath({ base: mirror.workspace, resolved: alias }, deps)).toBeNull();
    expect(fs.readFileSync(mirror.dbPath, 'utf8')).toBe(SENTINEL);
  });

  it('refuses generate-image writing to a protected path or hardlink alias before calling the image client', async () => {
    const mirror = setupMirror();
    let clientCalled = false;
    const generate = createImageGenerationAction({
      getClient: async () => {
        clientCalled = true;
        throw new Error('should not be called');
      },
      readSettings: async () => ({ agentImageToolEnabled: true, agentImageModel: 'openai/gpt-image-1' }),
      fsPromises: fsp,
    });

    await expect(generate({ prompt: 'a cat', path: mirror.dbPath }, { directory: mirror.workspace })).rejects.toMatchObject({ statusCode: 403 });
    expect(clientCalled).toBe(false);
    expect(fs.readFileSync(mirror.dbPath, 'utf8')).toBe(SENTINEL);

    const alias = path.join(mirror.workspace, 'img-alias.png');
    fs.linkSync(mirror.dbPath, alias);
    await expect(generate({ prompt: 'a cat', path: alias }, { directory: mirror.workspace })).rejects.toMatchObject({ statusCode: 403 });
    expect(clientCalled).toBe(false);
    expect(fs.readFileSync(mirror.dbPath, 'utf8')).toBe(SENTINEL);
  });

  it('refuses writeScreenshot targeting a protected directory while allowing a project at an ancestor like ~/.local', async () => {
    const mirror = setupMirror();
    await expect(writeScreenshot({
      directory: mirror.ocConfig,
      base64: Buffer.from('img').toString('base64'),
      fs: fsp,
    })).rejects.toThrow(/protected/i);

    // Project rooted at ~/.local (ancestor of ~/.local/share/opencode): ~/.local/.openchamber/screenshots is NOT protected.
    const localAncestor = path.join(mirror.home, '.local');
    const saved = await writeScreenshot({
      directory: localAncestor,
      base64: Buffer.from('img').toString('base64'),
      fs: fsp,
    });
    expect(fs.existsSync(saved.absolutePath)).toBe(true);
  });
});
