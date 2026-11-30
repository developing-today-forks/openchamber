import { describe, expect, it, vi } from 'vitest';
import { fetchQuotaPools, resolveRoutePools } from './pools.js';

const catalogue = [
  { id: 'deepseek', name: 'DeepSeek', aliases: [], disabled: false },
  { id: 'opencode-go', name: 'OpenCode Go', aliases: [], disabled: false },
  { id: 'antigravity', name: 'Antigravity', aliases: [], disabled: false },
  { id: 'codex', name: 'Codex', aliases: ['openai', 'chatgpt'], disabled: false },
];

// The route graph in miniature: tiers seat plans, plans seat provider
// leaves, a facade provider's model seats the underlying provider, and
// the specialist class fallback points back at workhorse (a cycle).
const mergedConfig = {
  provider: {
    'opencode-route': {
      models: {
        workhorse: {
          name: 'Workhorse',
          targets: ['opencode-route/deepseek-flash-plan', 'opencode-route/specialist'],
        },
        specialist: {
          name: 'Specialist',
          targets: ['opencode-route/sonnet-plan', 'opencode-route/workhorse'],
        },
        'deepseek-flash-plan': {
          targets: [
            { model: 'deepseek/deepseek-v4-flash#high' },
            { model: 'opencode-go-plans/deepseek-v4.1-flash#low' },
          ],
        },
        'sonnet-plan': {
          targets: [{ model: 'antigravity/claude-sonnet-4.5' }, { model: 'openai/gpt-5.6-sol#xhigh' }],
        },
      },
    },
    'opencode-go-plans': {
      models: {
        'deepseek-v4.1-flash': {
          targets: [{ model: 'opencode-go/deepseek-v4.1-flash' }],
        },
      },
    },
  },
};

describe('resolveRoutePools', () => {
  it('resolves tiers through plans to the leaf providers they bill, across a fallback cycle', () => {
    const pools = resolveRoutePools(mergedConfig, catalogue);
    const workhorse = pools.find((pool) => pool.poolId === 'opencode-route/workhorse');

    expect(workhorse).toBeDefined();
    expect(workhorse.memberProviderIds).toEqual(['deepseek', 'opencode-go', 'antigravity', 'codex']);
    expect(workhorse.unresolvedProviders).toEqual([]);
  });

  it('resolves a leaf provider through a catalogue alias and records an unresolved leaf', () => {
    const pools = resolveRoutePools({
      provider: {
        'opencode-route': {
          models: {
            summit: { targets: ['opencode-route/sol-plan'] },
            'sol-plan': { targets: [{ model: 'openai/gpt-5.6-sol#xhigh' }, { model: 'mystery/model-1' }] },
          },
        },
      },
    }, catalogue);
    const summit = pools.find((pool) => pool.poolId === 'opencode-route/summit');

    expect(summit.memberProviderIds).toEqual(['codex']);
    expect(summit.unresolvedProviders).toEqual(['mystery']);
  });

  it('answers no pools for a config without route models', () => {
    expect(resolveRoutePools({}, catalogue)).toEqual([]);
    expect(resolveRoutePools(null, catalogue)).toEqual([]);
  });
});

const quotaResult = (overrides = {}) => ({
  providerId: 'deepseek',
  providerName: 'DeepSeek',
  ok: true,
  configured: true,
  usage: { windows: { monthly: { usedPercent: 40, resetAt: 1000 } } },
  fetchedAt: 1,
  ...overrides,
});

