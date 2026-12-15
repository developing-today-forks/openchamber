import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CATALOG_READ_TIMEOUT_MS, TRUST_REFUSAL_BODY_MAX_BYTES, configureOpenCodeRuntimeProviders, getConfiguredSmallModelRef, getDefaultModelInfo, getSmallModelClient, listModelInfos, listProviderInfos, resetOpenCodeRuntimeProviders, getTrustRefusal } from './client.js';


// A transport that never answers: the promise settles only when the
// caller's signal aborts it, which is how the SDK's fetch behaves against
// a stalled OpenCode. Without a deadline signal from the caller this
// promise never settles and the test times out instead of passing.
const stallMethod = (calls, name) => (_input, options) => {
  calls.push({ name, options });
  return new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  });
};

const stallClient = (calls) => ({
  model: { list: stallMethod(calls, 'model.list'), default: stallMethod(calls, 'model.default') },
  provider: { list: stallMethod(calls, 'provider.list') },
  agent: { get: stallMethod(calls, 'agent.get') },
});

const shrinkDeadline = () => {
  const nativeTimeout = AbortSignal.timeout;
  const requested = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
    requested.push(milliseconds);
    // Fire in 25 ms so the test proves the deadline path without waiting
    // out the production value; the collected argument keeps it asserted.
    return nativeTimeout(25);
  });
  return requested;
};

