import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import * as os from 'node:os';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

let saveDialogResult = { fsPath: '/workspace/saved.bin' };
let saveDialogCalls = 0;
let writtenFiles = [];

mock.module('vscode', () => ({
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
    fs: {
      createDirectory: ({ fsPath }) => fs.mkdir(fsPath, { recursive: true }),
      writeFile: async (uri, bytes) => { writtenFiles.push({ uri, bytes }); },
      stat: ({ fsPath }) => fs.stat(fsPath),
      readFile: ({ fsPath }) => fs.readFile(fsPath),
    },
  },
  Uri: {
    file: (fsPath) => ({ fsPath }),
    joinPath: (base, ...parts) => ({ fsPath: [base.fsPath, ...parts].join('/') }),
  },
  FileType: {
    Directory: 2,
  },
  window: {
    showSaveDialog: async () => { saveDialogCalls += 1; return saveDialogResult; },
  },
}));

const { handleFsBridgeMessage } = await import('./bridge-fs-runtime');

it('names a JPEG picture by its media type, whichever extension it has', async () => {
  const { readUriAsAttachment } = await import('./bridge-fs-helpers-runtime');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-attachment-'));
  try {
    for (const name of ['photo.jpg', 'photo.jpeg']) {
      const fsPath = path.join(directory, name);
      await fs.writeFile(fsPath, Buffer.from([0xff, 0xd8, 0xff, 0x00]));
      expect((await readUriAsAttachment({ fsPath }, name)).file).toMatchObject({ mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,/9j/AA==' });
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

const deps = {
  getOpenCodeConnection: () => ({ mode: 'managed', status: 'connected', serverUrl: 'http://127.0.0.1:4096' }),
  resolveUserPath: (value) => value,
  listDirectoryEntries: mock(),
  normalizeFsPath: (value) => value,
  execGit: mock(),
  searchDirectory: mock(),
  resolveFileReadPath: mock(),
  resolveDirectoryListPath: async (target) => ({ ok: true, resolvedPath: target }),
  resolveDirectoryCreatePath: async (target) => ({ ok: true, resolvedPath: target }),
  resolveRevealPath: async (target) => ({ ok: true, resolvedPath: target }),
  readUriAsAttachment: mock(),
};

describe('managed Chats home', () => {
  it('returns an existing Chats root and its filesystem identity', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-chats-'));
    const homedir = spyOn(os, 'homedir').mockReturnValue(home);
    try {
      const root = path.join(home, '.config', 'openchamber', 'chats');
      await fs.mkdir(root, { recursive: true });
      const result = await handleFsBridgeMessage({ id: 'home', type: 'api:fs/home' }, deps);
      expect(result).toMatchObject({ success: true, data: { home, chatsRoot: root, canonicalChatsRoot: await fs.realpath(root) } });
      expect((await fs.stat(root)).isDirectory()).toBe(true);
      expect(await handleFsBridgeMessage({ id: 'home', type: 'api:fs/home' }, deps)).toEqual(result);
    } finally {
      homedir.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('reads home without creating a missing Chats root', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-chats-'));
    const homedir = spyOn(os, 'homedir').mockReturnValue(home);
    try {
      const root = path.join(home, '.config', 'openchamber', 'chats');
      expect(await handleFsBridgeMessage({ id: 'home', type: 'api:fs/home' }, deps))
        .toMatchObject({ success: true, data: { home, chatsRoot: root } });
      await expect(fs.stat(root)).rejects.toThrow();
      expect(await handleFsBridgeMessage({ id: 'mkdir', type: 'api:fs:mkdir', payload: { path: path.join(root, 'day', 'session-a') } }, deps))
        .toMatchObject({ success: true });
      expect((await fs.stat(path.join(root, 'day', 'session-a'))).isDirectory()).toBe(true);
    } finally {
      homedir.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('keeps home readable when only Chat allocation is blocked', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-chats-'));
    const homedir = spyOn(os, 'homedir').mockReturnValue(home);
    try {
      await fs.writeFile(path.join(home, '.config'), 'not a directory');
      const root = path.join(home, '.config', 'openchamber', 'chats');
      expect(await handleFsBridgeMessage({ id: 'home', type: 'api:fs/home' }, deps))
        .toMatchObject({ success: true, data: { home, chatsRoot: root } });
      await expect(handleFsBridgeMessage({ id: 'mkdir', type: 'api:fs:mkdir', payload: { path: path.join(root, 'day', 'session-a') } }, deps)).rejects.toThrow();
    } finally {
      homedir.mockRestore();
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe('bridge fs read size cap', () => {
  const CAP = 16 * 1024 * 1024;
  const readDeps = { ...deps, resolveFileReadPath: mock(async (target) => ({ ok: true, resolvedPath: target })) };
  const withFile = async (content, run) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'openchamber-bridge-fs-read-'));
    try {
      const file = path.join(dir, 'file.txt');
      await fs.writeFile(file, content);
      return await run(file);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };

  it('returns a small file exactly as before', async () => {
    await withFile('hello', async (file) => {
      const response = await handleFsBridgeMessage({ id: '1', type: 'api:fs:read', payload: { path: file } }, readDeps);
      expect(response.success).toBe(true);
      expect(response.data.content).toBe('hello');
      expect(response.data.path).toBe(file);
    });
  });

  it('returns a file at the cap', async () => {
    await withFile('a'.repeat(CAP), async (file) => {
      const response = await handleFsBridgeMessage({ id: '2', type: 'api:fs:read', payload: { path: file } }, readDeps);
      expect(response.success).toBe(true);
      expect(response.data.content.length).toBe(CAP);
    });
  });

  it('refuses a file over the cap with an error naming the limit', async () => {
    await withFile('a'.repeat(CAP + 1), async (file) => {
      const response = await handleFsBridgeMessage({ id: '3', type: 'api:fs:read', payload: { path: file } }, readDeps);
      expect(response.success).toBe(false);
      expect(response.error).toBe(`File exceeds maximum size of ${CAP} bytes`);
    });
  });
});

describe('check-ignore deadline from OPENCHAMBER_GIT_CHECK_IGNORE_TIMEOUT_MS', () => {
  const name = 'OPENCHAMBER_GIT_CHECK_IGNORE_TIMEOUT_MS';
  let loads = 0;
  // The value is read when the module loads, so each case loads a fresh copy.
  // An explicit 0 runs the ignore check with no deadline.
  const deadlineFor = async (value) => {
    const saved = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    try {
      loads += 1;
      const fresh = await import(`./bridge-fs-helpers-runtime.ts?check-ignore-${loads}`);
      return fresh.GIT_CHECK_IGNORE_TIMEOUT_MS;
    } finally {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    }
  };

  it('falls back to 2500 ms when unset or not a plain decimal', async () => {
    for (const value of [undefined, '', ' ', '1e3', '0x10', '5.9', '-5']) {
      expect(await deadlineFor(value)).toBe(2500);
    }
  });

  it('honours a plain decimal value, including an explicit 0', async () => {
    expect(await deadlineFor('4000')).toBe(4000);
    expect(await deadlineFor('0')).toBe(0);
  });

  it('falls back to the default above the timer maximum', async () => {
    expect(await deadlineFor('2147483647')).toBe(2_147_483_647);
    expect(await deadlineFor('3000000000')).toBe(2500);
  });
});

describe('bridge files save size caps', () => {
  const CAP = 20 * 1024 * 1024;
  const imageDataUrl = (byteCount) => `data:image/png;base64,${Buffer.from(new Uint8Array(byteCount)).toString('base64')}`;

  beforeEach(() => {
    saveDialogResult = { fsPath: '/workspace/saved.bin' };
    saveDialogCalls = 0;
    writtenFiles = [];
  });

  it('refuses an over-cap image before the dialog and writes nothing', async () => {
    const response = await handleFsBridgeMessage(
      { id: 's1', type: 'api:files/save-image', payload: { fileName: 'big.png', dataUrl: imageDataUrl(CAP + 1) } },
      deps,
    );
    expect(response.success).toBe(false);
    expect(response.error).toBe(`File exceeds maximum size of ${CAP} bytes`);
    expect(saveDialogCalls).toBe(0);
    expect(writtenFiles).toEqual([]);
  });

  it('saves an image at the cap exactly', async () => {
    const response = await handleFsBridgeMessage(
      { id: 's2', type: 'api:files/save-image', payload: { fileName: 'cap.png', dataUrl: imageDataUrl(CAP) } },
      deps,
    );
    expect(response.success).toBe(true);
    expect(writtenFiles.length).toBe(1);
    expect(writtenFiles[0].bytes.byteLength).toBe(CAP);
  });

  it('saves a small image as before', async () => {
    const response = await handleFsBridgeMessage(
      { id: 's3', type: 'api:files/save-image', payload: { fileName: 'tiny.png', dataUrl: imageDataUrl(3) } },
      deps,
    );
    expect(response.success).toBe(true);
    expect(writtenFiles.length).toBe(1);
    expect(writtenFiles[0].bytes.byteLength).toBe(3);
  });

  it('refuses markdown over the cap and writes nothing', async () => {
    const response = await handleFsBridgeMessage(
      { id: 's4', type: 'api:files/save-markdown', payload: { fileName: 'big.md', content: 'a'.repeat(CAP + 1) } },
      deps,
    );
    expect(response.success).toBe(false);
    expect(response.error).toBe(`File exceeds maximum size of ${CAP} bytes`);
    expect(saveDialogCalls).toBe(0);
    expect(writtenFiles).toEqual([]);
  });

  it('judges markdown on UTF-8 bytes, not characters', async () => {
    // CAP / 2 + 1 two-byte characters: under the cap as a character
    // count, over it as the UTF-8 bytes that would be written.
    const response = await handleFsBridgeMessage(
      { id: 's5', type: 'api:files/save-markdown', payload: { fileName: 'wide.md', content: '\u00e9'.repeat(CAP / 2 + 1) } },
      deps,
    );
    expect(response.success).toBe(false);
    expect(response.error).toBe(`File exceeds maximum size of ${CAP} bytes`);
    expect(writtenFiles).toEqual([]);
  });

  it('saves markdown at the cap exactly', async () => {
    const response = await handleFsBridgeMessage(
      { id: 's6', type: 'api:files/save-markdown', payload: { fileName: 'cap.md', content: 'a'.repeat(CAP) } },
      deps,
    );
    expect(response.success).toBe(true);
    expect(writtenFiles.length).toBe(1);
    expect(writtenFiles[0].bytes.byteLength).toBe(CAP);
  });

  it('still reports a canceled save without writing', async () => {
    saveDialogResult = undefined;
    const response = await handleFsBridgeMessage(
      { id: 's7', type: 'api:files/save-markdown', payload: { fileName: 'x.md', content: 'hello' } },
      deps,
    );
    expect(response.success).toBe(true);
    expect(response.data).toEqual({ saved: false, canceled: true });
    expect(writtenFiles).toEqual([]);
  });
});

describe('revert restore preflight', () => {
  it('checks the managed workspace and refuses configured loopback endpoints', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-revert-'));
    try {
      await fs.mkdir(path.join(directory, '.git'));
      await fs.mkdir(path.join(directory, 'exports'));
      await fs.writeFile(path.join(directory, 'exports', 'report.csv'), 'keep');
      const request = { id: 'check', type: 'api:fs:reverted-folders:check-restore', payload: { directory, files: ['exports'] } };

      expect(await handleFsBridgeMessage(request, deps)).toMatchObject({ success: true, data: { collision: 'exports' } });
      const forwarded = { ...deps.getOpenCodeConnection(), mode: 'external' };
      expect(await handleFsBridgeMessage(request, { ...deps, getOpenCodeConnection: () => forwarded }))
        .toMatchObject({ success: false, error: 'Cannot verify that OpenCode shares this filesystem' });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

describe('folder list with gitignored files hidden', () => {
  it('leaves out ignored files whose names git reads as a pattern or quotes, also with pathspec settings inherited and without an SSH agent lookup', async () => {
    const { execGit } = await import('./bridge-git-process-runtime');
    const { listGitIgnored, normalizeFsPath } = await import('./bridge-fs-helpers-runtime');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-fs-list-'));
    try {
      await execGit(['init', '-q'], root);
      await fs.writeFile(path.join(root, '.gitignore'), 'page*.ts\n*.log\n');
      for (const name of ['page1.ts', 'page[1].ts', 'é.log', 'visible.txt']) await fs.writeFile(path.join(root, name), '');
      await execGit(['add', '-f', '.gitignore', 'page1.ts'], root);
      const listDirectoryEntries = async (directory) => (await fs.readdir(directory, { withFileTypes: true }))
        .map((entry) => ({ name: entry.name, path: path.join(directory, entry.name), isDirectory: entry.isDirectory() }));
      const list = async (directory) => (await handleFsBridgeMessage({ id: 'list', type: 'api:fs:list', payload: { path: directory, respectGitignore: true } }, { ...deps, listGitIgnored, listDirectoryEntries, normalizeFsPath }))
        .data.entries.map((entry) => entry.name).sort();
      expect(await list(root)).toEqual(['.git', '.gitignore', 'page1.ts', 'visible.txt']);
      await fs.mkdir(path.join(root, 'out/hidden'), { recursive: true });
      await fs.writeFile(path.join(root, 'out/.gitignore'), 'hidden/\n');
      await fs.writeFile(path.join(root, 'out/hidden/file1.env'), '');
      await execGit(['add', '-f', 'out'], root);
      await execGit(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Init'], root);
      await execGit(['sparse-checkout', 'set', '--no-cone', '/*', '!/out/'], root);
      await fs.mkdir(path.join(root, 'out/hidden'), { recursive: true });
      for (const name of ['file1.env', 'file[1].env']) await fs.writeFile(path.join(root, 'out/hidden', name), '');
      expect(await list(path.join(root, 'out/hidden'))).toEqual(['file1.env']);
      const saved = { PATH: process.env.PATH, HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK };
      const tools = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-fs-list-tools-'));
      const askedAgent = path.join(tools, 'gpgconf-ran');
      try {
        await fs.writeFile(path.join(tools, 'gpgconf'), `#!/bin/sh\n: > "${askedAgent}"\n`, { mode: 0o755 });
        Object.assign(process.env, { PATH: `${tools}${path.delimiter}${process.env.PATH}`, HOME: tools, GIT_LITERAL_PATHSPECS: '1', Git_Icase_Pathspecs: '1' });
        delete process.env.SSH_AUTH_SOCK;
        expect(await list(root)).toEqual(['.git', '.gitignore', 'out', 'page1.ts', 'visible.txt']);
        expect(await list(path.join(root, 'out/hidden'))).toEqual(['file1.env']);
        expect(await fs.stat(askedAgent).then(() => true, () => false)).toBe(false);
      } finally {
        for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
        delete process.env.GIT_LITERAL_PATHSPECS;
        delete process.env.Git_Icase_Pathspecs;
        await fs.rm(tools, { recursive: true, force: true });
      }
      if (process.platform === 'win32') return;
      await fs.mkdir(path.join(root, 'a\\b'));
      for (const name of ['nested.log', 'visible.txt']) await fs.writeFile(path.join(root, 'a\\b', name), '');
      expect(await list(path.join(root, 'a\\b'))).toEqual(['visible.txt']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
