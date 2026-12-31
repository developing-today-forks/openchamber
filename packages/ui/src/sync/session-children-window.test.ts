import { describe, expect, spyOn, test } from 'bun:test';

import { opencodeClient } from '@/lib/opencode/client';
import { SESSION_LIST_MAX_LIMIT } from '@/lib/opencode/sessionListLimit';
import { learnChildSessionsWindow } from '@/stores/childSessionsWindow';
import { holdEveryChild } from './session-children-window';

describe('windowed child sessions', () => {
  // OpenCode's session.list rejects a limit above 200 with a 400.
  test('reading every child asks for no more sessions a page than OpenCode accepts', async () => {
    const limits: (number | undefined)[] = [];
    spyOn(opencodeClient, 'supportsSessionWindow').mockResolvedValue(true);
    spyOn(opencodeClient, 'listSessionsPage').mockImplementation(async (options) => {
      limits.push(options?.limit);
      return { sessions: [], cursor: {} };
    });
    spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
      async () => new Response(JSON.stringify({ children: {} }), { headers: { 'content-type': 'application/json' } }),
      { preconnect: () => {} },
    ));

    await learnChildSessionsWindow();
    const release = await holdEveryChild();

    expect(release).not.toBeNull();
    expect(limits).toEqual([SESSION_LIST_MAX_LIMIT]);
    release?.();
  });
});