beforeEach(() => {
  resetOpenCodeRuntimeProviders();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('small-model catalog read deadlines', () => {
  it('bounds a stalled model.list and falls back to an empty catalog', async () => {
    const requested = shrinkDeadline();
    const calls = [];
    const started = Date.now();

    await expect(listModelInfos(stallClient(calls), '/stall-dir')).resolves.toEqual([]);

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(requested).toEqual([CATALOG_READ_TIMEOUT_MS]);
    expect(calls).toHaveLength(1);
    expect(calls[0].options?.signal).toBeInstanceOf(AbortSignal);
  });

  it('bounds a stalled provider.list and falls back to an empty catalog', async () => {
    const requested = shrinkDeadline();
    const calls = [];

    await expect(listProviderInfos(stallClient(calls))).resolves.toEqual([]);

    expect(requested).toEqual([CATALOG_READ_TIMEOUT_MS]);
    expect(calls[0].options?.signal).toBeInstanceOf(AbortSignal);
  });

  it('bounds a stalled model.default and falls back to null', async () => {
    const requested = shrinkDeadline();
    const calls = [];

    await expect(getDefaultModelInfo(stallClient(calls))).resolves.toBeNull();

    expect(requested).toEqual([CATALOG_READ_TIMEOUT_MS]);
    expect(calls[0].options?.signal).toBeInstanceOf(AbortSignal);
  });

  it('bounds a stalled agent.get and falls back to null', async () => {
    const requested = shrinkDeadline();
    const calls = [];

    await expect(getConfiguredSmallModelRef(stallClient(calls))).resolves.toBeNull();

    expect(requested).toEqual([CATALOG_READ_TIMEOUT_MS]);
    expect(calls).toHaveLength(1);
    expect(calls[0].options?.signal).toBeInstanceOf(AbortSignal);
  });

  it('still returns answers from a healthy client, with the deadline attached', async () => {
    const client = {
      model: {
        list: async () => ({ data: [{ id: 'm1', providerID: 'p1' }] }),
        default: async () => ({ data: { id: 'm1' } }),
      },
      provider: { list: async () => ({ data: [{ id: 'p1' }] }) },
      agent: { get: async () => ({ data: { model: { providerID: 'p1', id: 'm1' } } }) },
    };

    await expect(listModelInfos(client, '/healthy-dir')).resolves.toEqual([{ id: 'm1', providerID: 'p1' }]);
    await expect(listProviderInfos(client)).resolves.toEqual([{ id: 'p1' }]);
    await expect(getDefaultModelInfo(client)).resolves.toEqual({ id: 'm1' });
    await expect(getConfiguredSmallModelRef(client)).resolves.toEqual({ providerID: 'p1', modelID: 'm1' });
  });
});

// ---- upstream tests ----

describe('default model boundary', () => {
  const read = (payload) => getDefaultModelInfo({ model: { default: async () => payload } });

  it('accepts an enveloped model after checking only its id', async () => {
    const model = { id: 'model', providerID: 17, settings: 'unchecked' };
    expect(await read({ data: model })).toBe(model);
  });

  it('retains the direct-response fallback', async () => {
    const model = { id: 'model', providerID: 'provider' };
    expect(await read(model)).toBe(model);
  });

  it('retains an envelope with an id when its data is null', async () => {
    const payload = { data: null, id: 'model' };
    expect(await read(payload)).toBe(payload);
  });

  it.each([null, undefined, {}, { id: 17 }, { data: { id: 17 } }])('rejects a default without a string id: %j', async (payload) => {
    expect(await read(payload)).toBeNull();
  });
});

describe('trust refusal boundary', () => {
  it('checks only the refusal code and keeps unchecked fields', () => {
    const refusal = { code: 'opencode_trust_required', message: 17, directory: null };
    expect(getTrustRefusal(refusal)).toBe(refusal);
    expect(getTrustRefusal({ cause: refusal })).toBe(refusal);
  });

  it('retains inherited refusal codes', () => {
    const refusal = Object.create({ code: 'opencode_trust_required' });
    expect(getTrustRefusal(refusal)).toBe(refusal);
  });

  it.each([null, undefined, 17, 'failed', { code: 'constructor' }])('ignores unrelated failures: %j', (error) => {
    expect(getTrustRefusal(error)).toBeNull();
  });
});

// ---- configured-fetch 403 trust-refusal parsing ----

// The configured fetch is the `fetch` handed to OpenCode.make, so the
// mock captures it and the tests below drive it directly against a
// stubbed global fetch. The factory only builds the mock object; `make`
// itself runs after this module evaluates, so the `let` binding below is
// initialized by then.
let capturedFetch = null;

vi.mock('@opencode/client', () => ({
  OpenCode: {
    make: (options) => {
      capturedFetch = options?.fetch ?? null;
      return {};
    },
  },
}));

describe('configured fetch 403 trust-refusal parsing', () => {
  const refusalResponse = (body, status = 403) => new Response(body, { status, headers: { 'content-type': 'application/json' } });

  const configuredFetch = async (stubFetch) => {
    capturedFetch = null;
    vi.stubGlobal('fetch', stubFetch);
    configureOpenCodeRuntimeProviders({
      buildOpenCodeUrl: () => 'http://127.0.0.1:8080',
      getOpenCodeAuthHeaders: () => ({}),
    });
    const client = getSmallModelClient('/some/dir');
    expect(client).not.toBeNull();
    expect(typeof capturedFetch).toBe('function');
    return capturedFetch;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    configureOpenCodeRuntimeProviders(null);
    capturedFetch = null;
  });

  it('throws a trust refusal for a small 403 refusal body', async () => {
    const fetch = await configuredFetch(async () => refusalResponse(JSON.stringify({ code: 'opencode_trust_required', directory: '/trusted/dir' })));
    await expect(fetch('http://127.0.0.1:8080/session')).rejects.toMatchObject({ code: 'opencode_trust_required', directory: '/trusted/dir', statusCode: 403 });
  });

  it('normalizes a refusal directory and tolerates unrelated JSON fields', async () => {
    const fetch = await configuredFetch(async () => refusalResponse(JSON.stringify({ code: 'opencode_trust_required', directory: '  /trusted/dir  ', extra: ['retained upstream'] })));
    await expect(fetch('http://127.0.0.1:8080/session')).rejects.toMatchObject({ code: 'opencode_trust_required', directory: '/trusted/dir', statusCode: 403 });
  });

  // Oracle: only the literal trust code and a non-empty string directory
  // activate trust handling; every other JSON payload remains SDK-owned.
  it.each([null, [], { code: 'opencode_trust_required' }, { code: 'opencode_trust_required', directory: 17 }, { code: 'opencode_trust_required', directory: '  ' }, { code: 'other', directory: '/trusted/dir' }])('keeps an invalid refusal response untouched: %j', async (value) => {
    const text = JSON.stringify(value);
    const original = refusalResponse(text);
    const fetch = await configuredFetch(async () => original);
    const response = await fetch('http://127.0.0.1:8080/session');
    expect(response).toBe(original);
    await expect(response.text()).resolves.toBe(text);
  });

  it('returns the original response untouched for an oversized 403 JSON body', async () => {
    const oversized = JSON.stringify({ code: 'opencode_trust_required', directory: '/x', pad: 'x'.repeat(TRUST_REFUSAL_BODY_MAX_BYTES) });
    expect(oversized.length).toBeGreaterThan(TRUST_REFUSAL_BODY_MAX_BYTES);
    const fetch = await configuredFetch(async () => refusalResponse(oversized));
    const response = await fetch('http://127.0.0.1:8080/session');
    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe(oversized);
  });

  it('returns the original response untouched for a malformed 403 body', async () => {
    const fetch = await configuredFetch(async () => refusalResponse('{not json'));
    const response = await fetch('http://127.0.0.1:8080/session');
    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe('{not json');
  });

  it('returns the original response untouched for a small non-refusal 403 body', async () => {
    const fetch = await configuredFetch(async () => refusalResponse(JSON.stringify({ error: 'forbidden' })));
    const response = await fetch('http://127.0.0.1:8080/session');
    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe(JSON.stringify({ error: 'forbidden' }));
  });
});
