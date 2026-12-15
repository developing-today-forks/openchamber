import { create } from 'zustand';
import { z } from 'zod';
import { isVSCodeRuntime } from '@/lib/desktop';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { getRuntimeUrlResolver } from '@/lib/runtime-url';
import { afterDelay } from '@/lib/timing/afterDelay';
import { withAbortDeadline } from '@/lib/timing/withAbortDeadline';

/**
 * Whether the server reports OpenCode's database as broken (`openCodeDatabase`
 * on /health, `packages/web/server/lib/opencode/database-health.ts`). The
 * event stream stays connected while the database fails, so the connection
 * watch never looks at /health then; this watch reads it on its own schedule
 * and the banner stays up until the server reports the database readable again.
 */

const POLL_MS = 30_000;
const READ_TIMEOUT_MS = 4_000;

const failingSchema = z.object({
  openCodeDatabase: z.object({
    state: z.literal('failing'),
    since: z.string().optional().catch(undefined),
    reason: z.string().optional().catch(undefined),
  }),
});

type OpenCodeDatabaseFailure = { since: string | null; reason: string | null };

export const readOpenCodeDatabaseFailure = (health: unknown): OpenCodeDatabaseFailure | null => {
  const parsed = failingSchema.safeParse(health);
  if (!parsed.success) return null;
  return { since: parsed.data.openCodeDatabase.since ?? null, reason: parsed.data.openCodeDatabase.reason ?? null };
};

export const useOpenCodeDatabaseStore = create<{ failure: OpenCodeDatabaseFailure | null }>()(() => ({ failure: null }));

type DatabaseRead = { read: false } | { read: true; failure: OpenCodeDatabaseFailure | null };

const readDatabaseHealth = async (url: string): Promise<DatabaseRead> => {
  try {
    const response = await withAbortDeadline(READ_TIMEOUT_MS, (signal) => runtimeFetch(url, { signal }));
    if (!response.ok) return { read: false };
    return { read: true, failure: readOpenCodeDatabaseFailure(await response.json()) };
  } catch {
    return { read: false };
  }
};

export const startOpenCodeDatabaseWatch = (): (() => void) => {
  if (isVSCodeRuntime()) return () => {};
  let cancelPending: (() => void) | null = null;
  let generation = 0;

  const check = async () => {
    cancelPending = null;
    const started = generation;
    const runtimeKey = getRuntimeKey();
    const url = getRuntimeUrlResolver().health();
    const health: DatabaseRead = url ? await readDatabaseHealth(url) : { read: false };
    if (started !== generation || runtimeKey !== getRuntimeKey()) return;
    // An unanswered read is the connection watch's business; keep what was last known.
    if (health.read) useOpenCodeDatabaseStore.setState({ failure: health.failure });
    cancelPending = afterDelay(POLL_MS, () => void check());
  };

  const restart = () => {
    generation += 1;
    cancelPending?.();
    useOpenCodeDatabaseStore.setState({ failure: null });
    void check();
  };

  void check();
  const stopRuntime = subscribeRuntimeEndpointChanged(restart);
  return () => {
    generation += 1;
    cancelPending?.();
    stopRuntime();
  };
};
