import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishSettingsFile } from './settings-publication.js';

// Regression tests for #2681: the settings publisher creates its temporary
// sibling exclusively (flag 'wx') and fails closed when that path already
// exists. The temporary name is unpredictable, so each test plants at the
// exact path the publisher picked, right before its first write.

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const setup = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-settings-publication-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'settings.json');
  const original = '{"theme":"dark"}';
  await fs.writeFile(filePath, original);
  return { dir, filePath, original };
};

const plantingFs = (plant) => {
  let planted = null;
  return {
    fsPromises: {
      ...fs,
      async writeFile(target, ...rest) {
        if (planted === null && String(target).includes('.tmp-')) {
          planted = String(target);
          await plant(planted);
        }
        return fs.writeFile(target, ...rest);
      },
    },
    plantedPath: () => planted,
  };
};

describe('publishSettingsFile temporary exclusivity (#2681)', () => {
  it('fails closed on a symlink planted at the temporary path and leaves it alone', async () => {
    const { dir, filePath, original } = await setup();
    const victim = path.join(dir, 'victim.json');
    await fs.writeFile(victim, '{"auth":"original"}');
    const { fsPromises, plantedPath } = plantingFs((tmp) => fs.symlink(victim, tmp));

    await expect(publishSettingsFile(filePath, '{"theme":"light"}', { fsPromises })).rejects.toMatchObject({ code: 'EEXIST' });

    expect(await fs.readFile(victim, 'utf8')).toBe('{"auth":"original"}');
    expect(await fs.readFile(filePath, 'utf8')).toBe(original);
    expect(lstatSync(plantedPath()).isSymbolicLink()).toBe(true);
  });

  it('fails closed on a regular file planted at the temporary path and leaves it untouched', async () => {
    const { filePath, original } = await setup();
    const { fsPromises, plantedPath } = plantingFs((tmp) => fs.writeFile(tmp, 'pre-existing'));

    await expect(publishSettingsFile(filePath, '{"theme":"light"}', { fsPromises })).rejects.toMatchObject({ code: 'EEXIST' });

    expect(await fs.readFile(plantedPath(), 'utf8')).toBe('pre-existing');
    expect(await fs.readFile(filePath, 'utf8')).toBe(original);
  });

  it('publishes an unplanted write and leaves no temporary file behind', async () => {
    const { dir, filePath } = await setup();

    await publishSettingsFile(filePath, '{"theme":"light"}');

    expect(await fs.readFile(filePath, 'utf8')).toBe('{"theme":"light"}');
    expect((await fs.readdir(dir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });
});
