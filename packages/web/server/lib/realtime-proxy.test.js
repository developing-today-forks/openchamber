import { afterEach, describe, expect, it } from 'bun:test';
import express from 'express';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';

import { REALTIME_PROXY_UPSTREAM_WS_MAX_PAYLOAD_BYTES, REALTIME_PROXY_WS_MAX_PAYLOAD_BYTES, attachRealtimeProxy, buildRealtimeProxySseUrl, buildRealtimeProxyWsUrl } from './realtime-proxy.js';
import { createUiAuth } from './ui-auth/ui-auth.js';

const servers = [];

const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
  return `http://127.0.0.1:${address.port}`;
};

const closeServer = async (server) => {
  await new Promise((resolve) => server.close(() => resolve()));
};

const startProxyServer = async ({ apiBaseUrl, authToken = 'ui-token', originAllowed = true, requestHeaders = { 'X-Proxy-Auth': 'secret' }, runtimeConfig, proxyOptions = {} } = {}) => {
  const app = express();
  const server = http.createServer(app);
  const runtime = attachRealtimeProxy({
    app,
    server,
    ...proxyOptions,
    getDesktopRuntimeConfig: () => runtimeConfig || ({
      apiBaseUrl,
      requestHeaders,
    }),
    getUiAuthController: () => ({
      ensureSessionToken: async () => authToken,
    }),
    isRequestOriginAllowed: async () => originAllowed,
  });
  const origin = await listen(server);
  return { origin, runtime };
};

const startProxyServerWithAuthController = async ({ apiBaseUrl, uiAuthController, originAllowed = true } = {}) => {
  const app = express();
  const server = http.createServer(app);
  const runtime = attachRealtimeProxy({
    app,
    server,
    getDesktopRuntimeConfig: () => ({
      apiBaseUrl,
      requestHeaders: { 'X-Proxy-Auth': 'secret' },
    }),
    getUiAuthController: () => uiAuthController,
    isRequestOriginAllowed: async () => originAllowed,
  });
  const origin = await listen(server);
  return { origin, runtime };
};

const startSseUpstream = async ({ path = '/api/global/event' } = {}) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    if (new URL(req.url || '/', 'http://127.0.0.1').pathname !== path) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
    });
    res.write('data: first\n\n');
    res.end('data: second\n\n');
  });
  const origin = await listen(server);
  return { origin, requests };
};

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    await closeServer(server);
  }
});

describe('realtime proxy URL builders', () => {
  it('builds local SSE proxy URLs with target URL encoded as query data', () => {
    const url = new URL(buildRealtimeProxySseUrl('http://127.0.0.1:57123', 'https://remote.example/api/global/event?x=1'));

    expect(url.origin).toBe('http://127.0.0.1:57123');
    expect(url.pathname).toBe('/api/openchamber/realtime-proxy/sse');
    expect(url.searchParams.get('url')).toBe('https://remote.example/api/global/event?x=1');
  });

  it('builds local WebSocket proxy URLs with ws protocol', () => {
    const url = new URL(buildRealtimeProxyWsUrl('https://127.0.0.1:57123', 'wss://remote.example/api/global/event/ws'));

    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe('127.0.0.1:57123');
    expect(url.pathname).toBe('/api/openchamber/realtime-proxy/ws');
    expect(url.searchParams.get('url')).toBe('wss://remote.example/api/global/event/ws');
  });
});

