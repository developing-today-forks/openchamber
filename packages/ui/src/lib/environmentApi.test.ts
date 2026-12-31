import { afterEach, describe, expect, test } from 'bun:test';

import { fetchUserEnvironment, isSecretRouteChange, updateProjectEnvironment, updateUserEnvironment } from './environmentApi';
import { getRuntimeApiBaseUrl, getRuntimeKey, switchRuntimeEndpoint } from './runtime-switch';
import { configureRuntimeUrlResolver } from './runtime-url';

const originalFetch = globalThis.fetch;

describe('environment API', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    configureRuntimeUrlResolver({ apiBaseUrl: '' });
  });

  // What `/api/environment` answers; `references` and `vault` arrived in 2026-10.
  type ServerAnswer = {
    names: string[];
    references?: Record<string, string>;
    vault?: Record<string, { state: string; reason?: string; at?: number }>;
  };
  const serve = (body: ServerAnswer) => {
    configureRuntimeUrlResolver({ apiBaseUrl: 'http://environment.test' });
    globalThis.fetch = async () => Response.json(body);
  };
  // The answer also carries the connection it may be saved over, which these do not assert.
  const readAnswer = async () => {
    const { names, references, vault, secrets } = await fetchUserEnvironment();
    return { names, references, vault, secrets };
  };

  test('reads vault references and their last read', async () => {
    serve({
      names: ['GITHUB_TOKEN'],
      references: { GITHUB_TOKEN: 'op://Vertex SRE/github_token/credential' },
      vault: { GITHUB_TOKEN: { state: 'failed', reason: 'op-not-installed', at: 2 } },
    });
    expect(await readAnswer()).toEqual({
      names: ['GITHUB_TOKEN'],
      references: { GITHUB_TOKEN: 'op://Vertex SRE/github_token/credential' },
      vault: { GITHUB_TOKEN: { state: 'failed', reason: 'op-not-installed' } },
      secrets: [],
    });
  });

  // A server from before 2026-10 answers names only.
  test('an older server reads as no references', async () => {
    serve({ names: ['API_TOKEN'] });
    expect(await readAnswer()).toEqual({ names: ['API_TOKEN'], references: {}, vault: {}, secrets: [] });
  });
});

const FAKE_VALUE = 'fake-secret-value-for-tests';

test('sends a secret\'s value only over the connection the server allowed it on, never follows a redirect with it, and removes from anywhere', async () => {
  const bodies: string[] = [];
  const redirects: (RequestRedirect | undefined)[] = [];
  const originalFetch = globalThis.fetch;
  const original = { apiBaseUrl: getRuntimeApiBaseUrl(), runtimeKey: getRuntimeKey() };
  globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ''));
    redirects.push(init?.redirect);
    return Response.json({ names: [], command: null, secrets: [], status: null, canSaveSecrets: true });
  }, originalFetch);
  try {
    const allowed = await fetchUserEnvironment();
    // Same server, new address: the phone left HTTPS for the LAN.
    switchRuntimeEndpoint({ apiBaseUrl: 'http://192.168.1.50:3000', runtimeKey: original.runtimeKey });

    const user = await updateUserEnvironment({ secrets: { API_TOKEN: FAKE_VALUE } }, allowed).catch((error: unknown) => error);
    const project = await updateProjectEnvironment('path_a', { secrets: { API_TOKEN: FAKE_VALUE } }, allowed).catch((error: unknown) => error);
    expect([isSecretRouteChange(user), isSecretRouteChange(project)]).toEqual([true, true]);
    expect(bodies.some((body) => body.includes(FAKE_VALUE))).toBe(false);

    await updateUserEnvironment({ secrets: { API_TOKEN: null }, variables: { DEBUG: '1' } }, allowed);
    const askedAgain = await fetchUserEnvironment();
    await updateUserEnvironment({ secrets: { API_TOKEN: FAKE_VALUE } }, askedAgain);
    expect(bodies.filter((body) => body.includes(FAKE_VALUE))).toHaveLength(1);

    await updateProjectEnvironment('path_a', { secrets: { API_TOKEN: FAKE_VALUE } }, askedAgain);
    const redirectsOfValues = redirects.filter((_redirect, index) => bodies[index].includes(FAKE_VALUE));
    expect(redirectsOfValues).toEqual(['error', 'error']);
    expect(redirects[bodies.findIndex((body) => body.includes('"API_TOKEN":null'))]).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
    switchRuntimeEndpoint(original);
  }
});
