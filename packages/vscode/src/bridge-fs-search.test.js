import { afterEach, describe, expect, mock, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createFsSearchRuntime } from '../../web/server/lib/fs/search.js';

const uri = (fsPath) => ({ fsPath });
let directoryEntries;
let workspaceMatches;
let onGit;
mock.module('vscode', () => ({
  Uri: { file: uri, joinPath: (base, name) => uri(path.join(base.fsPath, name)) },
  FileType: { File: 1, Directory: 2 },
  RelativePattern: class {},
  CancellationTokenSource: class {
    token = { isCancellationRequested: false };
    cancel() { this.token.isCancellationRequested = true; }
    dispose() {}
  },
  workspace: {
    workspaceFolders: [],
    findFiles: async (include, exclude, limit, token) => (typeof workspaceMatches === 'function' ? workspaceMatches(token) : workspaceMatches ?? []),
    fs: {
      readDirectory: async (directory) => directoryEntries
        ? directoryEntries.get(directory.fsPath) ?? []
        : (await fs.readdir(directory.fsPath, { withFileTypes: true }))
          .map((entry) => [entry.name, entry.isDirectory() ? 2 : entry.isFile() ? 1 : 64]),
    },
  },
}));
// The options of the last check-ignore read, so a test can see its deadline.
let lastCheckIgnoreOptions;
mock.module('./bridge-git-process-runtime', () => ({
  execGit: async (args, cwd, options) => {
    if (args[0] === 'check-ignore') lastCheckIgnoreOptions = options;
    onGit?.(args, cwd, options);
    if (directoryEntries) return { stdout: '', exitCode: 1 };
    try {
      return { stdout: execFileSync('git', args, { cwd, encoding: 'utf8', input: options?.input, env: { ...process.env, ...options?.env }, stdio: 'pipe' }), stderr: '', exitCode: 0 };
    } catch (error) {
      return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', exitCode: error.status };
    }
  },
}));

const { fetchModelsMetadata, searchDirectory } = await import('./bridge-fs-helpers-runtime');
let root;
afterEach(async () => {
  workspaceMatches = undefined;
  onGit = undefined;
  if (root) await fs.rm(root, { recursive: true, force: true });
});

describe('filesystem search inspected-file ceiling', () => {
  const web = createFsSearchRuntime({
    path,
    fsPromises: {
      readdir: async (directory) => (directoryEntries.get(directory) ?? []).map(([name, type]) => ({
        name, isFile: () => type === 1, isDirectory: () => type === 2,
      })),
    },
    spawn: () => { throw new Error('Not a Git repository'); },
    resolveGitBinaryForSpawn: () => 'git',
  });
  const searches = [
    ['VS Code', () => searchDirectory('/workspace', 'needle', 1)],
    ['web', () => web.searchFilesystemFiles('/workspace', { query: 'needle', limit: 1 })],
  ];
  for (const [label, search] of searches) {
    test(`${label} query searches stop on inspected files, not the old candidate cap`, async () => {
      try {
        directoryEntries = new Map([
          ['/workspace', [...Array.from({ length: 201 }, (_, index) => [`${'needle'.split('').join('x'.repeat(30))}-${index}`, 1]), ['deep', 2]]],
          ['/workspace/deep', [['needle', 1]]],
        ]);
        expect((await search()).map((file) => file.relativePath)).toEqual(['deep/needle']);

        for (const inspected of [9_999, 10_000]) {
          directoryEntries = new Map([
            ['/workspace', [...Array.from({ length: inspected }, (_, index) => [`haystack-${index}`, 1]), ['deep', 2]]],
            ['/workspace/deep', [['needle', 1]]],
          ]);
          expect((await search()).map((file) => file.relativePath))
            .toEqual(inspected === 9_999 ? ['deep/needle'] : []);
        }
      } finally {
        directoryEntries = undefined;
      }
    });
  }
});

describe('filesystem search directory-visit ceiling', () => {
  const web = createFsSearchRuntime({
    path,
    fsPromises: {
      readdir: async (directory) => (directoryEntries.get(directory) ?? []).map(([name, type]) => ({
        name, isFile: () => type === 1, isDirectory: () => type === 2,
      })),
    },
    spawn: () => { throw new Error('Not a Git repository'); },
    resolveGitBinaryForSpawn: () => 'git',
  });
  // The root counts as one of the 50,000 directories a search may read, so
  // with this many siblings the last one is never opened.
  const siblings = 50_000;
  const searches = [
    ['VS Code', () => searchDirectory('/workspace', 'needle', 60)],
    ['web', () => web.searchFilesystemFiles('/workspace', { query: 'needle', limit: 60 })],
  ];
  for (const [label, search] of searches) {
    test(`${label} file search bounds directory visits at the named ceiling`, async () => {
      const name = (index) => `d${String(index).padStart(5, '0')}`;
      try {
        directoryEntries = new Map([['/workspace', Array.from({ length: siblings }, (_, index) => [name(index), 2])]]);
        directoryEntries.set(`/workspace/${name(siblings - 2)}`, [['needle-inside', 1]]);
        directoryEntries.set(`/workspace/${name(siblings - 1)}`, [['needle-past', 1]]);
        expect((await search()).map((file) => file.name)).toEqual(['needle-inside']);
      } finally {
        directoryEntries = undefined;
      }
    }, 60_000);
  }
});