describe('realtime proxy', () => {
  it('reads the unchecked runtime URL once before validating it', async () => {
    const upstream = await startSseUpstream();
    let reads = 0;
    const { origin, runtime } = await startProxyServer({
      runtimeConfig: {
        get apiBaseUrl() {
          reads += 1;
          return reads === 1 ? upstream.origin : '';
        },
        requestHeaders: { 'X-Proxy-Auth': 'secret' },
      },
    });
    try {
      const response = await fetch(buildRealtimeProxySseUrl(origin, `${upstream.origin}/api/global/event`));
      expect(response.status).toBe(200);
      await response.text();
      expect(reads).toBe(1);
    } finally {
      runtime.stop();
    }
  });

  it('keeps runtime header validation for unchecked values and forbidden headers', async () => {
    const upstream = await startSseUpstream();
    const { origin, runtime } = await startProxyServer({
      apiBaseUrl: upstream.origin,
      requestHeaders: {
        'X-Safe': ' trimmed ',
        Authorization: 'discarded',
        'X-Number': 42,
        'X-Lines': 'first\r\nsecond',
        'Bad:Name': 'discarded',
      },
    });
    try {
      const response = await fetch(buildRealtimeProxySseUrl(origin, `${upstream.origin}/api/global/event`));
      expect(response.status).toBe(200);
      await response.text();
      expect(upstream.requests[0].headers['x-safe']).toBe('trimmed');
      for (const name of ['authorization', 'x-number', 'x-lines', 'bad:name']) {
        expect(upstream.requests[0].headers[name]).toBeUndefined();
      }
    } finally {
      runtime.stop();
    }
  });

  it('retains enumerable string headers from arrays', async () => {
    const upstream = await startSseUpstream();
    const { origin, runtime } = await startProxyServer({
      apiBaseUrl: upstream.origin,
      requestHeaders: [' array-value '],
    });
    try {
      const response = await fetch(buildRealtimeProxySseUrl(origin, `${upstream.origin}/api/global/event`));
      expect(response.status).toBe(200);
      await response.text();
      expect(upstream.requests[0].headers['0']).toBe('array-value');
    } finally {
      runtime.stop();
    }
  });

  it('streams SSE chunks and forwards safe SSE headers with configured runtime headers', async () => {
    const upstream = await startSseUpstream();
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstream.origin });

    try {
      const response = await fetch(buildRealtimeProxySseUrl(origin, `${upstream.origin}/api/global/event`), {
        headers: {
          Accept: 'text/event-stream',
          'Last-Event-ID': 'evt-42',
          Origin: 'openchamber-ui://app',
        },
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('data: first\n\ndata: second\n\n');
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0].headers.accept).toBe('text/event-stream');
      expect(upstream.requests[0].headers['last-event-id']).toBe('evt-42');
      expect(upstream.requests[0].headers['x-proxy-auth']).toBe('secret');
    } finally {
      runtime.stop();
    }
  });

  it('rejects unauthenticated SSE proxy requests', async () => {
    const upstream = await startSseUpstream();
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstream.origin, authToken: null });

    try {
      const response = await fetch(buildRealtimeProxySseUrl(origin, `${upstream.origin}/api/global/event`), {
        headers: { Origin: 'openchamber-ui://app' },
      });

      expect(response.status).toBe(401);
      expect(upstream.requests).toHaveLength(0);
    } finally {
      runtime.stop();
    }
  });

  it('rejects SSE proxy requests from disallowed origins', async () => {
    const upstream = await startSseUpstream();
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstream.origin, originAllowed: false });

    try {
      const response = await fetch(buildRealtimeProxySseUrl(origin, `${upstream.origin}/api/global/event`), {
        headers: { Origin: 'https://evil.example' },
      });

      expect(response.status).toBe(403);
      expect(upstream.requests).toHaveLength(0);
    } finally {
      runtime.stop();
    }
  });

  it('rejects targets outside the active runtime origin', async () => {
    const upstream = await startSseUpstream();
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: 'https://different.example' });

    try {
      const response = await fetch(buildRealtimeProxySseUrl(origin, `${upstream.origin}/api/global/event`), {
        headers: { Origin: 'openchamber-ui://app' },
      });

      expect(response.status).toBe(404);
      expect(upstream.requests).toHaveLength(0);
    } finally {
      runtime.stop();
    }
  });

  it('rejects targets outside the realtime path allowlist', async () => {
    const upstream = await startSseUpstream({ path: '/api/config/settings' });
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstream.origin });

    try {
      const response = await fetch(buildRealtimeProxySseUrl(origin, `${upstream.origin}/api/config/settings`), {
        headers: { Origin: 'openchamber-ui://app' },
      });

      expect(response.status).toBe(404);
      expect(upstream.requests).toHaveLength(0);
    } finally {
      runtime.stop();
    }
  });

  it('rejects an SSE proxy request with a repeated url parameter instead of dialing the first (#2324)', async () => {
    const upstream = await startSseUpstream();
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstream.origin });

    try {
      const target = encodeURIComponent(upstream.origin + '/api/global/event');
      const response = await fetch(origin + '/api/openchamber/realtime-proxy/sse?url=' + target + '&url=' + target, {
        headers: { Origin: 'openchamber-ui://app' },
      });

      expect(response.status).toBe(404);
      expect(upstream.requests).toHaveLength(0);
    } finally {
      runtime.stop();
    }
  });

  it('aborts an SSE upstream that never returns response headers after the handshake deadline (#2698)', async () => {
    const sockets = new Set();
    const upstreamServer = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      // Accept the connection and the request, then never send headers.
      socket.on('data', () => {});
    });
    const upstreamOrigin = await listen(upstreamServer);
    const { origin, runtime } = await startProxyServer({
      apiBaseUrl: upstreamOrigin,
      proxyOptions: { handshakeTimeoutMs: 300 },
    });

    try {
      const startedAt = Date.now();
      const response = await fetch(buildRealtimeProxySseUrl(origin, `${upstreamOrigin}/api/global/event`), {
        headers: { Origin: 'openchamber-ui://app' },
      });

      expect(response.status).toBe(504);
      expect(await response.json()).toEqual({ error: 'Realtime proxy upstream handshake timed out' });
      expect(Date.now() - startedAt).toBeLessThan(5000);
    } finally {
      runtime.stop();
      for (const socket of sockets) socket.destroy();
    }
  });

  it('keeps an SSE stream open after headers beyond the handshake deadline (#2698)', async () => {
    const upstreamServer = http.createServer((req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      res.write('data: first\n\n');
      // Stay open well past the 300 ms handshake deadline, then finish.
      setTimeout(() => {
        res.end('data: second\n\n');
      }, 800);
    });
    const upstreamOrigin = await listen(upstreamServer);
    const { origin, runtime } = await startProxyServer({
      apiBaseUrl: upstreamOrigin,
      proxyOptions: { handshakeTimeoutMs: 300 },
    });

    try {
      const response = await fetch(buildRealtimeProxySseUrl(origin, `${upstreamOrigin}/api/global/event`), {
        headers: { Origin: 'openchamber-ui://app' },
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('data: first\n\ndata: second\n\n');
    } finally {
      runtime.stop();
    }
  });

  it('closes a stalled SSE downstream past the buffered-bytes cap instead of buffering unboundedly (#2715)', async () => {
    const CHUNK = Buffer.alloc(64 * 1024, 0x65);
    const TOTAL_CHUNKS = 512; // 32 MiB if the proxy pulled the whole stream
    const state = { sent: 0 };
    const upstreamServer = http.createServer((req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      res.on('error', () => {});
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded || state.sent >= TOTAL_CHUNKS) {
          clearInterval(timer);
          return;
        }
        state.sent += 1;
        res.write(CHUNK);
      }, 2);
      // The pair is closed when the connection dies, not only when the
      // response stream reports it: after a mid-stream reset Node can
      // hold the response's 'close' for seconds while its buffered
      // writes settle, long after the socket itself errored out.
      const markClosed = () => {
        state.upstreamClosed = true;
        clearInterval(timer);
      };
      res.on('close', markClosed);
      req.socket.on('error', markClosed);
      req.socket.on('close', markClosed);
    });
    const upstreamOrigin = await listen(upstreamServer);
    const { origin, runtime } = await startProxyServer({
      apiBaseUrl: upstreamOrigin,
      proxyOptions: { maxBufferedBytes: 64 * 1024 },
    });

    try {
      const proxyUrl = new URL(buildRealtimeProxySseUrl(origin, `${upstreamOrigin}/api/global/event`));
      // A raw client that sends the request and then never reads: the
      // downstream stalls, so the proxy must stop pulling at the cap and
      // close the pair rather than accumulate the upstream's output.
      const socket = net.connect(Number(proxyUrl.port), '127.0.0.1');
      socket.on('error', () => {});
      await new Promise((resolve) => socket.once('connect', resolve));
      socket.write(`GET ${proxyUrl.pathname}${proxyUrl.search} HTTP/1.1\r\nHost: ${proxyUrl.host}\r\nOrigin: openchamber-ui://app\r\nConnection: keep-alive\r\n\r\n`);
      socket.pause();
      // The pair's closure is asserted on the two observations that are
      // the invariant itself: the proxy closes the stalled downstream,
      // and it stops pulling the upstream long before the whole stream.
      // An earlier form waited for the upstream response's 'close'
      // event, but that event is not emitted for an aborted connection
      // by every runtime this suite runs under — instrumenting the
      // handler in CI showed the too-slow close executing on the first
      // chunk and the upstream stopping at 2 of 512 chunks while the
      // event never arrived, so the test timed out on a correct close.
      let downstreamClosed = false;
      const closed = new Promise((resolve) => socket.once('close', () => {
        downstreamClosed = true;
        resolve();
      }));
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !downstreamClosed) {
        await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 50))]);
      }
      socket.destroy();
      expect(downstreamClosed).toBe(true);
      expect(state.sent).toBeLessThan(TOTAL_CHUNKS);
    } finally {
      runtime.stop();
    }
  }, 15_000);

  it('closes a WebSocket proxy upgrade with a repeated url parameter instead of dialing the first (#2324)', async () => {
    let upstreamConnections = 0;
    const upstreamServer = http.createServer();
    const upstreamWs = new WebSocketServer({ server: upstreamServer });
    upstreamWs.on('connection', (socket) => {
      upstreamConnections += 1;
      socket.close();
    });
    const upstreamOrigin = await listen(upstreamServer);
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstreamOrigin });

    try {
      const target = encodeURIComponent(upstreamOrigin.replace(/^http:/, 'ws:') + '/api/global/event/ws');
      const client = new WebSocket(origin.replace(/^http:/, 'ws:') + '/api/openchamber/realtime-proxy/ws?url=' + target + '&url=' + target, {
        headers: { Origin: 'openchamber-ui://app' },
      });
      const closedCode = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 2_000);
        client.once('close', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });

      expect(closedCode).toBe(1008);
      expect(upstreamConnections).toBe(0);
      client.close();
      upstreamWs.close();
    } finally {
      runtime.stop();
    }
  });

  it('proxies WebSocket upgrades using query params from the raw upgrade request URL', async () => {
    let upstreamRequest = null;
    const upstreamServer = http.createServer();
    const upstreamWs = new WebSocketServer({ server: upstreamServer });
    upstreamWs.on('connection', (socket, request) => {
      upstreamRequest = request;
      socket.on('message', (data, isBinary) => {
        socket.send(isBinary ? data : `echo:${data.toString()}`, { binary: isBinary });
      });
    });
    const upstreamOrigin = await listen(upstreamServer);
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstreamOrigin });

    try {
      const target = `${upstreamOrigin.replace(/^http:/, 'ws:')}/api/global/event/ws?lastEventId=evt-1`;
      const client = new WebSocket(buildRealtimeProxyWsUrl(origin, target), {
        headers: { Origin: 'openchamber-ui://app' },
      });
      await new Promise((resolve, reject) => {
        client.once('open', resolve);
        client.once('error', reject);
      });

      const message = await new Promise((resolve) => {
        client.once('message', (data) => resolve(data.toString()));
        client.send('ping');
      });

      expect(message).toBe('echo:ping');
      expect(upstreamRequest?.url).toBe('/api/global/event/ws?lastEventId=evt-1');
      expect(upstreamRequest?.headers['x-proxy-auth']).toBe('secret');
      client.close();
      upstreamWs.close();
    } finally {
      runtime.stop();
    }
  });

  it('proxies the dictation socket', async () => {
    let upstreamRequest = null;
    const upstreamServer = http.createServer();
    const upstreamWs = new WebSocketServer({ server: upstreamServer });
    upstreamWs.on('connection', (socket, request) => {
      upstreamRequest = request;
      socket.send('ready');
    });
    const upstreamOrigin = await listen(upstreamServer);
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstreamOrigin });

    try {
      const client = new WebSocket(buildRealtimeProxyWsUrl(origin, `${upstreamOrigin.replace(/^http:/, 'ws:')}/api/dictation/ws`), {
        headers: { Origin: 'openchamber-ui://app' },
      });
      const first = await new Promise((resolve, reject) => {
        client.once('message', (data) => resolve({ message: data.toString() }));
        client.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
        client.once('error', reject);
      });

      expect(first).toEqual({ message: 'ready' });
      expect(upstreamRequest?.headers['x-proxy-auth']).toBe('secret');
      client.close();
      upstreamWs.close();
    } finally {
      runtime.stop();
    }
  });

  it('proxies the sockets of an isolated space by path shape, and refuses another path under the prefix', async () => {
    const seen = [];
    const upstreamServer = http.createServer();
    const upstreamWs = new WebSocketServer({ server: upstreamServer });
    upstreamWs.on('connection', (socket, request) => {
      seen.push(request.url);
      socket.send('ready');
    });
    const upstreamOrigin = await listen(upstreamServer);
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstreamOrigin });
    const attempt = (path) => new Promise((resolve, reject) => {
      const client = new WebSocket(buildRealtimeProxyWsUrl(origin, `${upstreamOrigin.replace(/^http:/, 'ws:')}${path}`), { headers: { Origin: 'openchamber-ui://app' } });
      client.once('message', (data) => { client.close(); resolve({ message: data.toString() }); });
      client.once('close', (code) => resolve({ code }));
      client.once('error', reject);
    });

    try {
      expect(await attempt('/api/spaces/a1b2c3d4e5f6/terminal/ws')).toEqual({ message: 'ready' });
      expect(await attempt('/api/spaces/a1b2c3d4e5f6/event/ws?directory=%2Fspaces%2Fa1b2c3d4e5f6%2Frepo')).toEqual({ message: 'ready' });
      expect(await attempt('/api/spaces/a1b2c3d4e5f6/dictation/ws')).toEqual({ code: 1008 });
      expect(await attempt('/api/spaces/A1B2C3D4E5F6/terminal/ws')).toEqual({ code: 1008 });
      expect(seen).toEqual(['/api/spaces/a1b2c3d4e5f6/terminal/ws', '/api/spaces/a1b2c3d4e5f6/event/ws?directory=%2Fspaces%2Fa1b2c3d4e5f6%2Frepo']);
      upstreamWs.close();
    } finally {
      runtime.stop();
    }
  });

  it('proxies the shared surface socket of an extension, and refuses another path under the prefix', async () => {
    const seen = [];
    const upstreamServer = http.createServer();
    const upstreamWs = new WebSocketServer({ server: upstreamServer });
    upstreamWs.on('connection', (socket, request) => {
      seen.push({ url: request.url, header: request.headers['x-proxy-auth'] });
      socket.send('ready');
    });
    const upstreamOrigin = await listen(upstreamServer);
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstreamOrigin });
    const attempt = (path) => new Promise((resolve, reject) => {
      const client = new WebSocket(buildRealtimeProxyWsUrl(origin, `${upstreamOrigin.replace(/^http:/, 'ws:')}${path}`), { headers: { Origin: 'openchamber-ui://app' } });
      client.once('message', (data) => { client.close(); resolve({ message: data.toString() }); });
      client.once('close', (code) => resolve({ code }));
      client.once('error', reject);
    });

    try {
      expect(await attempt('/api/guests/browser-2/surface/ws')).toEqual({ message: 'ready' });
      expect(await attempt('/api/guests/browser-2/service/ws')).toEqual({ code: 1008 });
      expect(seen).toEqual([{ url: '/api/guests/browser-2/surface/ws', header: 'secret' }]);
      upstreamWs.close();
    } finally {
      runtime.stop();
    }
  });

  it('allows first passwordless WebSocket proxy upgrade without an existing cookie', async () => {
    const upstreamServer = http.createServer();
    const upstreamWs = new WebSocketServer({ server: upstreamServer });
    upstreamWs.on('connection', (socket) => {
      socket.send('ready');
    });
    const upstreamOrigin = await listen(upstreamServer);
    const uiAuthController = createUiAuth({ password: '' });
    const { origin, runtime } = await startProxyServerWithAuthController({ apiBaseUrl: upstreamOrigin, uiAuthController });

    try {
      const target = `${upstreamOrigin.replace(/^http:/, 'ws:')}/api/global/event/ws`;
      const client = new WebSocket(buildRealtimeProxyWsUrl(origin, target), {
        headers: { Origin: 'openchamber-ui://app' },
      });
      const message = await new Promise((resolve, reject) => {
        client.once('message', (data) => resolve(data.toString()));
        client.once('error', reject);
      });

      expect(message).toBe('ready');
      client.close();
      upstreamWs.close();
    } finally {
      runtime.stop();
      uiAuthController.dispose?.();
    }
  });

  it('closes the proxied client cleanly when upstream closes without a status code or drops abnormally', async () => {
    for (const action of ['bare-close', 'terminate']) {
      const upstreamServer = http.createServer();
      const upstreamWs = new WebSocketServer({ server: upstreamServer });
      upstreamWs.on('connection', (socket) => {
        socket.on('message', () => {
          if (action === 'bare-close') socket.close();
          else socket.terminate();
        });
      });
      const upstreamOrigin = await listen(upstreamServer);
      const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstreamOrigin });
      let client;
      try {
        const target = `${upstreamOrigin.replace(/^http:/, 'ws:')}/api/global/event/ws`;
        client = new WebSocket(buildRealtimeProxyWsUrl(origin, target), {
          headers: { Origin: 'openchamber-ui://app' },
        });
        const closeCode = await new Promise((resolve, reject) => {
          client.once('open', () => client.send('trigger'));
          client.once('close', (code) => resolve(code));
          client.once('error', reject);
        });
        expect(closeCode).toBe(1000);
      } finally {
        client?.terminate();
        upstreamWs.close();
        runtime.stop();
      }
    }
  });
});