describe('fetchQuotaPools', () => {
  const deps = (overrides = {}) => ({
    readLayers: () => ({ mergedConfig }),
    listCatalogue: () => catalogue,
    listConfigured: async () => ['deepseek', 'opencode-go'],
    fetchInstances: vi.fn(async (id) => [quotaResult({ providerId: id })]),
    now: () => 999,
    ...overrides,
  });

  it('fetches only configured members and reports the binding window across the pool', async () => {
    const fetchInstances = vi.fn(async (id) => [quotaResult({
      providerId: id,
      usage: {
        windows: id === 'opencode-go'
          ? { weekly: { usedPercent: 87, resetAt: 2000 } }
          : { monthly: { usedPercent: 40, resetAt: 1000 } },
      },
    })]);
    const { pools, fetchedAt } = await fetchQuotaPools(deps({ fetchInstances }));

    expect(fetchedAt).toBe(999);
    expect(fetchInstances.mock.calls.map(([id]) => id).sort()).toEqual(['deepseek', 'opencode-go']);

    const workhorse = pools.find((pool) => pool.poolId === 'opencode-route/workhorse');
    expect(workhorse.configured).toBe(true);
    expect(workhorse.exhausted).toBe(false);
    expect(workhorse.bindingWindow).toMatchObject({ providerId: 'opencode-go', window: 'weekly', usedPercent: 87, resetAt: 2000 });
    const antigravity = workhorse.members.find((member) => member.providerId === 'antigravity');
    expect(antigravity).toMatchObject({ configured: false, results: null });
  });

  it('marks a pool exhausted only when every configured member is full', async () => {
    const fetchInstances = vi.fn(async (id) => [quotaResult({
      providerId: id,
      usage: { windows: { weekly: { usedPercent: 100, resetAt: 2000 } } },
    })]);
    const { pools } = await fetchQuotaPools(deps({ fetchInstances }));
    const workhorse = pools.find((pool) => pool.poolId === 'opencode-route/workhorse');

    expect(workhorse.exhausted).toBe(true);
    expect(workhorse.bindingWindow).toMatchObject({ usedPercent: 100 });
  });

  it('never calls a member with no window data exhausted', async () => {
    const fetchInstances = vi.fn(async (id) => [quotaResult({ providerId: id, usage: { windows: {} } })]);
    const { pools } = await fetchQuotaPools(deps({ fetchInstances }));
    const workhorse = pools.find((pool) => pool.poolId === 'opencode-route/workhorse');

    expect(workhorse.exhausted).toBe(false);
    expect(workhorse.bindingWindow).toBeNull();
  });

  // #3104: exhaustion is per credential first — one full credential must not
  // close a member whose other credential still has headroom.
  it('does not count a member exhausted while one of its credentials still has headroom', async () => {
    const fetchInstances = vi.fn(async (id) => [
      quotaResult({
        providerId: id,
        credentialId: 'cred-full',
        usage: { windows: { monthly: { usedPercent: 100, resetAt: 1000 } } },
      }),
      quotaResult({
        providerId: id,
        credentialId: 'cred-open',
        usage: { windows: { monthly: { usedPercent: 20, resetAt: 1000 } } },
      }),
    ]);
    const { pools } = await fetchQuotaPools(deps({ fetchInstances }));
    const workhorse = pools.find((pool) => pool.poolId === 'opencode-route/workhorse');

    expect(workhorse.exhausted).toBe(false);
    // The pool's binding window is the operative (least-full) credential's,
    // not the full one's.
    expect(workhorse.bindingWindow).toMatchObject({
      providerId: 'deepseek', window: 'monthly', usedPercent: 20, credentialId: 'cred-open',
    });
  });

  it('counts a member exhausted when every one of its credentials is full', async () => {
    const fetchInstances = vi.fn(async (id) => [
      quotaResult({
        providerId: id,
        credentialId: 'cred-a',
        usage: { windows: { monthly: { usedPercent: 100, resetAt: 1000 } } },
      }),
      quotaResult({
        providerId: id,
        credentialId: 'cred-b',
        usage: { windows: { weekly: { usedPercent: 100, resetAt: 2000 }, monthly: { usedPercent: 100, resetAt: 1000 } } },
      }),
    ]);
    const { pools } = await fetchQuotaPools(deps({ fetchInstances }));
    const workhorse = pools.find((pool) => pool.poolId === 'opencode-route/workhorse');

    expect(workhorse.exhausted).toBe(true);
    expect(workhorse.bindingWindow).toMatchObject({ usedPercent: 100 });
  });
});
