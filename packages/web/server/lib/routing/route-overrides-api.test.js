import { describe, expect, it, vi } from 'vitest';

import {
  createRouteOverridesClient,
  ROUTE_OVERRIDES_ERROR_MAX_BYTES,
  ROUTE_OVERRIDES_RESPONSE_MAX_BYTES,
} from './route-overrides-api.js';

const jsonResponse = (status, body) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
  });

const entry = (over) => ({
  id: 'a',
  action: 'avoid',
  providers: ['x'],
  models: [],
  routes: [],
  fixed: true,
  until: 9,
  text: '',
  source: 'user',
  createdAt: 1,
  ...over,
});

const makeClient = (fetchImpl) =>
  createRouteOverridesClient({
    buildOpenCodeUrl: (pathname) => `http://opencode.test${pathname}`,
    getOpenCodeAuthHeaders: () => ({ authorization: 'Bearer test' }),
    fetchImpl,
  });

describe('route overrides API client', () => {
  it('lists overrides through GET /api/route/overrides', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { data: [entry({})] }));
    const client = makeClient(fetchImpl);
    await expect(client.list()).resolves.toHaveLength(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe('http://opencode.test/api/route/overrides');
    expect(init.headers.authorization).toBe('Bearer test');
  });

  it('posts each override with summary and origin and returns the list the server answers with', async () => {
    const posted = entry({
      id: 'i1',
      providers: ['anthropic'],
      source: 'interpreter',
      text: 'stop using anthropic',
      summary: 'Avoid anthropic for the day',
      origin: { key: 'claude', option: 'Anthropic provider only' },
    });
    const fetchImpl = vi.fn(async () => jsonResponse(200, { data: [posted] }));
    const client = makeClient(fetchImpl);
    await expect(client.add([posted])).resolves.toEqual([posted]);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe('http://opencode.test/api/route/overrides');
    expect(init.method).toBe('POST');
    expect(init.headers['content-type']).toBe('application/json');
    expect(JSON.parse(init.body)).toMatchObject({
      summary: 'Avoid anthropic for the day',
      origin: { key: 'claude', option: 'Anthropic provider only' },
    });
  });

  it('removes by id, skipping the DELETE when the id is not present', async () => {
    const fetchImpl = vi.fn(async (_url, init) =>
      init?.method === 'DELETE' ? new Response(null, { status: 204 }) : jsonResponse(200, { data: [] }),
    );
    const client = makeClient(fetchImpl);
    await expect(client.remove('missing')).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('surfaces the server rejection message for a malformed override', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(400, { error: 'Route override is malformed and was not stored: x' }));
    const client = makeClient(fetchImpl);
    await expect(client.add([entry({ id: 'x' })])).rejects.toMatchObject({
      code: 'route-api',
      status: 400,
      message: 'Route override is malformed and was not stored: x',
    });
  });

  it('rejects a successful response that does not match the override contract', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { data: [{ id: 'incomplete' }] }));
    const client = makeClient(fetchImpl);
    await expect(client.list()).rejects.toMatchObject({
      code: 'route-api',
      status: 502,
      message: 'OpenCode route overrides answered with an invalid payload',
    });
  });

  it('rejects a streamed success body past the cap and cancels the stream instead of parsing it whole', async () => {
    let cancelled = false;
    const chunk = new TextEncoder().encode('x'.repeat(1024 * 1024));
    const stream = new ReadableStream({
      pull(controller) {
        for (let index = 0; index < 8; index += 1) controller.enqueue(chunk);
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = vi.fn(async () => new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = makeClient(fetchImpl);
    await expect(client.list()).rejects.toMatchObject({
      code: 'route-api',
      status: 502,
      message: 'OpenCode route overrides answered with an invalid payload',
    });
    expect(cancelled).toBe(true);
    expect(ROUTE_OVERRIDES_RESPONSE_MAX_BYTES).toBeLessThan(8 * 1024 * 1024);
  });

  it('falls back to the HTTP message when an error body streams past the error cap', async () => {
    const body = JSON.stringify({ error: 'x'.repeat(ROUTE_OVERRIDES_ERROR_MAX_BYTES + 1024) });
    const fetchImpl = vi.fn(async () => new Response(body, { status: 400, headers: { 'content-type': 'application/json' } }));
    const client = makeClient(fetchImpl);
    await expect(client.list()).rejects.toMatchObject({
      code: 'route-api',
      status: 400,
      message: 'OpenCode route overrides failed with HTTP 400',
    });
  });

  it('reports an unreachable server as code unreachable', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    const client = makeClient(fetchImpl);
    await expect(client.list()).rejects.toMatchObject({ code: 'unreachable' });
  });
});
