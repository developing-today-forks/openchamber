import { afterEach, describe, expect, it, vi } from 'vitest';

import { QUOTA_RESPONSE_MAX_BYTES } from '../utils/response-body.js';
import { codexAccountMarkerOf } from '../utils/account-marker.js';

vi.mock('../../opencode/auth.js', () => ({
  readOpenCodeCredentials: async () => ({
    openai: { access: 'test-token', accountId: 'account' },
    anthropic: { type: 'oauth', access: 'claude-token', refresh: 'refresh', expires: Date.now() + 3_600_000 },
  }),
}));

const { claimCodexLimitReset } = await import('./codex-limit-reset-claim.js');
const { listClaudeLimitResets, resetClaudeLimitResetClaims } = await import('./claude/limit-reset-claim.js');

// Valid JSON that only the byte cap can refuse.
const overCap = (body) => new Response(`${JSON.stringify(body)}${' '.repeat(QUOTA_RESPONSE_MAX_BYTES)}`);

afterEach(() => {
  vi.unstubAllGlobals();
  resetClaudeLimitResetClaims();
});

describe('limit reset reads are byte capped', () => {
  it('does not confirm a Codex reset from an over-cap answer', async () => {
    vi.stubGlobal('fetch', async (_url, init) => (init.method === 'POST' ? overCap({ code: 'reset' }) : Response.json({})));
    const account = codexAccountMarkerOf({ accessToken: 'test-token', accountId: 'account' });

    await expect(claimCodexLimitReset(account)).rejects.toMatchObject({ code: 'RESET_UNCONFIRMED' });
  });

  it('refuses an over-cap Claude reset list', async () => {
    vi.stubGlobal('fetch', async () => overCap({}));

    await expect(listClaudeLimitResets()).rejects.toThrow(/too large|exceed/i);
  });
});