describe('realtime proxy and the server at the saved address', () => {
  const startNamed = async (serverId) => {
    const seen = [];
    const cookies = [];
    const server = http.createServer((req, res) => {
      if (req.headers.cookie) cookies.push(req.url);
      seen.push({ path: req.url.split('?')[0], secret: req.headers['x-proxy-auth'], url: req.url });
      if (req.url === '/health') res.end(JSON.stringify({ serverId }));
      else res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: first\n\n');
    });
    const sockets = new WebSocketServer({ server });
    sockets.on('connection', (ws, req) => {
      seen.push({ path: req.url.split('?')[0], secret: req.headers['x-proxy-auth'], url: req.url });
      ws.on('message', (data) => ws.send(`echo:${data}`));
    });
    return { origin: await listen(server), seen, cookies };
  };
  const proxyTo = (apiBaseUrl) => startProxyServer({ runtimeConfig: { apiBaseUrl, requestHeaders: { 'X-Proxy-Auth': 'secret', Cookie: 'gate=1' }, serverId: 'mine' } });
  const talk = (origin, target) => new Promise((resolve) => {
    const client = new WebSocket(buildRealtimeProxyWsUrl(origin, target), { headers: { Origin: 'openchamber-ui://app' } });
    client.on('open', () => client.send('hi'));
    client.on('message', (data) => { resolve(String(data)); client.close(); });
    client.on('close', (code) => resolve(code));
  });

  it('gives a stranger neither the headers nor the address with its token, over SSE and WebSocket', async () => {
    const stranger = await startNamed('other');
    const { origin, runtime } = await proxyTo(stranger.origin);
    try {
      expect((await fetch(buildRealtimeProxySseUrl(origin, `${stranger.origin}/api/global/event?oc_url_token=t`))).status).toBe(502);
      expect(await talk(origin, `${stranger.origin.replace('http', 'ws')}/api/event/ws?oc_url_token=t`)).toBe(1011);
      expect(stranger.seen).toEqual([1, 2].map(() => ({ path: '/health', secret: undefined, url: '/health' })));
    } finally {
      runtime.stop();
    }
  });

  it('asks a server that names nobody again with the gateway headers, never with the cookie', async () => {
    const silent = await startNamed(undefined);
    const { origin, runtime } = await proxyTo(silent.origin);
    try {
      expect((await fetch(buildRealtimeProxySseUrl(origin, `${silent.origin}/api/global/event`))).status).toBe(502);
      expect(await talk(origin, `${silent.origin.replace('http', 'ws')}/api/event/ws`)).toBe(1011);
      expect(silent.seen.map(({ path, secret }) => [path, secret])).toEqual([1, 2].flatMap(() => [['/health', undefined], ['/health', 'secret']]));
      expect(silent.cookies).toEqual([]);
    } finally {
      runtime.stop();
    }
  });

  it('streams from the server that named itself', async () => {
    const mine = await startNamed('mine');
    const { origin, runtime } = await proxyTo(mine.origin);
    try {
      const events = await fetch(buildRealtimeProxySseUrl(origin, `${mine.origin}/api/global/event`));
      expect(events.headers.get('content-type')).toContain('text/event-stream');
      expect(await events.text()).toBe('data: first\n\n');
      expect(await talk(origin, `${mine.origin.replace('http', 'ws')}/api/event/ws`)).toBe('echo:hi');
      expect(mine.seen.map(({ path, secret }) => [path, secret])).toEqual([['/health', undefined], ['/api/global/event', 'secret'], ['/health', undefined], ['/api/event/ws', 'secret']]);
    } finally {
      runtime.stop();
    }
  });
});

