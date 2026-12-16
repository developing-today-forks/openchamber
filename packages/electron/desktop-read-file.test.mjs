import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readDesktopFile, resolveDesktopReadFilePath } from './desktop-read-file.mjs';

const realpath = (target) => fsp.realpath(target);
const require = createRequire(import.meta.url);
const nativePathModule = path.join(path.dirname(fileURLToPath(import.meta.url)), 'native/opened-file-path/build/Release/opened_file_path.node');

const setup = async () => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'desktop-read-file-'));
  const home = path.join(base, 'home');
  const tmp = path.join(base, 'tmp');
  const outside = path.join(base, 'outside');
  await fsp.mkdir(path.join(home, '.aws'), { recursive: true });
  await fsp.mkdir(tmp, { recursive: true });
  await fsp.mkdir(outside, { recursive: true });
  return { base, home, tmp, outside };
};

const gate = (dirs) => {
  const result = {
    home: dirs.home,
    tmp: dirs.tmp,
    realpath,
  };
  if (process.platform === 'linux') {
    result.realpathHandle = (fd) => fsp.readlink(`/proc/self/fd/${fd}`);
  }
  return result;
};

test('a tmp symlink to a denied-segment file is rejected on its canonical path', async () => {
  const dirs = await setup();
  try {
    const secret = path.join(dirs.home, '.aws', 'credentials');
    await fsp.writeFile(secret, 'CANARY-CREDENTIALS');
    const link = path.join(dirs.tmp, 'innocent.txt');
    await fsp.symlink(secret, link);
    await assert.rejects(() => resolveDesktopReadFilePath(link, gate(dirs)), {
      message: 'Access to this path is not allowed',
    });
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('a tmp symlink to a target outside home and tmp is rejected', async () => {
  const dirs = await setup();
  try {
    const target = path.join(dirs.outside, 'notes.txt');
    await fsp.writeFile(target, 'outside');
    const link = path.join(dirs.tmp, 'notes.txt');
    await fsp.symlink(target, link);
    await assert.rejects(() => resolveDesktopReadFilePath(link, gate(dirs)), {
      message: 'File is outside the allowed workspace',
    });
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('a tmp symlink to a blocked-basename file is rejected', async () => {
  const dirs = await setup();
  try {
    const envFile = path.join(dirs.home, '.env');
    await fsp.writeFile(envFile, 'SECRET=1');
    const link = path.join(dirs.tmp, 'notes.txt');
    await fsp.symlink(envFile, link);
    await assert.rejects(() => resolveDesktopReadFilePath(link, gate(dirs)), {
      message: 'Access to this path is not allowed',
    });
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('a direct denied-segment path is rejected', async () => {
  const dirs = await setup();
  try {
    const secret = path.join(dirs.home, '.aws', 'credentials');
    await fsp.writeFile(secret, 'CANARY-CREDENTIALS');
    await assert.rejects(() => resolveDesktopReadFilePath(secret, gate(dirs)), {
      message: 'Access to this path is not allowed',
    });
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('denied segments are rejected at any depth under home and tmp', async () => {
  const dirs = await setup();
  try {
    const deniedPaths = [
      ['home', 'project/.aws/credentials'],
      ['home', 'project/.AWS/credentials'],
      ['home', 'work/.config/gh/hosts.yml'],
      ['home', 'project/.config/openchamber/credentials/access-token.json'],
      ['tmp', '.ssh/id_rsa'],
      ['tmp', 'work/.config/gh/hosts.yml'],
      ['tmp', 'project/.config/openchamber/credentials/access-token.json'],
    ];

    for (const [root, relativePath] of deniedPaths) {
      const secret = path.join(dirs[root], relativePath);
      await fsp.mkdir(path.dirname(secret), { recursive: true });
      await fsp.writeFile(secret, 'CANARY-CREDENTIALS');
      await assert.rejects(() => resolveDesktopReadFilePath(secret, gate(dirs)), {
        message: 'Access to this path is not allowed',
      });
    }
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('legitimate tmp and home files resolve to their canonical paths', async () => {
  const dirs = await setup();
  try {
    const tmpFile = path.join(dirs.tmp, 'notes.txt');
    const homeFile = path.join(dirs.home, 'notes.txt');
    await fsp.writeFile(tmpFile, 'tmp');
    await fsp.writeFile(homeFile, 'home');
    assert.equal(await resolveDesktopReadFilePath(tmpFile, gate(dirs)), await fsp.realpath(tmpFile));
    assert.equal(await resolveDesktopReadFilePath(homeFile, gate(dirs)), await fsp.realpath(homeFile));
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('a tmp symlink to a legitimate home file still reads', async () => {
  const dirs = await setup();
  try {
    const homeFile = path.join(dirs.home, 'notes.txt');
    await fsp.writeFile(homeFile, 'home');
    const link = path.join(dirs.tmp, 'notes-link.txt');
    await fsp.symlink(homeFile, link);
    const result = await readDesktopFile(link, { ...gate(dirs) });
    assert.equal(result.filePath, await fsp.realpath(homeFile));
    assert.equal(result.bytes.toString(), 'home');
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('a directory swapped to a denied symlink after validation is rejected before bytes are read', async () => {
  const dirs = await setup();
  try {
    const allowedDir = path.join(dirs.home, 'project');
    const heldDir = path.join(dirs.home, 'project-held');
    const secret = path.join(dirs.home, '.aws', 'notes.txt');
    await fsp.mkdir(allowedDir);
    await fsp.writeFile(path.join(allowedDir, 'notes.txt'), 'allowed');
    await fsp.writeFile(secret, 'CANARY-CREDENTIALS');
    const requestPath = path.join(allowedDir, 'notes.txt');
    let swapped = false;
    let bytesRead = false;

    await assert.rejects(() => readDesktopFile(requestPath, {
      ...gate(dirs),
      open: async (filePath, flags) => {
        if (!swapped) {
          swapped = true;
          await fsp.rename(allowedDir, heldDir);
          await fsp.symlink(path.join(dirs.home, '.aws'), allowedDir);
        }
        const handle = await fsp.open(filePath, flags);
        return {
          fd: handle.fd,
          stat: () => handle.stat(),
          readFile: () => {
            bytesRead = true;
            return handle.readFile();
          },
          close: () => handle.close(),
        };
      },
    }), { message: 'File changed while it was being opened' });
    assert.equal(swapped, true);
    assert.equal(bytesRead, false);
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('a blank path is rejected', async () => {
  const dirs = await setup();
  try {
    await assert.rejects(() => resolveDesktopReadFilePath('', gate(dirs)), {
      message: 'Path is required',
    });
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('a missing allowed file preserves the filesystem missing-file error', async () => {
  const dirs = await setup();
  try {
    await assert.rejects(() => readDesktopFile(path.join(dirs.home, 'missing.txt'), gate(dirs)), {
      code: 'ENOENT',
    });
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('the size cap is checked on the opened handle before reading', async () => {
  const dirs = await setup();
  try {
    const filePath = path.join(dirs.home, 'notes.txt');
    await fsp.writeFile(filePath, 'four');
    let bytesRead = false;
    await assert.rejects(() => readDesktopFile(filePath, {
      ...gate(dirs),
      maxBytes: 3,
      open: async (target, flags) => {
        const handle = await fsp.open(target, flags);
        return {
          fd: handle.fd,
          stat: () => handle.stat(),
          readFile: () => {
            bytesRead = true;
            return handle.readFile();
          },
          close: () => handle.close(),
        };
      },
    }), { message: 'File is too large. Maximum size is 50MB.' });
    assert.equal(bytesRead, false);
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('the size cap rejects content that grows after the opened-handle stat', async () => {
  const dirs = await setup();
  try {
    const filePath = path.join(dirs.home, 'notes.txt');
    await fsp.writeFile(filePath, 'four');
    await assert.rejects(() => readDesktopFile(filePath, {
      ...gate(dirs),
      maxBytes: 4,
      open: async (target, flags) => {
        const handle = await fsp.open(target, flags);
        return {
          fd: handle.fd,
          stat: () => handle.stat(),
          readFile: async () => {
            await fsp.appendFile(filePath, '!');
            return handle.readFile();
          },
          close: () => handle.close(),
        };
      },
    }), { message: 'File is too large. Maximum size is 50MB.' });
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});

test('an unlinked Linux handle is rejected when procfs cannot provide an unambiguous path', {
  skip: process.platform !== 'linux' || !existsSync(nativePathModule),
}, async () => {
  const dirs = await setup();
  try {
    const filePath = path.join(dirs.home, 'notes.txt');
    await fsp.writeFile(filePath, 'allowed');
    const native = require(nativePathModule);
    let bytesRead = false;
    await assert.rejects(() => readDesktopFile(filePath, {
      ...gate(dirs),
      realpathHandle: native.openedFilePath,
      open: async (target, flags) => {
        const handle = await fsp.open(target, flags);
        await fsp.unlink(filePath);
        return {
          fd: handle.fd,
          stat: () => handle.stat(),
          readFile: () => {
            bytesRead = true;
            return handle.readFile();
          },
          close: () => handle.close(),
        };
      },
    }), { message: 'Unable to verify the opened file path' });
    assert.equal(bytesRead, false);
  } finally {
    await fsp.rm(dirs.base, { recursive: true, force: true });
  }
});
