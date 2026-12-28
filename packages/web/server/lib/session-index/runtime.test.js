import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSessionIndexRuntime, SESSION_DETAIL_MAX_BYTES, SESSION_LIST_MAX_BYTES } from './runtime.js';

const record = (id, title = 't') => ({ id, title, directory: '/repo', time: { created: 1, updated: 2 } });

// A streamed body with no declared length, so only the streaming cap can
// stop it; `cancelled` flips when the reader refuses the rest.
const streamed = (chunks) => {
  const state = { cancelled: false };
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
    cancel() { state.cancelled = true; },
  });
  return { state, response: { status: 200, ok: true, headers: new Headers(), body } };
};

const jsonResponse = (value) => streamed([JSON.stringify(value)]).response;

const setup = (handler, options = {}) => {
  let statusCallback;
  vi.stubGlobal('fetch', vi.fn(async (url) => handler(String(url))));
  const runtime = createSessionIndexRuntime({
    buildOpenCodeUrl: (route) => `http://opencode${route}`,
    getOpenCodeAuthHeaders: () => ({}),
    globalEventHub: { subscribeStatus: (callback) => { statusCallback = callback; } },
    readArchiveOverlay: async () => null,
    hiddenSessions: { add: () => {}, has: () => false },
    ...options,
  });
  return { runtime, connect: () => statusCallback({ type: 'connect' }) };
};

const waitFor = async (predicate) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition never held');
};

afterEach(() => vi.unstubAllGlobals());

describe('session-index bounded OpenCode reads (#3253)', () => {
  it('indexes an ordinary page and a page exactly at the cap', async () => {
    const atCap = JSON.stringify({ data: [record('s1', '')] });
    const padded = JSON.stringify({ data: [record('s1', 'x'.repeat(SESSION_LIST_MAX_BYTES - atCap.length))] });
    expect(padded.length).toBe(SESSION_LIST_MAX_BYTES);
    const { runtime, connect } = setup(() => streamed([padded]).response);
    connect();
    await waitFor(() => runtime.index.state() === 'ready');
    expect(runtime.index.get('s1')).not.toBeNull();
  });

  it('cancels an over-cap streamed page instead of indexing it', async () => {
    const chunk = 'x'.repeat(1024 * 1024);
    const chunks = Array.from({ length: SESSION_LIST_MAX_BYTES / chunk.length + 2 }, () => chunk);
    const { state, response } = streamed(chunks);
    const { runtime, connect } = setup(() => response);
    connect();
    await waitFor(() => runtime.index.state() === 'stale');
    expect(state.cancelled).toBe(true);
    expect([...runtime.index.entries()]).toEqual([]);
  });

  it('an over-cap detail refresh goes stale and keeps the old entry; 404 removes it', async () => {
    let detail = null;
    const { runtime, connect } = setup((url) => (url.includes('/api/session?')
      ? jsonResponse({ data: [record('s1')] })
      : detail()));
    connect();
    await waitFor(() => runtime.index.state() === 'ready');

    const chunk = 'y'.repeat(1024 * 1024);
    const over = streamed(Array.from({ length: SESSION_DETAIL_MAX_BYTES / chunk.length + 2 }, () => chunk));
    detail = () => over.response;
    runtime.noteArchiveChange('s1');
    await waitFor(() => runtime.index.state() === 'stale');
    expect(over.state.cancelled).toBe(true);
    expect(runtime.index.get('s1')).not.toBeNull();
  });

  it('a 404 detail refresh maps to an absent session', async () => {
    let detail = null;
    const { runtime, connect } = setup((url) => (url.includes('/api/session?')
      ? jsonResponse({ data: [record('s1')] })
      : detail()));
    connect();
    await waitFor(() => runtime.index.state() === 'ready');
    detail = () => ({ status: 404, ok: false, headers: new Headers(), body: null });
    runtime.noteArchiveChange('s1');
    await waitFor(() => runtime.index.get('s1') === null);
  });

  it('reports each session-list read, with OpenCode\'s own error text when it fails', async () => {
    const reports = [];
    let failing = true;
    const { runtime, connect } = setup(() => (failing
      ? { status: 400, ok: false, headers: new Headers(), body: streamed(['{"name":"UnknownError","data":{"message":"database disk image is malformed"}}']).response.body }
      : jsonResponse({ data: [record('s1')] })), { reportSessionList: (result) => reports.push(result) });
    connect();
    await waitFor(() => runtime.index.state() === 'stale');
    expect(reports[0]).toEqual({ ok: false, detail: expect.stringContaining('answered 400: {"name":"UnknownError","data":{"message":"database disk image is malformed"}}') });
    failing = false;
    await waitFor(() => runtime.index.state() === 'ready');
    expect(reports.at(-1)).toEqual({ ok: true });
  });

  it('asks OpenCode for at most 200 sessions per page, on every page', async () => {
    const urls = [];
    const { runtime, connect } = setup((url) => {
      urls.push(url);
      return url.includes('cursor=') ? jsonResponse({ data: [record('s2')] }) : jsonResponse({ data: [record('s1')], cursor: { next: 'c1' } });
    });
    connect();
    await waitFor(() => runtime.index.state() === 'ready');
    const listUrls = urls.filter((url) => url.startsWith('http://opencode/api/session?'));
    expect(listUrls).toEqual(['http://opencode/api/session?limit=200', 'http://opencode/api/session?limit=200&cursor=c1']);
  });

  it('does not report a rejected session-list request as a database failure', async () => {
    const reports = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { runtime, connect } = setup(() => ({
      status: 400,
      ok: false,
      headers: new Headers(),
      body: streamed(['{"_tag":"InvalidRequestError","message":"Expected a value less than or equal to 200\\n  at [\\"limit\\"]","kind":"Query"}']).response.body,
    }), { reportSessionList: (result) => reports.push(result) });
    connect();
    await waitFor(() => runtime.index.state() === 'stale');
    expect(reports).toEqual([]);
    warn.mockRestore();
  });

  it('still reports a server error from the session list', async () => {
    const reports = [];
    const { runtime, connect } = setup(() => ({ status: 500, ok: false, headers: new Headers(), body: streamed(['boom']).response.body }), { reportSessionList: (result) => reports.push(result) });
    connect();
    await waitFor(() => runtime.index.state() === 'stale');
    expect(reports[0]).toEqual({ ok: false, detail: expect.stringContaining('answered 500') });
  });
});
