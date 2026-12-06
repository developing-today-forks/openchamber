import { z } from 'zod';

import { readBoundedResponseJson, readBoundedResponseText } from '../../shared/response-body.js';
import type { ShareSigner } from '../../share-pages/relay-client.js';
import type { RelayPublicJwk } from '../../relay/key-store.js';

const REQUEST_TIMEOUT_MS = 30_000;

// A misbehaving or compromised relay must not make this server buffer an
// unbounded answer: successful bodies are read under the same caps the
// share-page relay client uses (#2634), and error detail is bounded before
// buffering, not after (#3202).
const RELAY_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const RELAY_ERROR_DETAIL_MAX_BYTES = 1_024;

const syncSchema = z.object({ pending: z.record(z.string(), z.number()).catch({}), dropped: z.record(z.string(), z.number()).catch({}) });
const collectSchema = z.object({
  events: z.array(z.object({ id: z.string(), hookId: z.string(), receivedAt: z.number(), blob: z.string() })).catch([]),
});

export class HookRelayError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'HookRelayError';
    this.status = status;
  }
}

export const createHookRelayClient = ({ getSigner, fetchImpl = (...args) => fetch(...args), now = Date.now }: {
  getSigner: () => Promise<ShareSigner>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}) => {
  let lastTs = 0;
  const nextTs = () => {
    const current = now();
    lastTs = current <= lastTs && lastTs - current < 1000 ? lastTs + 1 : current;
    return lastTs;
  };

  const call = async (base: string, path: string, body: Buffer<ArrayBuffer>) => {
    const signer = await getSigner();
    const url = new URL(`${base}${path}`);
    const ts = nextTs();
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openchamber-ts': String(ts),
        'x-openchamber-sig': signer.sign(`${ts}.hook.${signer.serverId}.POST.${url.pathname}.${signer.bodyHash(body)}`),
        'x-openchamber-pk': signer.pk,
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const bounded = await readBoundedResponseText(response, RELAY_ERROR_DETAIL_MAX_BYTES).catch(() => ({ tooLarge: true as const }));
      const detail = bounded.tooLarge ? '' : bounded.text.slice(0, 200);
      throw new HookRelayError(`The relay answered ${response.status}${detail ? `: ${detail}` : ''}`, response.status);
    }
    const result = await readBoundedResponseJson(response, RELAY_RESPONSE_MAX_BYTES);
    if (result === null) throw new HookRelayError(`The relay answered ${response.status} without a valid response`, response.status);
    return result;
  };

  return {
    serverId: async () => (await getSigner()).serverId,
    sync: async (base: string, encKey: RelayPublicJwk, hooks: Array<{ id: string; accepting: boolean }>) =>
      syncSchema.parse(await call(base, '/h/sync', Buffer.from(JSON.stringify({ encKey: { kty: encKey.kty, crv: encKey.crv, x: encKey.x, y: encKey.y }, hooks })))),
    collect: async (base: string, want: Record<string, number>) => collectSchema.parse(await call(base, '/h/collect', Buffer.from(JSON.stringify({ want })))).events,
    ack: async (base: string, ids: string[]) => { await call(base, '/h/ack', Buffer.from(JSON.stringify({ ids }))); },
  };
};

export type HookRelayClient = ReturnType<typeof createHookRelayClient>;
