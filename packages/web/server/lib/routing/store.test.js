import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_SESSIONS_MAX_BYTES,
  CLASSIFIER_SOURCE_MAX_BYTES,
  CUSTOM_ENDPOINT_MAX_BYTES,
  createRoutingStore,
  parseEffectiveConfig,
  resolveEffectiveConfig,
  ROUTING_AUTH_MAX_BYTES,
  ROUTING_CONFIG_MAX_BYTES,
  toStoredConfig,
} from './store.js';
import { BUILTIN_CATEGORIES } from './defaults.js';

const tempDirs = [];
const tempDir = async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'routing-store-'));
  tempDirs.push(directory);
  return directory;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

const sampleConfig = (patch = {}) => ({
  enabled: true,
  fallback: { model: { providerID: 'anthropic', modelID: 'claude-sonnet-5' }, variant: 'medium' },
  minConfidence: 0.6,
  preserveCache: true,
  safetyNet: { enabled: true, threshold: 0.6 },
  stickiness: { enabled: true, enterTurns: 2, exitTurns: 3, strongConfidence: 0.9 },
  categories: resolveEffectiveConfig(null).categories,
  ...patch,
});

describe('routing store', () => {
  it('resolves the defaults when nothing is stored', async () => {
    const store = createRoutingStore({ dataDir: await tempDir() });
    const config = await store.readConfig();
    expect(config.enabled).toBe(false);
    expect(config.fallback).toBeNull();
    expect(config.categories.map((c) => c.id)).toEqual(BUILTIN_CATEGORIES.map((c) => c.id));
    expect(config.categories.every((c) => c.builtin && c.enabled && c.model === null)).toBe(true);
  });

  it('stores stickiness only when it differs from the defaults', async () => {
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    await store.writeConfig(sampleConfig());
    expect(JSON.parse(await fs.readFile(path.join(dir, 'routing.json'), 'utf8')).stickiness).toBeUndefined();
    const tuned = { enabled: true, enterTurns: 1, exitTurns: 5, strongConfidence: 0.8 };
    await store.writeConfig(sampleConfig({ stickiness: tuned }));
    expect(JSON.parse(await fs.readFile(path.join(dir, 'routing.json'), 'utf8')).stickiness).toEqual(tuned);
    expect((await store.readConfig()).stickiness).toEqual(tuned);
  });

  it('rejects out-of-range stickiness and accepts a config without it', () => {
    const base = sampleConfig();
    expect(() => parseEffectiveConfig({ ...base, stickiness: { enabled: true, enterTurns: 0, exitTurns: 3, strongConfidence: 0.9 } })).toThrow(/stickiness/);
    const { stickiness: _omitted, ...older } = base;
    expect(parseEffectiveConfig(older).stickiness).toBeUndefined();
  });

  it('stores only deviations from the built-ins and round-trips them', async () => {
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    const config = sampleConfig();
    config.categories[0] = { ...config.categories[0], enabled: false };
    config.categories = config.categories.map((category) => category.id === 'hard'
      ? { ...category, model: { providerID: 'openai', modelID: 'gpt-6-astra' }, variant: 'high', agent: 'plan' }
      : category);
    config.categories.push({ id: 'my-refactors', builtin: false, enabled: true, name: 'My refactors', description: 'Refactors across modules.', model: null, variant: null, agent: null });
    await store.writeConfig(config);

    const stored = JSON.parse(await fs.readFile(path.join(dir, 'routing.json'), 'utf8'));
    expect(stored.categories).toEqual({
      trivial: { builtin: true, disabled: true },
      hard: { builtin: true, model: { providerID: 'openai', modelID: 'gpt-6-astra' }, variant: 'high', agent: 'plan' },
      'my-refactors': { builtin: false, name: 'My refactors', description: 'Refactors across modules.' },
    });
    expect(await store.readConfig()).toEqual(config);
  });

  it('keeps the cache setting on until it is turned off, also for clients that do not send it', async () => {
    expect(resolveEffectiveConfig(null).preserveCache).toBe(true);
    expect(resolveEffectiveConfig({ version: 1, enabled: true }).preserveCache).toBe(true);

    const store = createRoutingStore({ dataDir: await tempDir() });
    await store.writeConfig(sampleConfig({ preserveCache: false }));
    expect((await store.readConfig()).preserveCache).toBe(false);

    const { preserveCache: _omitted, ...older } = sampleConfig();
    expect(parseEffectiveConfig(older).preserveCache).toBe(true);
  });

  it('records a removed built-in as deleted and keeps the others', async () => {
    const config = sampleConfig();
    config.categories = config.categories.filter((c) => c.id !== 'research');
    const stored = toStoredConfig(config);
    expect(stored.categories.research).toEqual({ builtin: true, deleted: true });
    const resolved = resolveEffectiveConfig(stored);
    expect(resolved.categories.map((c) => c.id)).toEqual(['trivial', 'implement', 'review', 'docs', 'ops', 'hard']);
  });

  it('resolves docs and ops as enabled built-ins with no model, variant or agent by default', () => {
    const resolved = resolveEffectiveConfig(null);
    for (const id of ['docs', 'ops']) {
      expect(resolved.categories.find((c) => c.id === id)).toMatchObject({ id, builtin: true, enabled: true, model: null, variant: null, agent: null });
    }
  });

  it('migrates legacy custom docs/ops entries to built-in overrides, preserving their routing fields', async () => {
    const legacy = {
      version: 1,
      categories: {
        docs: { builtin: false, disabled: true, name: 'My docs', description: 'My docs criteria.', model: { providerID: 'openai', modelID: 'gpt-6-luna' }, variant: 'low', agent: 'plan' },
        ops: { builtin: false, name: 'My ops', description: 'My ops criteria.', model: null, variant: null, agent: null },
      },
    };
    const resolved = resolveEffectiveConfig(legacy);
    expect(resolved.categories.filter((c) => c.id === 'docs' || c.id === 'ops')).toEqual([
      { id: 'docs', builtin: true, enabled: false, name: 'My docs', description: 'My docs criteria.', model: { providerID: 'openai', modelID: 'gpt-6-luna' }, variant: 'low', agent: 'plan' },
      { id: 'ops', builtin: true, enabled: true, name: 'My ops', description: 'My ops criteria.', model: null, variant: null, agent: null },
    ]);
    // Round-trip: the migrated categories store as built-in overrides, not dropped user entries.
    const stored = toStoredConfig(resolved);
    expect(stored.categories.docs).toEqual({ builtin: true, disabled: true, name: 'My docs', description: 'My docs criteria.', model: { providerID: 'openai', modelID: 'gpt-6-luna' }, variant: 'low', agent: 'plan' });
    expect(stored.categories.ops).toEqual({ builtin: true, name: 'My ops', description: 'My ops criteria.' });
    expect(resolveEffectiveConfig(stored)).toEqual(resolved);
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    await store.writeConfig(resolved);
    expect(await store.readConfig()).toEqual(resolved);
  });

  it('applies later built-in text to an untouched category but keeps an edited one', () => {
    const edited = resolveEffectiveConfig({ version: 1, categories: { hard: { builtin: true, description: 'My own hard.' } } });
    expect(edited.categories.find((c) => c.id === 'hard').description).toBe('My own hard.');
    expect(edited.categories.find((c) => c.id === 'trivial').description).toBe(BUILTIN_CATEGORIES[0].description);
  });

  it('rejects a malformed file instead of treating it as empty', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'routing.json'), '{"version":1,"categories":{"x":{"builtin":false}}}');
    const store = createRoutingStore({ dataDir: dir });
    await expect(store.readConfig()).rejects.toThrow(/Invalid routing.json/);
  });

  it('reads a routing config at the byte cap and rejects one byte over it', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'routing.json');
    const valid = '{"version":1}';
    await fs.writeFile(file, valid + ' '.repeat(ROUTING_CONFIG_MAX_BYTES - Buffer.byteLength(valid)));
    const store = createRoutingStore({ dataDir: dir });
    expect((await store.readConfig()).enabled).toBe(false);

    await fs.appendFile(file, ' ');
    await expect(store.readConfig()).rejects.toThrow(/Invalid routing.json: exceeds .* byte limit/);
  });

  it('keeps unreadable-file defaults when routing files exceed their individual caps', async () => {
    const dir = await tempDir();
    await Promise.all([
      fs.writeFile(path.join(dir, 'routing-auth.json'), Buffer.alloc(ROUTING_AUTH_MAX_BYTES + 1)),
      fs.writeFile(path.join(dir, 'classification.json'), Buffer.alloc(CLASSIFIER_SOURCE_MAX_BYTES + 1)),
      fs.writeFile(path.join(dir, 'classifier-endpoint.json'), Buffer.alloc(CUSTOM_ENDPOINT_MAX_BYTES + 1)),
      fs.writeFile(path.join(dir, 'auto-sessions.json'), Buffer.alloc(AUTO_SESSIONS_MAX_BYTES + 1)),
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createRoutingStore({ dataDir: dir });

    await expect(store.readToken()).resolves.toBeNull();
    await expect(store.readClassifierSource()).resolves.toBeNull();
    await expect(store.readCustomEndpoint()).resolves.toBeNull();
    expect(store.readAutoSessions()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn.mock.calls.flat().join(' ')).toContain('exceeds');
    warn.mockRestore();
  });

  it.skipIf(process.platform === 'win32')('refuses FIFO routing files in async and sync readers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fifo = async (name) => {
      const dir = await tempDir();
      const file = path.join(dir, name);
      execFileSync('mkfifo', [file]);
      return createRoutingStore({ dataDir: dir });
    };

    const configStore = await fifo('routing.json');
    await expect(configStore.readConfig()).rejects.toThrow(/not a regular file/);

    const tokenStore = await fifo('routing-auth.json');
    await expect(tokenStore.readToken()).resolves.toBeNull();

    const classifierStore = await fifo('classification.json');
    await expect(classifierStore.readClassifierSource()).resolves.toBeNull();

    const endpointStore = await fifo('classifier-endpoint.json');
    await expect(endpointStore.readCustomEndpoint()).resolves.toBeNull();

    const sessionsStore = await fifo('auto-sessions.json');
    expect(sessionsStore.readAutoSessions()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it('rejects an invalid PUT body with a 400 status', () => {
    expect(() => parseEffectiveConfig({ enabled: true })).toThrow(expect.objectContaining({ status: 400 }));
    const duplicate = sampleConfig();
    duplicate.categories = [...duplicate.categories, { ...duplicate.categories[0], builtin: false }];
    expect(() => parseEffectiveConfig(duplicate)).toThrow(/Duplicate category id/);
  });

  it('preserves room for 27 user categories alongside the seven built-ins', () => {
    const config = sampleConfig();
    const customCategories = Array.from({ length: 28 }, (_, index) => ({
      id: `custom-${index}`,
      builtin: false,
      enabled: true,
      name: `Custom ${index}`,
      description: `Custom category ${index}.`,
      model: null,
      variant: null,
      agent: null,
    }));
    config.categories.push(...customCategories.slice(0, 27));

    expect(BUILTIN_CATEGORIES).toHaveLength(7);
    expect(parseEffectiveConfig(config).categories).toHaveLength(34);
    config.categories.push(customCategories[27]);
    expect(() => parseEffectiveConfig(config)).toThrow();
  });

  it('round-trips 27 user categories alongside the seven built-ins with all fields preserved', async () => {
    const config = sampleConfig();
    const customCategories = Array.from({ length: 27 }, (_, index) => ({
      id: `custom-${index}`,
      builtin: false,
      enabled: index % 2 === 0,
      name: `Custom ${index}`,
      description: `Custom category ${index}.`,
      model: index % 3 === 0 ? { providerID: 'openai', modelID: `gpt-custom-${index}` } : null,
      variant: index % 3 === 0 ? 'low' : null,
      agent: index % 3 === 0 ? 'plan' : null,
    }));
    config.categories.push(...customCategories);
    expect(config.categories).toHaveLength(34);

    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    await store.writeConfig(config);
    expect(await store.readConfig()).toEqual(config);

    const stored = JSON.parse(await fs.readFile(path.join(dir, 'routing.json'), 'utf8'));
    expect(Object.keys(stored.categories)).toHaveLength(27);
    for (const custom of customCategories) {
      expect(stored.categories[custom.id]).toMatchObject({ builtin: false, name: custom.name, description: custom.description });
    }
  });

  it('refuses the Auto sentinel as a fallback or category model', () => {
    const asFallback = sampleConfig({ fallback: { model: { providerID: 'openchamber', modelID: 'auto' }, variant: null } });
    expect(() => parseEffectiveConfig(asFallback)).toThrow(/Auto model cannot be a routing target/);
    const asCategory = sampleConfig();
    asCategory.categories = asCategory.categories.map((c, i) => (i === 0 ? { ...c, model: { providerID: 'openchamber', modelID: 'auto' } } : c));
    expect(() => parseEffectiveConfig(asCategory)).toThrow(/Auto model cannot be a routing target/);
  });

  it('keeps the token in its own 0600 file and clears it', async () => {
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    expect(await store.readToken()).toBeNull();
    await store.writeToken('ts-secret');
    expect(await store.readToken()).toBe('ts-secret');
    const stat = await fs.stat(path.join(dir, 'routing-auth.json'));
    if (process.platform !== 'win32') expect(stat.mode & 0o777).toBe(0o600);
    expect(JSON.stringify(JSON.parse(await fs.readFile(path.join(dir, 'routing.json'), 'utf8').catch(() => '{}')))).not.toContain('ts-secret');
    await store.clearToken();
    expect(await store.readToken()).toBeNull();
  });

  it('round-trips the classifier pick and reads a broken file as no pick', async () => {
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    expect(await store.readClassifierSource()).toBeNull();
    await store.writeClassifierSource('zen-key');
    expect(await store.readClassifierSource()).toBe('zen-key');
    await fs.writeFile(path.join(dir, 'classification.json'), '{"version":1,"source":"cloudflare"}');
    expect(await store.readClassifierSource()).toBeNull();
    await store.writeClassifierSource('custom');
    expect(await store.readClassifierSource()).toBe('custom');
  });

  it('keeps the custom endpoint in its own 0600 file, round-trips it and clears it', async () => {
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    expect(await store.readCustomEndpoint()).toBeNull();
    const endpoint = { url: 'https://jev.example.com/v1/systemone', model: 'jev-latest', key: 'own-secret' };
    await store.writeCustomEndpoint(endpoint);
    await store.writeToken('ts-secret');
    expect(await store.readCustomEndpoint()).toEqual(endpoint);
    expect(await store.readToken()).toBe('ts-secret');
    const stat = await fs.stat(path.join(dir, 'classifier-endpoint.json'));
    if (process.platform !== 'win32') expect(stat.mode & 0o777).toBe(0o600);
    await store.writeCustomEndpoint({ url: endpoint.url, model: 'jev-1.13' });
    expect(await store.readCustomEndpoint()).toEqual({ url: endpoint.url, model: 'jev-1.13' });
    await store.clearCustomEndpoint();
    expect(await store.readCustomEndpoint()).toBeNull();
    expect(await store.readToken()).toBe('ts-secret');
  });

  it('keeps the Gemini key in its own 0600 file apart from the TypeSafe key, and reads a broken file as none', async () => {
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    expect(await store.readGeminiKey()).toBeNull();
    await store.writeToken('ts-secret');
    await store.writeGeminiKey('g-secret');
    expect(await store.readGeminiKey()).toBe('g-secret');
    expect(await store.readToken()).toBe('ts-secret');
    const file = path.join(dir, 'classifier-gemini-key.json');
    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    await store.writeClassifierSource('gemini');
    expect(await store.readClassifierSource()).toBe('gemini');
    await store.clearGeminiKey();
    expect(await store.readGeminiKey()).toBeNull();
    expect(await store.readToken()).toBe('ts-secret');
    await fs.writeFile(file, '{"key":');
    expect(await store.readGeminiKey()).toBeNull();
  });

  it('reads a hand-edited custom endpoint with an unsafe URL as none', async () => {
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    await fs.writeFile(path.join(dir, 'classifier-endpoint.json'), JSON.stringify({ version: 1, endpoint: { url: 'file:///etc/hosts', model: 'jev-latest' } }));
    expect(await store.readCustomEndpoint()).toBeNull();
  });

  it('round-trips a custom endpoint with format decisions and rejects unknown formats on read', async () => {
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    const endpoint = { url: 'https://gateway.example.com/v1/decisions', model: 'openai/gpt-5-mini', format: 'decisions' };
    await store.writeCustomEndpoint(endpoint);
    expect(await store.readCustomEndpoint()).toEqual(endpoint);

    await fs.writeFile(path.join(dir, 'classifier-endpoint.json'), JSON.stringify({
      version: 1,
      endpoint: { url: 'https://gateway.example.com/v1/systemone', model: 'jev-latest', format: 'systemone' },
    }));
    expect(await store.readCustomEndpoint()).toBeNull();
  });

  it('reads no Auto sessions before any are saved, and round-trips the list in its order', async () => {
    const store = createRoutingStore({ dataDir: await tempDir() });
    expect(store.readAutoSessions()).toEqual([]);
    const sessions = [
      { sessionId: 'ses_b', directory: '/repo', at: 2 },
      { sessionId: 'ses_a', directory: null, at: 1 },
    ];
    store.writeAutoSessions(sessions);
    expect(store.readAutoSessions()).toEqual(sessions);
    store.writeAutoSessions([]);
    expect(store.readAutoSessions()).toEqual([]);
  });

  it('reads a malformed Auto session file as none with a warning, and the next write replaces it', async () => {
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    await fs.writeFile(path.join(dir, 'auto-sessions.json'), JSON.stringify({ version: 1, sessions: [{ sessionId: '' }] }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(store.readAutoSessions()).toEqual([]);
    expect(warn).toHaveBeenCalledWith('[routing] auto-sessions.json is unreadable:', expect.stringContaining('Invalid auto-sessions.json'));
    warn.mockRestore();
    store.writeAutoSessions([{ sessionId: 'ses_a', directory: null, at: 1 }]);
    expect(store.readAutoSessions()).toEqual([{ sessionId: 'ses_a', directory: null, at: 1 }]);
  });
});

describe('routing store temp files (#2761)', () => {
  it('never writes through a symlink planted at the predictable temp path', async () => {
    const dir = await tempDir();
    const store = createRoutingStore({ dataDir: dir });
    const victim = path.join(dir, 'victim.txt');
    await fs.writeFile(victim, 'do not touch');
    // The writers used to name their temp files <file>.tmp-<pid>-<Date.now()>,
    // predictable enough to plant in advance; pin the clock and plant the
    // symlinks that prediction enables, one per write path.
    const stamp = 1_700_000_000_000;
    const spy = vi.spyOn(Date, 'now').mockReturnValue(stamp);
    try {
      const plantedConfig = path.join(dir, `routing.json.tmp-${process.pid}-${stamp}`);
      await fs.symlink(victim, plantedConfig);
      await store.writeConfig(sampleConfig());
      const plantedSessions = path.join(dir, `auto-sessions.json.tmp-${process.pid}-${stamp}`);
      await fs.symlink(victim, plantedSessions);
      store.writeAutoSessions([{ sessionId: 'ses_1', directory: null, at: 1 }]);
      expect(await fs.readFile(victim, 'utf8')).toBe('do not touch');
      expect((await fs.lstat(plantedConfig)).isSymbolicLink()).toBe(true);
      expect((await fs.lstat(plantedSessions)).isSymbolicLink()).toBe(true);
      expect(JSON.parse(await fs.readFile(path.join(dir, 'routing.json'), 'utf8'))).toBeTypeOf('object');
      expect(store.readAutoSessions()).toEqual([{ sessionId: 'ses_1', directory: null, at: 1 }]);
      const entries = await fs.readdir(dir);
      expect(entries.filter((entry) => entry.includes('.tmp-') && entry !== path.basename(plantedConfig) && entry !== path.basename(plantedSessions))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Gemini model file byte cap', () => {
  it('uses the default model instead of reading an over-cap file', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'classifier-gemini-model.json');
    const body = JSON.stringify({ model: 'gemini-decision-2' });
    await fs.writeFile(file, body);
    const store = createRoutingStore({ dataDir: dir });
    expect(await store.readGeminiModel()).toBe('gemini-decision-2');
    const fallback = await createRoutingStore({ dataDir: await tempDir() }).readGeminiModel();
    await fs.writeFile(file, `${body}${' '.repeat(64 * 1024)}`);
    expect(await store.readGeminiModel()).toBe(fallback);
  });
});
