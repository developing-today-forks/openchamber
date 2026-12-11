import { describe, expect, it } from 'vitest';

import { createHookRelayClient, HookRelayError } from './relay-client.js';

const signer = { serverId: 'server', pk: 'pk', bodyHash: () => 'hash', sign: (message) => message };

describe('hook relay client', () => {
  it('never signs two calls with the same timestamp, so the relay takes every sync', async () => {
    const sent = [];
    const client = createHookRelayClient({
      getSigner: async () => signer,
      now: () => 1_000,
      fetchImpl: async (_url, init) => {
        sent.push(Number(init.headers['x-openchamber-ts']));
        return new Response(JSON.stringify({ pending: {}, dropped: {}, events: [] }), { status: 200 });
      },
    });
    const encKey = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' };
    await client.sync('https://relay.example', encKey, []);
    await client.collect('https://relay.example', {});
    await client.sync('https://relay.example', encKey, []);
    expect(sent).toEqual([1_000, 1_001, 1_002]);
  });

  it('follows a clock set back instead of signing ahead of it', async () => {
    const times = [10_000, 2_000];
    const sent = [];
    const client = createHookRelayClient({
      getSigner: async () => signer,
      now: () => times.shift(),
      fetchImpl: async (_url, init) => {
        sent.push(Number(init.headers['x-openchamber-ts']));
        return new Response(JSON.stringify({ pending: {}, dropped: {} }), { status: 200 });
      },
    });
    const encKey = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' };
    await client.sync('https://relay.example', encKey, []);
    await client.sync('https://relay.example', encKey, []);
    expect(sent).toEqual([10_000, 2_000]);
  });

  it('rejects an oversized successful response from its declared length without reading it', async () => {
    let pulls = 0;
    const stream = new ReadableStream({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
      },
    }, { highWaterMark: 0 });
    const client = createHookRelayClient({
      getSigner: async () => signer,
      fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-length': String(17 * 1024 * 1024) } }),
    });
    await expect(client.sync('https://relay.example', { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }, [])).rejects.toBeInstanceOf(HookRelayError);
    expect(pulls).toBe(0);
  });

  it('cancels an oversized streamed response instead of buffering it whole', async () => {
    let pulls = 0;
    const stream = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls > 32) { controller.close(); return; }
        controller.enqueue(new Uint8Array(1024 * 1024).fill(120));
      },
    });
    const client = createHookRelayClient({
      getSigner: async () => signer,
      fetchImpl: async () => new Response(stream, { status: 200 }),
    });
    await expect(client.collect('https://relay.example', {})).rejects.toBeInstanceOf(HookRelayError);
    expect(pulls).toBeLessThan(32);
  });

  it('bounds non-2xx error bodies before buffering them', async () => {
    let pulls = 0;
    const stream = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls > 8) { controller.close(); return; }
        controller.enqueue(new TextEncoder().encode('e'.repeat(512)));
      },
    });
    const client = createHookRelayClient({
      getSigner: async () => signer,
      fetchImpl: async () => new Response(stream, { status: 502 }),
    });
    const error = await client.sync('https://relay.example', { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }, []).catch((caught) => caught);
    expect(error).toBeInstanceOf(HookRelayError);
    expect(error.status).toBe(502);
    expect(error.message).toBe('The relay answered 502');
    expect(pulls).toBeLessThan(8);
  });

  it('keeps in-limit sync, collect, and ack responses working', async () => {
    const client = createHookRelayClient({
      getSigner: async () => signer,
      fetchImpl: async (url) => {
        if (url.pathname.endsWith('/h/collect')) {
          return new Response(JSON.stringify({ events: [{ id: 'e1', hookId: 'h1', receivedAt: 1, blob: 'AAAA' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ pending: { h1: 2 }, dropped: {} }), { status: 200 });
      },
    });
    const encKey = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' };
    await expect(client.sync('https://relay.example', encKey, [])).resolves.toEqual({ pending: { h1: 2 }, dropped: {} });
    await expect(client.collect('https://relay.example', {})).resolves.toEqual([{ id: 'e1', hookId: 'h1', receivedAt: 1, blob: 'AAAA' }]);
    await expect(client.ack('https://relay.example', ['e1'])).resolves.toBeUndefined();
  });
});
