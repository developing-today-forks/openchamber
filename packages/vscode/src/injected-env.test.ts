import { describe, expect, test } from 'bun:test';

import { assignInjectedEnv } from './injected-env';

describe('VS Code assignInjectedEnv re-export', () => {
  test('deletes inherited keys passed as undefined and cleans provenance', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      OPENCODE_DB: '/tmp/inherited-live-mirror/opencode.db',
      OPENCHAMBER_RUNTIME: 'desktop',
      OPENCHAMBER_INJECTED_ENV: 'OPENCHAMBER_RUNTIME,OPENCODE_DB',
    };

    assignInjectedEnv(env, {
      OPENCODE_DB: undefined,
      OPENCHAMBER_RUNTIME: undefined,
    });

    expect('OPENCODE_DB' in env).toBe(false);
    expect('OPENCHAMBER_RUNTIME' in env).toBe(false);
    expect('OPENCHAMBER_INJECTED_ENV' in env).toBe(false);
    expect(env.PATH).toBe('/usr/bin');
  });
});