describe('realtime proxy WebSocket bounds', () => {
  // A raw TCP host for the upstream side: it can stall the handshake
  // forever, or complete it by hand and then read nothing — the two stall
  // shapes the bounds exist for. A real WebSocket server cannot be made to
  // stall either way on every runtime.
  const startRawHost = async ({ completeHandshake }) => {
    const state = { handshakes: 0, sockets: new Set() };
    const server = net.createServer((socket) => {
      state.sockets.add(socket);
      socket.on('close', () => state.sockets.delete(socket));
      let upgraded = false;
      let head = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        if (upgraded) return;
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end === -1 || !completeHandshake) return;
        const key = /sec-websocket-key:\s*(\S+)/i.exec(head.subarray(0, end).toString())?.[1];
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        upgraded = true;
        state.handshakes += 1;
        socket.pause();
      });
    });
    const origin = await listen(server);
    return { origin, state };
  };

  const connectClient = async (origin, target) => {
    const client = new WebSocket(buildRealtimeProxyWsUrl(origin, target), {
      headers: { Origin: 'openchamber-ui://app' },
    });
    await new Promise((resolve, reject) => {
      client.once('open', resolve);
      client.once('error', reject);
    });
    return client;
  };

  const nextClose = (client) => new Promise((resolve) => client.once('close', (code) => resolve(code)));

  const destroyHostSockets = (host) => {
    for (const socket of host.state.sockets) socket.destroy();
  };

  it('closes the client when the upstream handshake never completes', async () => {
    const host = await startRawHost({ completeHandshake: false });
    const { origin, runtime } = await startProxyServer({
      apiBaseUrl: host.origin,
      proxyOptions: { handshakeTimeoutMs: 300 },
    });
    try {
      const target = `${host.origin.replace(/^http:/, 'ws:')}/api/global/event/ws`;
      const startedAt = Date.now();
      const client = await connectClient(origin, target);
      const code = await nextClose(client);
      expect(code).toBe(1011);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      runtime.stop();
      destroyHostSockets(host);
    }
  }, 10_000);

  it('drops the pair when a client floods a stalled handshake past the pending bound', async () => {
    const host = await startRawHost({ completeHandshake: false });
    const { origin, runtime } = await startProxyServer({
      apiBaseUrl: host.origin,
      proxyOptions: { handshakeTimeoutMs: 30_000, maxPendingBytes: 64 * 1024 },
    });
    try {
      const target = `${host.origin.replace(/^http:/, 'ws:')}/api/global/event/ws`;
      const client = await connectClient(origin, target);
      const closed = nextClose(client);
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      client.send(chunk);
      client.send(chunk);
      expect(await closed).toBe(1013);
      // The upstream attempt was terminated, not left holding the queue.
      const deadline = Date.now() + 3_000;
      while (host.state.sockets.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(host.state.sockets.size).toBe(0);
    } finally {
      runtime.stop();
      destroyHostSockets(host);
    }
  }, 10_000);

  const startRecordingUpstream = async () => {
    const received = [];
    const upstreamServer = http.createServer();
    const upstreamWs = new WebSocketServer({ server: upstreamServer });
    upstreamWs.on('connection', (socket) => {
      socket.on('message', (data, isBinary) => {
        received.push(Buffer.from(data));
        socket.send(data, { binary: isBinary });
      });
    });
    const upstreamOrigin = await listen(upstreamServer);
    return { received, upstreamOrigin, upstreamWs };
  };

  it('refuses a single frame over the maxPayload cap with 1009 and forwards nothing upstream', async () => {
    const { received, upstreamOrigin, upstreamWs } = await startRecordingUpstream();
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstreamOrigin });
    try {
      const target = `${upstreamOrigin.replace(/^http:/, 'ws:')}/api/global/event/ws`;
      const client = await connectClient(origin, target);
      const closed = nextClose(client);
      client.send(Buffer.alloc(REALTIME_PROXY_WS_MAX_PAYLOAD_BYTES + 1, 0x63));
      expect(await closed).toBe(1009);
      expect(received).toEqual([]);
      upstreamWs.close();
    } finally {
      runtime.stop();
    }
  }, 10_000);

  it('forwards a single frame at the maxPayload cap byte-identically', async () => {
    const { received, upstreamOrigin, upstreamWs } = await startRecordingUpstream();
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstreamOrigin });
    try {
      const target = `${upstreamOrigin.replace(/^http:/, 'ws:')}/api/global/event/ws`;
      const client = await connectClient(origin, target);
      const frame = Buffer.alloc(REALTIME_PROXY_WS_MAX_PAYLOAD_BYTES, 0x64);
      const echoed = new Promise((resolve) => client.once('message', (data) => resolve(Buffer.from(data))));
      client.send(frame);
      expect(await echoed).toEqual(frame);
      expect(received).toEqual([frame]);
      client.close();
      upstreamWs.close();
    } finally {
      runtime.stop();
    }
  }, 10_000);

  const startSendingUpstream = async () => {
    const sockets = [];
    const received = [];
    const upstreamServer = http.createServer();
    const upstreamWs = new WebSocketServer({ server: upstreamServer });
    upstreamWs.on('connection', (socket) => {
      sockets.push(socket);
      socket.on('message', (data) => {
        received.push(Buffer.from(data));
      });
    });
    const upstreamOrigin = await listen(upstreamServer);
    const waitForSocket = async () => {
      const deadline = Date.now() + 3_000;
      while (sockets.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (sockets.length === 0) throw new Error('Upstream socket never connected');
      return sockets[0];
    };
    return { received, upstreamOrigin, upstreamWs, waitForSocket };
  };

  it('refuses a single upstream frame over the upstream maxPayload cap with 1009 and forwards nothing to the client', async () => {
    const { upstreamOrigin, upstreamWs, waitForSocket } = await startSendingUpstream();
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstreamOrigin });
    try {
      const target = `${upstreamOrigin.replace(/^http:/, 'ws:')}/api/global/event/ws`;
      const client = await connectClient(origin, target);
      const upstreamSocket = await waitForSocket();
      const receivedByClient = [];
      client.on('message', (data) => receivedByClient.push(Buffer.from(data)));
      const closed = nextClose(client);
      upstreamSocket.send(Buffer.alloc(REALTIME_PROXY_UPSTREAM_WS_MAX_PAYLOAD_BYTES + 1, 0x67));
      expect(await closed).toBe(1009);
      expect(receivedByClient).toEqual([]);
      upstreamWs.close();
    } finally {
      runtime.stop();
    }
  }, 30_000);

  it('forwards a single upstream frame at the upstream maxPayload cap byte-identically', async () => {
    const { received, upstreamOrigin, upstreamWs, waitForSocket } = await startSendingUpstream();
    const { origin, runtime } = await startProxyServer({ apiBaseUrl: upstreamOrigin });
    try {
      const target = `${upstreamOrigin.replace(/^http:/, 'ws:')}/api/global/event/ws`;
      const client = await connectClient(origin, target);
      const upstreamSocket = await waitForSocket();
      const frame = Buffer.alloc(REALTIME_PROXY_UPSTREAM_WS_MAX_PAYLOAD_BYTES, 0x68);
      const delivered = new Promise((resolve) => client.once('message', (data) => resolve(Buffer.from(data))));
      upstreamSocket.send(frame);
      const deliveredFrame = await delivered;
      // Byte-identity via Buffer.equals: vitest's toEqual on two 16 MiB
      // buffers OOMs the test worker even when they are identical (#1394).
      expect(deliveredFrame.length).toBe(frame.length);
      expect(deliveredFrame.equals(frame)).toBe(true);
      // The pair survived: a small client frame still reaches upstream.
      client.send(Buffer.from('still-open'));
      const deadline = Date.now() + 3_000;
      while (received.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(received).toEqual([Buffer.from('still-open')]);
      client.close();
      upstreamWs.close();
    } finally {
      runtime.stop();
    }
  }, 30_000);

  it('closes the pair when the upstream stops draining after connect', async () => {
    const host = await startRawHost({ completeHandshake: true });
    const { origin, runtime } = await startProxyServer({
      apiBaseUrl: host.origin,
      proxyOptions: { stallTimeoutMs: 300 },
    });
    try {
      const target = `${host.origin.replace(/^http:/, 'ws:')}/api/global/event/ws`;
      const client = await connectClient(origin, target);
      const closed = nextClose(client);
      const deadline = Date.now() + 3_000;
      while (host.state.handshakes === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(host.state.handshakes).toBe(1);
      const chunk = Buffer.alloc(64 * 1024, 0x62);
      let sent = 0;
      const TOTAL = 32 * 1024 * 1024;
      const timer = setInterval(() => {
        if (client.readyState !== WebSocket.OPEN || sent >= TOTAL) {
          if (sent >= TOTAL) clearInterval(timer);
          return;
        }
        sent += chunk.length;
        client.send(chunk);
      }, 5);
      const code = await closed;
      clearInterval(timer);
      expect(code).toBe(1011);
      expect(sent).toBeLessThan(TOTAL);
    } finally {
      runtime.stop();
      destroyHostSockets(host);
    }
  }, 15_000);
});