describe('check-ignore deadline from OPENCHAMBER_GIT_CHECK_IGNORE_TIMEOUT_MS', () => {
  const name = 'OPENCHAMBER_GIT_CHECK_IGNORE_TIMEOUT_MS';
  let loads = 0;
  // The value is read when the module loads, so each case loads a fresh copy.
  const deadlineFor = async (value) => {
    const saved = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    try {
      loads += 1;
      const fresh = await import(`./bridge-fs-helpers-runtime.ts?check-ignore-${loads}`);
      directoryEntries = new Map([['/workspace', [['file.ts', 1]]]]);
      lastCheckIgnoreOptions = undefined;
      await fresh.searchDirectory('/workspace', 'file', 60, false, true);
      return lastCheckIgnoreOptions?.timeoutMs;
    } finally {
      directoryEntries = undefined;
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    }
  };

  test('falls back to 2500 ms when unset or not a plain decimal', async () => {
    for (const value of [undefined, '', ' ', '1e3', '0x10', '5.9', '-5']) {
      expect(await deadlineFor(value)).toBe(2500);
    }
  });

  test('honours a plain decimal value, including an explicit 0', async () => {
    expect(await deadlineFor('4000')).toBe(4000);
    expect(await deadlineFor('0')).toBe(0);
  });

  test('falls back to the default above the timer maximum', async () => {
    expect(await deadlineFor('2147483647')).toBe(2_147_483_647);
    expect(await deadlineFor('3000000000')).toBe(2500);
    expect(await deadlineFor('9007199254740993')).toBe(2500);
  });
});

describe('models.dev catalog read ceiling', () => {
  const CAP = 16 * 1024 * 1024;
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  const answer = (response) => {
    globalThis.fetch = async () => response;
  };
  const streamed = (chunks, onPull) => {
    let index = 0;
    return new ReadableStream({
      pull(controller) {
        onPull?.();
        if (index >= chunks.length) controller.close();
        else controller.enqueue(chunks[index++]);
      },
    });
  };

  test('parses a catalog read in pieces', async () => {
    const payload = JSON.stringify({ openai: { id: 'openai' } });
    const encoder = new TextEncoder();
    answer(new Response(streamed([encoder.encode(payload.slice(0, 5)), encoder.encode(payload.slice(5))])));
    expect(await fetchModelsMetadata()).toEqual({ openai: { id: 'openai' } });
  });

  test('refuses a declared over-cap length without reading the body', async () => {
    let pulls = 0;
    answer(new Response(streamed([new Uint8Array(1)], () => { pulls += 1; }), { headers: { 'content-length': String(CAP + 1) } }));
    await expect(fetchModelsMetadata()).rejects.toThrow('models.dev response exceeded size limit');
    expect(pulls).toBeLessThanOrEqual(1);
  });

  test('cancels a stream as soon as it passes the cap, and a body at the cap is read whole', async () => {
    let pulls = 0;
    const chunk = new Uint8Array(9 * 1024 * 1024).fill(32);
    answer(new Response(streamed([chunk, chunk, chunk, chunk, chunk], () => { pulls += 1; })));
    await expect(fetchModelsMetadata()).rejects.toThrow('models.dev response exceeded size limit');
    expect(pulls).toBeLessThan(5);

    const atCap = new Uint8Array(CAP).fill(32);
    atCap[0] = 0x7b; // '{'
    atCap[CAP - 1] = 0x7d; // '}'
    answer(new Response(streamed([atCap])));
    expect(await fetchModelsMetadata()).toEqual({});
  });

  test('a non-OK status still throws its own error', async () => {
    answer(new Response('down', { status: 503 }));
    await expect(fetchModelsMetadata()).rejects.toThrow('models.dev responded with 503');
  });
});

