import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

import { findOversizedGrowth, findRatchetViolations, parseOxlintReport, parseRenames, summarizeUiWarnings, withKnipSnapshot } from './check-changed.mjs';
import { resolveBunExecutable } from './lib/bun-executable.mjs';

const counts = (entries) => new Map(entries.map(([file, rule, count]) => [`${file}\0${rule}`, count]));
const testTempRoot = process.platform === 'win32' ? tmpdir() : '/tmp';

test('old findings may stay or shrink', () => {
  const base = counts([['a.ts', 'anti-slop(no-runtime-typeof)', 3]]);
  assert.deepEqual(findRatchetViolations(base, counts([['a.ts', 'anti-slop(no-runtime-typeof)', 3]])), []);
  assert.deepEqual(findRatchetViolations(base, counts([['a.ts', 'anti-slop(no-runtime-typeof)', 1]])), []);
});

test('code moved into a new shared file is not new', () => {
  const base = counts([['a.js', 'anti-slop(no-runtime-typeof)', 2], ['b.js', 'anti-slop(no-runtime-typeof)', 2]]);
  const current = counts([['shared.js', 'anti-slop(no-runtime-typeof)', 3]]);
  assert.deepEqual(findRatchetViolations(base, current), []);
});

test('a rule that grows across the change is a violation, naming the files it grew in', () => {
  const base = counts([['a.ts', 'anti-slop(no-runtime-typeof)', 3], ['a.ts', 'anti-slop(no-unknown-returns)', 2]]);
  const current = counts([
    ['a.ts', 'anti-slop(no-runtime-typeof)', 1],
    ['a.ts', 'anti-slop(no-unknown-returns)', 2],
    ['new.ts', 'anti-slop(no-unknown-returns)', 1],
  ]);
  assert.deepEqual(findRatchetViolations(base, current), [
    { rule: 'anti-slop(no-unknown-returns)', base: 2, current: 3, files: ['new.ts'] },
  ]);
});

test('a report with no files to lint is no findings, not a broken gate', () => {
  assert.deepEqual(parseOxlintReport('No files found to lint. Please check your paths and ignore patterns.\n'), []);
  const empty = '{\n  "diagnostics": [],\n  "number_of_files": 0\n}\n';
  assert.deepEqual(parseOxlintReport(`No files found to lint.\n${empty}`), []);
  assert.deepEqual(parseOxlintReport(empty), []);
  assert.throws(() => parseOxlintReport(''), /oxlint produced no report/);
});

