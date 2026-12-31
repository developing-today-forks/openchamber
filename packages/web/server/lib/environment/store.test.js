import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createEnvironmentStore, EnvironmentPatchError, EnvironmentStoreError, MAX_ENVIRONMENT_FILE_BYTES, SecretExistsError } from './store.js';

describe('environment store', () => {
  let directory;
  let filePath;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-environment-'));
    filePath = path.join(directory, 'environment.json');
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('answers names only and keeps values in a 0600 file', async () => {
    const store = createEnvironmentStore({ filePath });
    expect(await store.updateUser({ variables: { API_TOKEN: 'sk-hidden-1', DEBUG: '1' } })).toEqual({ names: ['API_TOKEN', 'DEBUG'], secrets: [] });
    expect(store.describeUser()).toEqual({ names: ['API_TOKEN', 'DEBUG'], secrets: [] });
    expect(JSON.stringify(store.describeUser())).not.toContain('sk-hidden-1');
    expect(store.userVariables()).toEqual({ API_TOKEN: 'sk-hidden-1', DEBUG: '1' });
    if (process.platform !== 'win32') {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    }
  });

  it('sets, removes and keeps variables by patch', async () => {
    const store = createEnvironmentStore({ filePath });
    await store.updateUser({ variables: { A: '1', B: '2' } });
    await store.updateUser({ variables: { A: null, C: '3' } });
    expect(store.userVariables()).toEqual({ B: '2', C: '3' });
    await store.updateUser({ variables: { B: null, C: null } });
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ version: 1 });
  });

  it('imports under a storage identity with the latest variable and keeps local project fields', async () => {
    const store = createEnvironmentStore({ filePath, storageIdOf: () => 'git_shared' });
    const hints = [];
    const stop = store.subscribeChanges((hint) => hints.push(hint));
    const userWrite = store.updateProject('path_checkout', { command: 'printenv', variables: { VALUE: 'local' }, agents: false });
    const result = await store.importVariable('git_shared', 'VALUE', (current) => ({
      result: current?.variable, next: { variable: 'imported', secret: 'fixture' },
    }));
    await userWrite;
    expect(result).toBe('local');
    expect(store.projectEntry('path_checkout')).toEqual({ command: 'printenv', variables: { VALUE: 'imported' }, agents: false });
    expect(store.projectSecrets('path_checkout')).toEqual({ VALUE: 'fixture' });
    expect(hints).toEqual([{ origin: 'user' }, undefined]);
    stop();
  });

  it('syncs a secret saved before the card had limits, with its same-name variable, as before', async () => {
    const store = createEnvironmentStore({ filePath });
    const longName = `A${'B'.repeat(64)}`;
    const longValue = 'v'.repeat(16_001);
    await store.importVariable(null, longName, () => ({ result: null, next: { variable: 'plain', secret: longValue } }));
    await store.importVariable('path_abc', 'API_TOKEN', () => ({ result: null, next: { variable: 'plain', secret: longValue } }));
    expect(store.userVariables()).toEqual({ [longName]: 'plain' });
    expect(store.userSecrets()).toEqual({ [longName]: longValue });
    expect(store.projectSecrets('path_abc')).toEqual({ API_TOKEN: longValue });
    await store.updateUser({ secrets: { [longName]: null } });
    expect(store.userSecrets()).toEqual({});
  });

  it('stores a project command and variables and drops an emptied project', async () => {
    const store = createEnvironmentStore({ filePath });
    expect(await store.updateProject('path_abc', { variables: { GOFLAGS: '-mod=mod' }, command: '  direnv export json ' }))
      .toEqual({ names: ['GOFLAGS'], command: 'direnv export json', secrets: [], agents: true });
    expect(store.projectEntry('path_abc')).toEqual({ variables: { GOFLAGS: '-mod=mod' }, command: 'direnv export json', agents: true });
    expect(store.hasProjectEntries()).toBe(true);
    await store.updateProject('path_abc', { variables: { GOFLAGS: null }, command: null });
    expect(store.hasProjectEntries()).toBe(false);
    expect(store.describeProject('path_abc')).toEqual({ names: [], command: null, secrets: [], agents: true });
  });

  it('keeps a project closed to agents across a fresh read, and drops the mark when reopened', async () => {
    await createEnvironmentStore({ filePath }).updateProject('path_abc', { variables: { A: '1' }, agents: false });
    expect(createEnvironmentStore({ filePath }).describeProject('path_abc')).toEqual({ names: ['A'], command: null, secrets: [], agents: false });
    await createEnvironmentStore({ filePath }).updateProject('path_abc', { agents: true });
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8')).projects.path_abc).toEqual({ variables: { A: '1' } });
    expect(createEnvironmentStore({ filePath }).projectEntry('path_abc').agents).toBe(true);
  });

  it('keeps saved secrets apart from the variables a spawn gets', async () => {
    const store = createEnvironmentStore({ filePath });
    await store.updateProject('path_abc', { variables: { DEBUG: '1' }, secrets: { API_TOKEN: 'tok-1' } });
    expect(store.projectEntry('path_abc')).toEqual({ variables: { DEBUG: '1' }, command: null, agents: true });
    expect(store.projectSecrets('path_abc')).toEqual({ API_TOKEN: 'tok-1' });
    expect(store.describeProject('path_abc')).toEqual({ names: ['DEBUG'], command: null, secrets: ['API_TOKEN'], agents: true });
    await store.updateProject('path_abc', { variables: { DEBUG: null } });
    expect(store.projectSecrets('path_abc')).toEqual({ API_TOKEN: 'tok-1' });
    expect(store.hasProjectEntries()).toBe(false);
    await store.updateProject('path_abc', { secrets: { API_TOKEN: null } });
    expect(store.hasProjectEntries()).toBe(false);
  });

  it('lets one of two adds of the same secret through when both are made at once, at both levels', async () => {
    // Two checkouts of one repository share the project's entry.
    const store = createEnvironmentStore({ filePath, storageIdOf: () => 'git_shared' });
    const add = (value) => ({ secrets: { API_TOKEN: value }, onlyNewSecrets: true });
    const user = await Promise.allSettled([store.updateUser(add('first')), store.updateUser(add('second'))]);
    const project = await Promise.allSettled([store.updateProject('path_a', add('first')), store.updateProject('path_b', add('second'))]);
    for (const [first, second] of [user, project]) {
      expect(first.status).toBe('fulfilled');
      expect(second.reason).toBeInstanceOf(SecretExistsError);
    }
    expect(store.userSecrets()).toEqual({ API_TOKEN: 'first' });
    expect(store.projectSecrets('path_a')).toEqual({ API_TOKEN: 'first' });
  });

  it('keeps secrets saved for all projects apart from the user variables', async () => {
    const store = createEnvironmentStore({ filePath });
    await store.updateUser({ variables: { DEBUG: '1' }, secrets: { API_TOKEN: 'tok-1' } });
    expect(store.userVariables()).toEqual({ DEBUG: '1' });
    expect(store.userSecrets()).toEqual({ API_TOKEN: 'tok-1' });
    expect(store.describeUser()).toEqual({ names: ['DEBUG'], secrets: ['API_TOKEN'] });
    await store.updateUser({ variables: { DEBUG: null } });
    expect(store.userSecrets()).toEqual({ API_TOKEN: 'tok-1' });
    await store.updateUser({ secrets: { API_TOKEN: null } });
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ version: 1 });
  });

  it.each([
    [{ variables: { DEBUG: '1' }, command: 'env' }, { variables: { DEBUG: '1' }, command: 'env' }],
    [{ variables: { DEBUG: '1' } }, { variables: { DEBUG: '1' } }],
    [{ command: 'env' }, { command: 'env' }],
    [{}, undefined],
  ])('preserves optional project fields for %j', async (patch, expected) => {
    const store = createEnvironmentStore({ filePath });
    await store.updateProject('path_abc', patch);
    const stored = JSON.parse(fs.readFileSync(filePath, 'utf8')).projects?.path_abc;
    expect(stored).toEqual(expected);
    expect(JSON.stringify(stored)).toBe(JSON.stringify(expected));
    const fresh = createEnvironmentStore({ filePath });
    expect(fresh.projectEntry('path_abc')).toEqual({
      variables: expected?.variables ?? {}, command: expected?.command ?? null, agents: true,
    });
  });

  it('refuses a malformed patch without writing', async () => {
    const store = createEnvironmentStore({ filePath });
    await store.updateUser({ variables: { KEEP: 'x' } });
    await expect(store.updateUser({ variables: { 'NOT-A-NAME': 'x' } })).rejects.toBeInstanceOf(EnvironmentPatchError);
    // A request body parses `__proto__` as an own key, as JSON.parse does
    // here; it is refused rather than dropped, so nothing answers as saved.
    await expect(store.updateUser(JSON.parse('{"variables":{"__proto__":"x"}}'))).rejects.toBeInstanceOf(EnvironmentPatchError);
    await expect(store.updateProject('path_abc', JSON.parse('{"secrets":{"__proto__":"x"}}'))).rejects.toBeInstanceOf(EnvironmentPatchError);
    expect(Object.hasOwn(store.userVariables(), '__proto__')).toBe(false);
    await expect(store.updateUser({ variables: { A: 5 } })).rejects.toBeInstanceOf(EnvironmentPatchError);
    await expect(store.updateUser({ other: true })).rejects.toBeInstanceOf(EnvironmentPatchError);
    await expect(store.updateProject('__proto__', { command: 'x' })).rejects.toBeInstanceOf(EnvironmentPatchError);
    await expect(store.updateProject('../escape', { command: 'x' })).rejects.toBeInstanceOf(EnvironmentPatchError);
    expect(store.userVariables()).toEqual({ KEEP: 'x' });
  });

  it('treats an unreadable file as an error, never as an empty store', async () => {
    fs.writeFileSync(filePath, '{ broken');
    const store = createEnvironmentStore({ filePath });
    expect(() => store.userVariables()).toThrow(EnvironmentStoreError);
    await expect(store.updateUser({ variables: { A: '1' } })).rejects.toBeInstanceOf(EnvironmentStoreError);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{ broken');
  });

  it('reads a missing file as an empty version 1 store', () => {
    const store = createEnvironmentStore({ filePath });
    expect(store.userVariables()).toEqual({});
    expect(store.hasProjectEntries()).toBe(false);
  });

  // The bounded-reader tests below name their oracle in each case: the file
  // size against MAX_ENVIRONMENT_FILE_BYTES for over-cap and at-cap, and
  // prompt completion for the FIFO (a blocking read would hang the suite).
  it('refuses an oversized file as an error, never as an empty store, and retries the read', () => {
    const document = JSON.stringify({ version: 1, user: { variables: { A: '1' } } });
    fs.writeFileSync(filePath, document + ' '.repeat(MAX_ENVIRONMENT_FILE_BYTES + 1 - Buffer.byteLength(document)));
    expect(fs.statSync(filePath).size).toBeGreaterThan(MAX_ENVIRONMENT_FILE_BYTES);
    const store = createEnvironmentStore({ filePath });
    expect(() => store.userVariables()).toThrow(EnvironmentStoreError);
    // A failed read is not cached: the same store reads the fixed file.
    fs.writeFileSync(filePath, document);
    expect(store.userVariables()).toEqual({ A: '1' });
  });

  it('reads a file at exactly the cap', () => {
    const document = JSON.stringify({ version: 1, user: { variables: { A: '1' } } });
    // Trailing spaces are JSON whitespace, so the padded file is the same
    // document at exactly the cap.
    fs.writeFileSync(filePath, document + ' '.repeat(MAX_ENVIRONMENT_FILE_BYTES - Buffer.byteLength(document)));
    expect(fs.statSync(filePath).size).toBe(MAX_ENVIRONMENT_FILE_BYTES);
    const store = createEnvironmentStore({ filePath });
    expect(store.userVariables()).toEqual({ A: '1' });
  });

  it('refuses an update crossing the byte cap, keeping the previous document readable', async () => {
    // Seed a near-cap document directly: multibyte values make the UTF-8
    // byte length roughly double the string length, so a character-count
    // check would wrongly accept the crossing update (#3240).
    const projects = {};
    for (let i = 0; i < 1047; i += 1) projects[`p${i}`] = { variables: { V: 'é'.repeat(32000) } };
    projects.filler = { variables: { F: '' } };
    const seeded = { version: 1, projects };
    const fillerLength = MAX_ENVIRONMENT_FILE_BYTES - 100
      - Buffer.byteLength(`${JSON.stringify(seeded, null, 2)}\n`, 'utf8');
    expect(fillerLength).toBeGreaterThan(0);
    expect(fillerLength).toBeLessThanOrEqual(32000);
    projects.filler.variables.F = 'x'.repeat(fillerLength);
    const before = `${JSON.stringify(seeded, null, 2)}\n`;
    expect(Buffer.byteLength(before, 'utf8')).toBe(MAX_ENVIRONMENT_FILE_BYTES - 100);
    fs.writeFileSync(filePath, before);
    const store = createEnvironmentStore({ filePath });
    await expect(store.updateProject('crossing', { variables: { X: 'é'.repeat(100) } }))
      .rejects.toBeInstanceOf(EnvironmentPatchError);
    // Previous bytes and cache intact; a fresh instance still reads and a
    // later reducing update still succeeds.
    expect(fs.readFileSync(filePath, 'utf8')).toBe(before);
    expect(store.projectEntry('crossing')).toEqual({ variables: {}, command: null, agents: true });
    const fresh = createEnvironmentStore({ filePath });
    expect(fresh.projectEntry('filler').variables.F).toHaveLength(fillerLength);
    await fresh.updateProject('filler', { variables: { F: null } });
    expect(createEnvironmentStore({ filePath }).projectEntry('filler'))
      .toEqual({ variables: {}, command: null, agents: true });
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO at the store path promptly, as an error', () => {
    execFileSync('mkfifo', [filePath]);
    const store = createEnvironmentStore({ filePath });
    expect(() => store.userVariables()).toThrow(EnvironmentStoreError);
  });

  it.skipIf(process.platform === 'win32')('refuses a directory at the store path as an error', () => {
    const store = createEnvironmentStore({ filePath: directory });
    expect(() => store.userVariables()).toThrow(EnvironmentStoreError);
  });

  it('serializes concurrent writes so neither change is lost', async () => {
    const store = createEnvironmentStore({ filePath });
    await Promise.all([
      store.updateUser({ variables: { A: '1' } }),
      store.updateProject('path_p', { variables: { B: '2' } }),
      store.updateUser({ variables: { C: '3' } }),
    ]);
    const fresh = createEnvironmentStore({ filePath });
    expect(fresh.userVariables()).toEqual({ A: '1', C: '3' });
    expect(fresh.projectEntry('path_p').variables).toEqual({ B: '2' });
  });

  it('reads only own project entries for names inherited from Object', async () => {
    const store = createEnvironmentStore({ filePath });
    await store.updateProject('path_p', { variables: { A: '1' } });
    expect(store.projectEntry('constructor')).toEqual({ variables: {}, command: null, agents: true });
    expect(store.describeProject('toString')).toEqual({ names: [], command: null, secrets: [], agents: true });
    expect(store.projectSecrets('toString')).toEqual({});
    await store.updateProject('constructor', { variables: { OWN: 'yes' } });
    expect(store.projectEntry('constructor')).toEqual({ variables: { OWN: 'yes' }, command: null, agents: true });
  });
});

describe('environment store temp files (#2761)', () => {
  it('never writes through a symlink planted at the predictable temp path', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-environment-planted-'));
    try {
      const filePath = path.join(directory, 'environment.json');
      const store = createEnvironmentStore({ filePath });
      const victim = path.join(directory, 'victim.txt');
      fs.writeFileSync(victim, 'do not touch');
      // The writer used to name its temp file <file>.<pid>.tmp, predictable
      // enough to plant in advance.
      const planted = `${filePath}.${process.pid}.tmp`;
      fs.symlinkSync(victim, planted);
      await store.updateUser({ variables: { API_TOKEN: 'sk-hidden-1' } });
      expect(fs.readFileSync(victim, 'utf8')).toBe('do not touch');
      expect(fs.lstatSync(planted).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(planted)).toBe(victim);
      expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toMatchObject({ version: 1 });
      expect(store.userVariables()).toEqual({ API_TOKEN: 'sk-hidden-1' });
      expect(fs.readdirSync(directory).sort()).toEqual(['environment.json', 'victim.txt', path.basename(planted)].sort());
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