describe('workspace file search supplements', () => {
  test('respects ignored Unicode and bracket names, and on POSIX names with a newline or edge spaces, when hidden files are included', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-vscode-file-search-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(path.join(root, '.gitignore'), '.ігнор.ts\n*ignored.ts\n space.ts\\ \n*].ts\n');
    for (const name of ['.ігнор.ts', '.visible.ts', 'page1.ts', 'page[1].ts', ...(process.platform === 'win32' ? [] : ['.line\nignored.ts', ' space.ts '])]) {
      await fs.writeFile(path.join(root, name), '');
    }
    execFileSync('git', ['add', 'page1.ts'], { cwd: root });
    expect((await searchDirectory(root, 'ts', 60, true, true)).map((file) => file.name).sort()).toEqual(['.visible.ts', 'page1.ts']);
  });

  test.skipIf(process.platform === 'win32')('leaves out an ignored file below a folder whose name has a backslash', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-vscode-file-search-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(path.join(root, '.gitignore'), '*.log\n');
    await fs.mkdir(path.join(root, 'a\\b'));
    for (const name of ['nested.log', 'visible.txt']) await fs.writeFile(path.join(root, 'a\\b', name), '');
    expect((await searchDirectory(root, '', 60, true, true)).map((file) => file.name).sort()).toEqual(['.gitignore', 'visible.txt']);
  });

  test('leaves out a file below an ignored folder that a sparse checkout keeps only in the index', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-vscode-file-search-'));
    const git = (...args) => execFileSync('git', args, { cwd: root });
    git('init', '-q');
    await fs.mkdir(path.join(root, 'out/hidden'), { recursive: true });
    await fs.writeFile(path.join(root, 'out/.gitignore'), 'hidden/\n');
    await fs.writeFile(path.join(root, 'out/hidden/file1.env'), '');
    git('add', '-f', 'out');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Init');
    git('sparse-checkout', 'set', '--no-cone', '/*', '!/out/');
    await fs.mkdir(path.join(root, 'out/hidden'), { recursive: true });
    for (const name of ['file1.env', 'file[1].env']) await fs.writeFile(path.join(root, 'out/hidden', name), '');
    expect((await searchDirectory(path.join(root, 'out/hidden'), '', 60, true, true)).map((file) => file.name)).toEqual(['file1.env']);
  });

  test.skipIf(process.platform === 'win32')('leaves out an ignored workspace match whose name has a backslash', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-vscode-file-search-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(path.join(root, '.gitignore'), 'back\\\\slash.ts\n');
    workspaceMatches = ['back\\slash.ts', 'visible.ts'].map((name) => uri(path.join(root, name)));
    for (const { fsPath } of workspaceMatches) await fs.writeFile(fsPath, '');
    expect((await searchDirectory(root, 'ts', 60, false, true)).map((file) => file.name)).toEqual(['visible.ts']);
  });

  test('a stopped search rejects, cancels its workspace file search and starts no Git or fuzzy search after the stop, in each way it searches', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-vscode-file-search-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.mkdir(path.join(root, 'deep'));
    await fs.writeFile(path.join(root, '.gitignore'), '*.ts\n');
    for (const name of ['deep/needle.ts', 'page1.ts', 'page[1].ts']) await fs.writeFile(path.join(root, name), '');
    execFileSync('git', ['add', '-f', 'page1.ts'], { cwd: root });
    const pages = () => ['page1.ts', 'page[1].ts'].map((name) => uri(path.join(root, name)));
    const afterStop = [];
    let abort;
    onGit = (args) => { if (abort.signal.aborted) afterStop.push(args.join(' ')); };
    for (const [query, hidden, respect] of [['needle', true, false], ['', false, true], ['nothing-matches', false, true]]) {
      abort = new AbortController();
      abort.abort();
      await expect(searchDirectory(root, query, 60, hidden, respect, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    }
    abort = new AbortController();
    let release;
    const finds = [];
    workspaceMatches = (token) => {
      finds.push(token);
      return new Promise((resolve) => { release = resolve; });
    };
    const pending = searchDirectory(root, 'page', 60, false, true, abort.signal);
    abort.abort();
    expect(finds.map((token) => token.isCancellationRequested)).toEqual([true]);
    release(pages());
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    abort = new AbortController();
    workspaceMatches = (token) => {
      finds.push(token);
      abort.abort();
      return [];
    };
    await expect(searchDirectory(root, 'page', 60, false, true, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(finds).toHaveLength(2);
    const inFlightStopped = [];
    const stopAt = (stops) => (args, cwd, options) => {
      if (abort.signal.aborted) afterStop.push(args.join(' '));
      else if (args[0] === 'check-ignore' && stops(cwd)) {
        abort.abort();
        inFlightStopped.push(options?.signal?.aborted === true);
      }
    };
    abort = new AbortController();
    workspaceMatches = pages();
    onGit = stopAt(() => true);
    await expect(searchDirectory(root, 'page', 60, false, true, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    abort = new AbortController();
    onGit = stopAt((cwd) => path.basename(cwd) === 'deep');
    await expect(searchDirectory(root, '', 60, false, true, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect([afterStop, inFlightStopped]).toEqual([[], [true, true]]);
  });

  test('includes ignored build files and honors the hidden flag with real filesystem entries', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-vscode-file-search-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.mkdir(path.join(root, 'build'));
    await fs.writeFile(path.join(root, 'build/needle.ts'), '');
    await fs.writeFile(path.join(root, '.needle.ts'), '');
    await fs.writeFile(path.join(root, '.gitignore'), 'build/\n');

    const paths = async (hidden, respect) => (await searchDirectory(root, 'needle', 60, hidden, respect))
      .map((file) => file.relativePath).sort();
    expect(await paths(false, false)).toEqual(['build/needle.ts']);
    expect(await paths(true, false)).toEqual(['.needle.ts', 'build/needle.ts']);
    expect(await paths(true, true)).toEqual(['.needle.ts']);
    await expect(searchDirectory(path.join(root, 'missing'), 'needle', 60, false, false)).rejects.toBeDefined();
  });
});
