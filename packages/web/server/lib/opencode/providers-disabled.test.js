import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// The user config path is fixed when config-files.js loads, so each test loads the module
// against a temporary OPENCODE_CONFIG_DIR; the real user config is never touched.
describe('disabled providers', () => {
  let configDir;
  let isolatedHome;
  let providers;
  beforeEach(async () => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-disabled-providers-'));
    // No machine config may leak into the off-state universe (#2309): HOME is
    // pinned and the custom-config variables are cleared, so
    // OPENCODE_CONFIG_DIR is the suite's one config source.
    isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-disabled-providers-home-'));
    vi.stubEnv('HOME', isolatedHome);
    vi.stubEnv('OPENCODE_CONFIG', undefined);
    vi.stubEnv('OPENCODE_CONFIG_PATH', undefined);
    vi.stubEnv('OPENCODE_CONFIG_DIR', configDir);
    vi.resetModules();
    providers = await import('./providers.js');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  });

  test('disables and re-enables a provider in the user config, keeping other keys', () => {
    fs.writeFileSync(path.join(configDir, 'opencode.json'), JSON.stringify({ model: 'a/b', disabled_providers: ['groq'] }));

    providers.setProviderDisabled('openrouter', true, null);
    providers.setProviderDisabled('openrouter', true, null);
    expect(providers.readDisabledProviders(null)).toEqual(['groq', 'openrouter']);

    providers.setProviderDisabled('groq', false, null);
    providers.setProviderDisabled('openrouter', false, null);
    expect(providers.readDisabledProviders(null)).toEqual([]);
    const written = JSON.parse(fs.readFileSync(path.join(configDir, 'opencode.json'), 'utf8'));
    expect(written.model).toBe('a/b');
    expect(written.disabled_providers).toBeUndefined();
  });

  test('reports an enabled_providers omission as an allowlist off', () => {
    fs.writeFileSync(path.join(configDir, 'opencode.json'), JSON.stringify({
      enabled_providers: ['openai'],
      providers: { openai: {}, anthropic: {} },
    }));

    const state = providers.readProviderOffState(null, ['groq']);
    expect(state.enabledProviders).toEqual(['openai']);
    expect(state.reasons).toEqual({ anthropic: 'allowlist', groq: 'allowlist' });
    expect(state.providers.sort()).toEqual(['anthropic', 'groq']);
    // The toggleable list is untouched by the allowlist.
    const listed = providers.readDisabledProviders(null);
    expect(listed).toEqual([]);
  });

  test('an empty enabled_providers list is no allowlist', () => {
    fs.writeFileSync(path.join(configDir, 'opencode.json'), JSON.stringify({
      enabled_providers: [],
      providers: { anthropic: {} },
    }));

    const state = providers.readProviderOffState(null);
    expect(state.enabledProviders).toBeNull();
    expect(state.providers).toEqual([]);
  });

  test('a provider.use deny policy is a policy off and outranks the toggleable list', () => {
    fs.writeFileSync(path.join(configDir, 'opencode.json'), JSON.stringify({
      disabled_providers: ['anthropic'],
      policies: [{ action: 'provider.use', resource: 'anthropic', effect: 'deny' }],
    }));

    const state = providers.readProviderOffState(null);
    expect(state.reasons).toEqual({ anthropic: 'policy' });
  });

  test('reads the experimental.policies spelling and wildcard resources', () => {
    fs.writeFileSync(path.join(configDir, 'opencode.json'), JSON.stringify({
      experimental: { policies: [{ action: 'provider.use', resource: 'gr*', effect: 'deny' }] },
    }));

    const state = providers.readProviderOffState(null, ['groq', 'openai']);
    expect(state.reasons).toEqual({ groq: 'policy' });
  });

  test('the user layer decides last: its allow overrides a project wildcard deny', () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-provider-policy-project-'));
    try {
      fs.writeFileSync(path.join(projectDir, 'opencode.json'), JSON.stringify({
        policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }],
      }));
      fs.writeFileSync(path.join(configDir, 'opencode.json'), JSON.stringify({
        policies: [{ action: 'provider.use', resource: 'anthropic', effect: 'allow' }],
      }));

      const state = providers.readProviderOffState(projectDir, ['anthropic', 'groq']);
      expect(state.reasons).toEqual({ groq: 'policy' });
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test('refuses an invalid provider id', () => {
    expect(() => providers.setProviderDisabled('Bad Id', true, null)).toThrow('Invalid provider ID');
  });
});
