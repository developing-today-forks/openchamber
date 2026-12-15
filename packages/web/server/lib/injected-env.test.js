import { describe, expect, it } from 'vitest';

import { INJECTED_ENV_KEY, assignInjectedEnv, injectedEnvKeys, withUserEnv, withoutInjectedEnv } from './injected-env.js';

describe('assignInjectedEnv', () => {
  it('sets the values and records their names', () => {
    const env = { PATH: '/usr/bin' };

    expect(assignInjectedEnv(env, { OPENCHAMBER_RUNTIME: 'desktop', OPENCHAMBER_DESKTOP_NOTIFY: 'true' })).toBe(env);

    expect(env).toEqual({
      PATH: '/usr/bin',
      OPENCHAMBER_RUNTIME: 'desktop',
      OPENCHAMBER_DESKTOP_NOTIFY: 'true',
      [INJECTED_ENV_KEY]: 'OPENCHAMBER_RUNTIME,OPENCHAMBER_DESKTOP_NOTIFY',
    });
    expect(injectedEnvKeys(env)).toEqual(new Set(['OPENCHAMBER_RUNTIME', 'OPENCHAMBER_DESKTOP_NOTIFY', INJECTED_ENV_KEY]));
  });

  it('leaves a value the shell already had as the user\'s', () => {
    const env = { OPENCODE_PASSWORD: 'theirs', OPENCHAMBER_SKIP_API_COMPRESSION: 'false' };

    assignInjectedEnv(env, {
      OPENCODE_PASSWORD: 'theirs',
      OPENCODE_SERVER_PASSWORD: 'theirs',
      OPENCHAMBER_SKIP_API_COMPRESSION: env.OPENCHAMBER_SKIP_API_COMPRESSION || 'true',
    });

    expect(env.OPENCHAMBER_SKIP_API_COMPRESSION).toBe('false');
    expect(injectedEnvKeys(env)).toEqual(new Set(['OPENCODE_SERVER_PASSWORD', INJECTED_ENV_KEY]));
  });

  it('adds to a record inherited from the parent process', () => {
    const env = assignInjectedEnv({}, { OPENCHAMBER_RUNTIME: 'desktop' });
    const child = assignInjectedEnv({ ...env }, { OPENCODE_CONFIG: '/tmp/opencode.json', OPENCHAMBER_RUNTIME: 'desktop' });

    expect(child[INJECTED_ENV_KEY]).toBe('OPENCHAMBER_RUNTIME,OPENCODE_CONFIG');
    expect(env[INJECTED_ENV_KEY]).toBe('OPENCHAMBER_RUNTIME');
  });

  it('deletes keys passed as undefined, clears their provenance, and drops the record when empty', () => {
    const env = {
      OPENCHAMBER_HOST: '0.0.0.0',
      OPENCODE_DB: '/live/opencode.db',
      OPENCHAMBER_UI_PASSWORD: 'old',
      [INJECTED_ENV_KEY]: 'OPENCHAMBER_UI_PASSWORD',
    };

    assignInjectedEnv(env, {
      OPENCODE_DB: undefined,
      OPENCHAMBER_UI_PASSWORD: undefined,
      OPENCHAMBER_HOST: '0.0.0.0',
    });

    expect(env).toEqual({ OPENCHAMBER_HOST: '0.0.0.0' });
    expect('OPENCODE_DB' in env).toBe(false);
    expect('OPENCHAMBER_UI_PASSWORD' in env).toBe(false);
    expect(INJECTED_ENV_KEY in env).toBe(false);
    expect(injectedEnvKeys(env).size).toBe(0);
  });

  it('keeps remaining provenance entries when only some injected keys are deleted via undefined', () => {
    const env = assignInjectedEnv({ PATH: '/usr/bin' }, {
      OPENCHAMBER_RUNTIME: 'desktop',
      OPENCODE_DB: '/tmp/a.db',
    });

    assignInjectedEnv(env, { OPENCODE_DB: undefined });

    expect('OPENCODE_DB' in env).toBe(false);
    expect(env.OPENCHAMBER_RUNTIME).toBe('desktop');
    expect(env[INJECTED_ENV_KEY]).toBe('OPENCHAMBER_RUNTIME');
  });

  it('ignores INJECTED_ENV_KEY in values so callers cannot corrupt provenance', () => {
    const env = assignInjectedEnv({}, { OPENCHAMBER_RUNTIME: 'web' });
    assignInjectedEnv(env, { [INJECTED_ENV_KEY]: 'SPOOFED' });
    expect(env[INJECTED_ENV_KEY]).toBe('OPENCHAMBER_RUNTIME');
  });
});

describe('injectedEnvKeys', () => {
  it('ignores a malformed record', () => {
    expect(injectedEnvKeys({ [INJECTED_ENV_KEY]: '' }).size).toBe(0);
    expect(injectedEnvKeys({ [INJECTED_ENV_KEY]: ',,' })).toEqual(new Set([INJECTED_ENV_KEY]));
  });
});

describe('withoutInjectedEnv', () => {
  it('drops what OpenChamber put into the shell and keeps the user\'s own', () => {
    const env = assignInjectedEnv({ PATH: '/usr/bin', OPENCODE_PASSWORD: 'theirs' }, {
      OPENCHAMBER_DIST_DIR: '/Applications/OpenChamber.app/web-dist',
      OPENCHAMBER_UI_PASSWORD: 'desktop',
      OPENCODE_PASSWORD: 'theirs',
    });

    expect(withoutInjectedEnv(env)).toEqual({ PATH: '/usr/bin', OPENCODE_PASSWORD: 'theirs' });
    expect(withoutInjectedEnv({ PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin' });
  });
});

describe('withUserEnv', () => {
  it('hands a value over as the user\'s own, so a server started with it keeps it', () => {
    const env = assignInjectedEnv({ PATH: '/usr/bin' }, { OPENCHAMBER_UI_PASSWORD: 'old', OPENCHAMBER_RUNTIME: 'web' });

    const next = withUserEnv(env, { OPENCHAMBER_UI_PASSWORD: 'kept' });

    expect(withoutInjectedEnv(next)).toEqual({ PATH: '/usr/bin', OPENCHAMBER_UI_PASSWORD: 'kept' });
    expect(withoutInjectedEnv(withUserEnv({ A: '1' }, { B: '2' }))).toEqual({ A: '1', B: '2' });
  });
});