test('both lint commands report findings when bare Bun commands cannot run', { skip: process.platform === 'win32' }, () => {
  const root = realpathSync(mkdtempSync(path.join(testTempRoot, 'oc lint-')));
  try {
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    for (const command of ['bun', 'bunx']) {
      writeFileSync(path.join(bin, command), '#!/bin/sh\nexit 127\n', { mode: 0o755 });
    }
    const repo = path.resolve(import.meta.dirname, '..');
    const tools = path.join(repo, 'node_modules/.bin');
    const bun = path.join(root, 'bun');
    symlinkSync(execFileSync(resolveBunExecutable(), ['-p', 'process.execPath'], { encoding: 'utf8' }).trim(), bun);
    for (const file of ['check-changed.mjs', 'anti-slop.mjs', 'lib/bun-executable.mjs', 'lib/batch-claims.mjs']) {
      const target = path.join(root, 'scripts', file);
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(path.join(repo, 'scripts', file), target);
    }
    mkdirSync(path.join(root, 'packages/web'), { recursive: true });
    writeFileSync(path.join(root, 'packages/web/package.json'), JSON.stringify({ scripts: { 'lint:server': 'echo server-lint-ran' } }));
    writeFileSync(path.join(root, 'oxlint.anti-slop.config.ts'), 'export default { rules: { "no-debugger": "error" } };\n');
    const first = path.join(root, 'packages/web/a file.ts');
    const large = path.join(root, 'packages/web/large.ts');
    writeFileSync(first, '// ї\n');
    writeFileSync(large, '// line\n'.repeat(801));
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    const base = execFileSync('git', ['write-tree'], { cwd: root, encoding: 'utf8' }).trim();
    writeFileSync(first, '');
    writeFileSync(large, '// line\n'.repeat(802));
    writeFileSync(path.join(root, 'probe.js'), 'debugger;\n');

    const run = (script, args) => spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: [bin, tools, process.env.PATH].join(path.delimiter), npm_execpath: bun },
    });
    const check = run('check-changed.mjs', ['--base', base, '--ratchet-only']);
    assert.equal(check.status, 1, check.stderr);
    assert.match(check.stdout, /server-lint-ran/);
    assert.match(check.stdout, /packages\/web\/large\.ts: 801 → 802 lines/);
    assert.match(check.stdout, /no-debugger\): 0 → 1 \(grew in probe\.js\)/);
    const deslop = run('anti-slop.mjs', ['file', 'probe.js', '--claims-dir', path.join(root, 'claims')]);
    assert.equal(deslop.status, 0, deslop.stderr);
    assert.match(deslop.stdout, /1 findings[\s\S]+no-debugger/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('manual triage verification checks the candidate delta and fails without a merge base', { skip: process.platform === 'win32' }, () => {
  const root = realpathSync(mkdtempSync(path.join(testTempRoot, 'oc-verify-gate-')));
  try {
    const repo = path.resolve(import.meta.dirname, '..');
    const workflow = parse(readFileSync(path.join(repo, '.github/workflows/oc-review.yml'), 'utf8'));
    const runGate = workflow.jobs['changed-gate'].steps.find(({ name }) => name === 'Ratchet and file size').run;
    for (const file of ['check-changed.mjs', 'lib/bun-executable.mjs', 'lib/batch-claims.mjs']) {
      const target = path.join(root, 'scripts', file);
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(path.join(repo, 'scripts', file), target);
    }
    mkdirSync(path.join(root, 'packages/web'), { recursive: true });
    writeFileSync(path.join(root, 'scripts/check-i18n-keys.mjs'), '');
    writeFileSync(path.join(root, 'packages/web/package.json'), JSON.stringify({ scripts: { 'lint:server': 'echo server-lint-ran' } }));
    writeFileSync(path.join(root, 'oxlint.anti-slop.config.ts'), 'export default { rules: { "no-debugger": "error" } };\n');
    const oversized = path.join(root, 'packages/web/oversized.js');
    const source = '// existing source\n'.repeat(801);
    const git = (...args) => execFileSync('git', args, { cwd: root }).toString().trim();
    const commit = (message) => {
      git('add', '.');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
    };
    git('init', '-q', '-b', 'candidate');
    writeFileSync(oversized, source);
    commit('Shared base');
    git('switch', '-q', '-c', 'main');
    writeFileSync(oversized, source.slice(0, -'// existing source\n'.length));
    commit('Shrink on main only');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('switch', '-q', 'candidate');
    writeFileSync(path.join(root, 'candidate.md'), 'Candidate change\n');
    commit('Candidate');

    const run = (ref) => spawnSync('sh', ['-ec', runGate], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${path.join(repo, 'node_modules/.bin')}${path.delimiter}${process.env.PATH}`,
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: ref,
      },
    });
    const other = run('refs/heads/manual-check');
    assert.equal(other.status, 1, other.stderr);
    assert.match(other.stdout, /oversized\.js: 800 → 801 lines/);

    const verify = () => run('refs/heads/triage/verify-fixture');
    const clean = verify();
    assert.equal(clean.status, 0, clean.stderr || clean.stdout);
    assert.match(clean.stdout, /All checks passed/);

    writeFileSync(oversized, `${source}debugger;\n`);
    commit('Real candidate growth');
    const violation = verify();
    assert.equal(violation.status, 1, violation.stderr);
    assert.match(violation.stdout, /oversized\.js: 801 → 802 lines/);
    assert.match(violation.stdout, /no-debugger.*0 → 1/);

    git('update-ref', '-d', 'refs/remotes/origin/main');
    const missing = verify();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /merge-base HEAD origin\/main/);
    assert.doesNotMatch(missing.stdout, /All checks passed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a renamed file is compared with its old path', () => {
  assert.deepEqual(
    [...parseRenames('R100\told/a.ts\tnew/a.ts\nR087\tb.js\tc.js\n')],
    [['new/a.ts', 'old/a.ts'], ['c.js', 'b.js']],
  );
});

test('an implementation moved behind a rewritten entry keeps its old baseline', () => {
  assert.deepEqual([...parseRenames('M099\tindex.js\nC099\tindex.js\truntime.js\n')], [['runtime.js', 'index.js']]);
  // Copying code while retaining its implementation cannot inherit that baseline.
  assert.deepEqual([...parseRenames('C100\tindex.js\tduplicate.js\n')], []);
  assert.deepEqual([...parseRenames('M\tindex.js\nC099\tindex.js\tduplicate.js\n')], []);
  assert.deepEqual([...parseRenames('M099\tindex.js\nC099\tindex.js\tone.js\nC099\tindex.js\ttwo.js\n')], []);
});

test('a file over the limit cannot be added or grow, and may shrink or stay', () => {
  const size = (file, baseLines, currentLines) => ({ file, baseLines, currentLines });
  const sizes = [
    size('packages/ui/src/new-big.ts', null, 801),
    size('packages/ui/src/new-small.ts', null, 800),
    size('packages/ui/src/grew.tsx', 3000, 3001),
    size('packages/ui/src/crossed.tsx', 790, 810),
    size('packages/ui/src/shrank.tsx', 3000, 2500),
    size('packages/ui/src/same.tsx', 3000, 3000),
  ];
  assert.deepEqual(findOversizedGrowth(sizes).map(({ file }) => file), [
    'packages/ui/src/new-big.ts', 'packages/ui/src/grew.tsx', 'packages/ui/src/crossed.tsx',
  ]);
});

test('message catalogs, declarations, tests, SDK example bundles and files outside packages have no size limit', () => {
  const grown = (file) => ({ file, baseLines: 4000, currentLines: 4100 });
  assert.deepEqual(findOversizedGrowth([
    grown('packages/ui/src/lib/i18n/messages/en.ts'),
    grown('packages/ui/src/lib/i18n/messages/spaces.i18n.ts'),
    grown('packages/web/server/index.d.ts'),
    grown('packages/ui/src/sync/sync.test.ts'),
    grown('packages/ui/src/sync/__tests__/helpers.ts'),
    grown('packages/sdk/examples/source-control-provider/service/main.js'),
    grown('scripts/anti-slop.mjs'),
  ]), []);
});

test('an oversized server file may grow when it converts from JavaScript to TypeScript, and only then', () => {
  const converted = (file, basePath, baseLines) => ({ file, basePath, baseLines, currentLines: baseLines + 120 });
  assert.deepEqual(findOversizedGrowth([
    converted('packages/web/server/lib/git/service.ts', 'packages/web/server/lib/git/service.js', 7626),
    converted('packages/web/bin/lib/commands.ts', 'packages/web/bin/lib/commands.js', 900),
    converted('packages/web/server/lib/server-frame/core-routes.ts', 'packages/web/server/lib/opencode/core-routes.js', 1156),
  ]), []);
  assert.deepEqual(findOversizedGrowth([
    converted('packages/web/server/lib/git/routes.ts', 'packages/web/server/lib/git/routes.js', 750),
    converted('packages/web/server/lib/git/service.ts', 'packages/web/server/lib/git/service.ts', 7626),
    converted('packages/web/server/lib/git/moved.ts', 'packages/web/server/lib/git/service.js', 7626),
    converted('packages/ui/src/big.ts', 'packages/ui/src/big.js', 900),
  ]).map(({ file }) => file), [
    'packages/web/server/lib/git/routes.ts', 'packages/web/server/lib/git/service.ts',
    'packages/web/server/lib/git/moved.ts', 'packages/ui/src/big.ts',
  ]);
});

test('Knip keeps package exports and real findings identical beneath .local', () => {
  const temp = mkdtempSync(path.join(testTempRoot, 'oc-knip-test-'));
  const visible = path.join(temp, 'visible');
  const hidden = path.join(temp, '.local', 'repo');
  const put = (root, file, content) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const knip = (cwd) => {
    const result = spawnSync(resolveBunExecutable(), ['x', 'knip@5.80.0', '--include', 'files,exports,nsExports,types,nsTypes,enumMembers,duplicates,classMembers', '--reporter', 'json'], {
      cwd, encoding: 'utf8', timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.ok(result.status === 0 || result.status === 1, result.stderr);
    return { status: result.status, report: JSON.parse(result.stdout) };
  };
  try {
    for (const root of [visible, hidden]) {
      put(root, '.gitignore', '*.local\nnode_modules/\n/tmp/\n**/dist/\n**/build/\nbrowser-profiles/\n');
      put(root, 'package.json', JSON.stringify({ name: 'fixture', private: true, type: 'module', workspaces: ['packages/*'] }));
      put(root, 'knip.json', JSON.stringify({ workspaces: {
        '.': { entry: ['main.js'], project: ['*.js'] },
        'packages/web': { entry: ['main.js'], project: ['**/*.js'] },
        'packages/ui': { entry: ['src/index.ts'], project: ['src/**/*.ts'] },
      } }));
      put(root, 'main.js', "import { used } from './util.js'; console.log(used);\n");
      put(root, 'util.js', 'export const used = 1;\n');
      put(root, 'packages/web/package.json', JSON.stringify({ name: '@fixture/web', type: 'module', exports: {
        './server/*': { 'openchamber-source': './server/*', default: './build/server/*' },
      } }));
      put(root, 'packages/web/main.js', "import { api } from './server/public.js'; import { readRef } from '@fixture/ui'; console.log(api, readRef);\n");
      put(root, 'packages/ui/package.json', JSON.stringify({ name: '@fixture/ui', type: 'module', exports: './src/index.ts' }));
      const uiConfig = JSON.stringify({ compilerOptions: {
        module: 'ESNext', moduleResolution: 'bundler',
        paths: root === visible ? { react: ['../../node_modules/@types/react/index.d.ts'] } : {},
      }, files: [], references: [{ path: './tsconfig.build.json' }] });
      put(root, 'packages/ui/tsconfig.json', root === hidden ? `// UI tsconfig permits JSONC\n${uiConfig.slice(0, -1)},}\n` : uiConfig);
      put(root, 'packages/ui/tsconfig.build.json', '{"extends":"./tsconfig.json","compilerOptions":{"composite":true},"include":["src"]}');
      put(root, 'packages/ui/src/index.ts', "import { useRef } from 'react'; import { Badge } from './Badge.js'; console.log(new Badge().render()); export const readRef = () => useRef(new Badge()).current.usedThroughRef();\n");
      put(root, 'packages/ui/src/Badge.ts', "export class Badge { render() { return 'badge'; } usedThroughRef() { return 'ref'; } }\n");
      put(root, 'packages/web/server/public.js', 'export const api = 1;\nexport const publicApi = 2;\n');
      if (process.platform !== 'win32') symlinkSync('packages/web/server', path.join(root, 'linked-source'), 'dir');
      put(root, 'node_modules/dependency/marker', 'root dependency');
      put(root, 'node_modules/.package-lock.json', '{"lockfileVersion":3}');
      put(root, 'node_modules/react/package.json', '{"name":"react","main":"index.js"}');
      put(root, 'node_modules/react/index.js', 'exports.useRef = current => ({ current });');
      put(root, 'node_modules/@types/react/package.json', '{"name":"@types/react","types":"index.d.ts"}');
      put(root, 'node_modules/@types/react/index.d.ts', 'export declare function useRef<T>(current: T): { current: T };');
      put(root, 'packages/web/node_modules/dependency/marker', 'workspace dependency');
      for (const dir of ['node_modules', 'packages/web/node_modules']) {
        mkdirSync(path.join(root, dir, '@fixture'), { recursive: true });
        symlinkSync(path.join(root, 'packages/ui'), path.join(root, dir, '@fixture/ui'), process.platform === 'win32' ? 'junction' : 'dir');
      }
      for (const file of ['tmp/verify/artifact', 'packages/ui/dist/bundle.js', 'packages/web/build/server/public.js', 'browser-profiles/profile']) {
        put(root, file, 'ignored output');
      }
      execFileSync('git', ['init', '--quiet'], { cwd: root });
      put(root, 'deleted.js', 'export const deleted = 1;\n');
      execFileSync('git', ['add', '--', 'util.js', 'deleted.js'], { cwd: root });
      rmSync(path.join(root, 'deleted.js'));
    }
    const clean = knip(visible);
    assert.equal(clean.status, 0, JSON.stringify(clean.report));
    // The fixture reproduces the upstream absolute-ignore bug without the fix.
    assert.equal(knip(hidden).status, 1);
    let snapshotPath;
    const analyze = (cwd) => {
      snapshotPath = cwd;
      if (process.platform !== 'win32') {
        assert.equal(lstatSync(path.join(cwd, 'linked-source')).isSymbolicLink(), true);
        assert.equal(readFileSync(path.join(cwd, 'linked-source/public.js'), 'utf8'), 'export const api = 1;\nexport const publicApi = 2;\n');
      }
      for (const dir of ['.git', 'tmp', 'packages/ui/dist', 'packages/web/build', 'browser-profiles']) {
        assert.equal(existsSync(path.join(cwd, dir)), false, `${dir} must not be copied`);
      }
      assert.equal(readFileSync(path.join(cwd, 'node_modules/dependency/marker'), 'utf8'), 'root dependency');
      assert.equal(lstatSync(path.join(cwd, 'node_modules/.package-lock.json')).isSymbolicLink(), false);
      assert.equal(readFileSync(path.join(cwd, 'node_modules/.package-lock.json'), 'utf8'), '{"lockfileVersion":3}');
      assert.equal(readFileSync(path.join(cwd, 'packages/web/node_modules/dependency/marker'), 'utf8'), 'workspace dependency');
      // Oracle: each workspace import resolves to the same snapshot source
      // Knip enumerates, never a second copy in the original hidden checkout.
      for (const dir of ['node_modules', 'packages/web/node_modules']) {
        assert.equal(realpathSync(path.join(cwd, dir, '@fixture/ui')), realpathSync(path.join(cwd, 'packages/ui')));
      }
      return knip(cwd);
    };
    const hiddenConfig = path.join(hidden, 'packages/ui/tsconfig.json');
    const hiddenOriginal = readFileSync(hiddenConfig, 'utf8');
    assert.deepEqual(withKnipSnapshot(hidden, analyze), clean);
    assert.equal(existsSync(snapshotPath), false);
    assert.equal(readFileSync(hiddenConfig, 'utf8'), hiddenOriginal);

    const visibleConfig = path.join(visible, 'packages/ui/tsconfig.json');
    const typed = readFileSync(visibleConfig, 'utf8');
    const untyped = JSON.parse(typed);
    delete untyped.compilerOptions.paths.react;
    writeFileSync(visibleConfig, JSON.stringify(untyped));
    assert.equal(knip(visible).status, 1, 'an untyped React ref must reproduce the false positive');
    assert.deepEqual(withKnipSnapshot(visible, analyze, { force: true }), clean);
    assert.equal(readFileSync(visibleConfig, 'utf8'), JSON.stringify(untyped));
    assert.equal(existsSync(snapshotPath), false);
    writeFileSync(visibleConfig, typed);

    for (const root of [visible, hidden]) {
      put(root, 'util.js', 'export const used = 1;\nexport const deliberatelyUnused = 2;\n');
      put(root, 'packages/ui/src/Badge.ts', "export class Badge { render() { return 'badge'; } usedThroughRef() { return 'ref'; } deliberatelyUnusedMember() { return 'dead'; } }\n");
    }
    const dirty = knip(visible);
    assert.equal(dirty.status, 1);
    assert.match(JSON.stringify(dirty.report), /deliberatelyUnused/);
    assert.match(JSON.stringify(dirty.report), /deliberatelyUnusedMember/);
    assert.deepEqual(withKnipSnapshot(hidden, analyze), dirty);
    assert.equal(existsSync(snapshotPath), false);

    const declarations = path.join(hidden, 'node_modules/@types/react/index.d.ts');
    const declarationText = readFileSync(declarations, 'utf8');
    rmSync(declarations);
    assert.throws(() => withKnipSnapshot(hidden, () => assert.fail('missing types must stop analysis')), { code: 'ENOENT' });
    writeFileSync(declarations, declarationText);

    assert.throws(() => withKnipSnapshot(hidden, (cwd) => {
      snapshotPath = cwd;
      throw new Error('analysis failed');
    }), /analysis failed/);
    assert.equal(existsSync(snapshotPath), false);
    assert.equal(readFileSync(path.join(hidden, 'node_modules/dependency/marker'), 'utf8'), 'root dependency');
    if (process.platform !== 'win32') {
      // Source symlinks are supported, but patching a copied config must not
      // write through one into the checkout or another original directory.
      const sharedConfig = path.join(temp, 'shared-ui-config.json');
      writeFileSync(sharedConfig, hiddenOriginal);
      rmSync(hiddenConfig);
      symlinkSync(sharedConfig, hiddenConfig);
      withKnipSnapshot(hidden, (cwd) => {
        assert.equal(lstatSync(path.join(cwd, 'packages/ui/tsconfig.json')).isSymbolicLink(), false);
      });
      assert.equal(readFileSync(sharedConfig, 'utf8'), hiddenOriginal);

      const sharedUi = path.join(temp, 'external-ui');
      mkdirSync(sharedUi);
      writeFileSync(path.join(sharedUi, 'tsconfig.json'), hiddenOriginal);
      rmSync(path.join(hidden, 'packages/ui'), { recursive: true, force: true });
      symlinkSync(sharedUi, path.join(hidden, 'packages/ui'), 'dir');
      assert.throws(() => withKnipSnapshot(hidden, () => assert.fail('escaped config must stop analysis')), /escapes the analysis snapshot/);
      assert.equal(readFileSync(path.join(sharedUi, 'tsconfig.json'), 'utf8'), hiddenOriginal);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('Knip runs in place outside hidden paths without enumerating or copying sources', () => {
  const root = mkdtempSync(path.join(testTempRoot, 'oc-knip-in-place-'));
  try {
    // No Git repository: even attempting snapshot enumeration would fail.
    writeFileSync(path.join(root, 'source.js'), 'current source');
    assert.equal(withKnipSnapshot(root, (cwd) => {
      assert.equal(cwd, root);
      assert.equal(readFileSync(path.join(cwd, 'source.js'), 'utf8'), 'current source');
      return 17;
    }), 17);
    assert.equal(existsSync(root), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime sockets do not prevent a source snapshot', { skip: process.platform === 'win32' }, async () => {
  const temp = mkdtempSync(path.join(testTempRoot, 'oc-knip-socket-'));
  const root = path.join(temp, '.hidden');
  const server = createServer();
  try {
    mkdirSync(path.join(root, '.tmp'), { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    const socket = path.join(root, '.tmp', 'dev.sock');
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    writeFileSync(path.join(root, 'source.js'), 'export const source = 1;\n');
    withKnipSnapshot(root, (cwd) => {
      assert.equal(existsSync(path.join(cwd, '.tmp', 'dev.sock')), false);
      assert.equal(readFileSync(path.join(cwd, 'source.js'), 'utf8'), 'export const source = 1;\n');
    });
    assert.equal(existsSync(socket), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(temp, { recursive: true, force: true });
  }
});

test('lint warnings outside the change are counted, and those inside it are listed', () => {
  const warning = (file) => `@openchamber/ui lint: ${file}:1:2: warning rule: text`;
  const text = ['@openchamber/web lint: Exited with code 0', warning('src/a.ts'), warning('src/b.ts'), warning('src/c.ts'), ''].join('\n');
  const summary = summarizeUiWarnings(text, ['packages/ui/src/b.ts', 'packages/web/src/a.ts']);
  assert.match(summary, /web lint: Exited/);
  assert.match(summary, /src\/b\.ts:1:2/);
  assert.doesNotMatch(summary, /src\/[ac]\.ts/);
  assert.match(summary, /2 warning\(s\)/);
  assert.equal(summarizeUiWarnings('clean\n', []), 'clean\n');
});
