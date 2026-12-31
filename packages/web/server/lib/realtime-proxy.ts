import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeader, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Application, Query, Request } from './shared/http-contracts.js';
import type { RawData } from './shared/websocket-contracts.js';
import { isString } from './shared/object-guards.js';
import { readBoundedResponseJson } from './shared/response-body.js';
import { openWindowConnection, withoutCredentials } from './nodes/transport.js';
import { asMessage, joinSockets, SEND_STALL_MS } from './nodes/upstream-socket.js';
import { isProxiedByEnv } from './outbound-proxy.js';
import { trackRequestClientConnection } from './client-auth/client-connections.js';

export interface DesktopRuntimeConfig {
  apiBaseUrl?: unknown;
  requestHeaders?: unknown;
  serverId?: unknown;
}

type RuntimeConfigReader = () => DesktopRuntimeConfig | null;
type ProxyRequest = IncomingMessage & { query?: Query };
type SessionResponse = { setHeader: (name: string, value: OutgoingHttpHeader) => void };

export interface RealtimeProxyOptions {
  app: Application | null;
  server: Server | null;
  getDesktopRuntimeConfig: RuntimeConfigReader | null;
  getUiAuthController?: () => {
    ensureSessionToken?: (req: IncomingMessage, res: SessionResponse) => string | null | Promise<string | null>;
  } | null;
  isRequestOriginAllowed?: (req: IncomingMessage) => boolean | Promise<boolean>;
  handshakeTimeoutMs?: number;
  maxPendingBytes?: number;
  maxBufferedBytes?: number;
  stallTimeoutMs?: number;
}

const isHeaderString = (value: unknown): value is string => typeof value === 'string';
const isHeaderRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';

const PROXY_SSE_PATH = '/api/openchamber/realtime-proxy/sse';
const PROXY_WS_PATH = '/api/openchamber/realtime-proxy/ws';
/** A handshake that has not completed by now is not going to (dev-tunnel precedent). */
const HANDSHAKE_TIMEOUT_MS = 15_000;
/** Bytes one client may queue while its upstream is still connecting. The cap
 * holds at least one largest legitimate client frame (the 1 MiB maxPayload
 * below): a smaller cap dropped a single at-cap frame with 1013 "queue is
 * full" whenever it raced the upstream handshake (#1394). */
const MAX_PENDING_BYTES = 1024 * 1024;
/** An SSE reader further behind than this is closed as too slow (event-stream precedent). */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
/**
 * Largest single WebSocket frame the proxy accepts from a client. ws
 * assembles a whole message before 'message' fires, so without an explicit
 * maxPayload one frame up to the ws default of 100 MiB was assembled and
 * forwarded whole, bypassing the post-assembly caps above (#1109). Sized
 * above the dictation 512 KiB legitimate-audio-frame precedent and far
 * below the 100 MiB default. Under Node the ws layer refuses an oversized
 * frame (close 1009) before assembly; under Bun the bundled ws does not
 * enforce maxPayload, so the message handler below ALSO checks the
 * assembled size and drops the pair before the frame is forwarded or
 * queued (dev-tunnel #1082 precedent). Either way no oversized frame is
 * ever forwarded.
 */
export const REALTIME_PROXY_WS_MAX_PAYLOAD_BYTES = 1024 * 1024;

/**
 * Largest single WebSocket frame the proxy accepts from its upstream
 * (#1249). The upstream direction carries OpenCode event and terminal
 * payloads, which legitimately exceed the client-direction cap above, so
 * this bound is larger: it equals MAX_BUFFERED_BYTES, and a larger frame
 * is refused at assembly (dev-tunnel MAX_FRAME_BYTES precedent). Under
 * Node the ws layer refuses an oversized frame (close 1009) before
 * assembly; under Bun the bundled ws does not enforce maxPayload, so
 * openWsUpstream ALSO checks the assembled size and drops the pair before
 * the frame is forwarded. Either way no
 * oversized upstream frame is ever forwarded.
 */
export const REALTIME_PROXY_UPSTREAM_WS_MAX_PAYLOAD_BYTES = MAX_BUFFERED_BYTES;

const isAllowedSsePath = (pathname: string) => {
  return pathname === '/api/event'
    || pathname === '/api/global/event'
    || pathname === '/api/openchamber/events'
    || pathname === '/api/notifications/stream';
};

const SPACE_WS_PATH = /^\/api\/spaces\/[0-9a-f]{12}\/(?:terminal\/ws|event\/ws|global\/event\/ws)$/;
const GUEST_SURFACE_WS_PATH = /^\/api\/guests\/[a-z][a-z0-9-]*\/surface\/ws$/;

const isAllowedWebSocketPath = (pathname: string) => {
  return pathname === '/api/event/ws'
    || pathname === '/api/global/event/ws'
    || pathname === '/api/terminal/ws'
    || pathname === '/api/dictation/ws'
    || SPACE_WS_PATH.test(pathname)
    || GUEST_SURFACE_WS_PATH.test(pathname);
};

const normalizeBaseUrl = (value: string | undefined) => {
  if (value === undefined) return '';
  return value.trim().replace(/\/+$/, '');
};

const sanitizeHeaders = (config: DesktopRuntimeConfig | null) => {
  const headers = config?.requestHeaders;
  if (!isHeaderRecord(headers)) return {};
  const next: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.trim();
    const value = isHeaderString(rawValue) ? rawValue.trim() : '';
    if (!name || !value || /[\r\n:]/.test(name) || /[\r\n]/.test(value)) continue;
    if (name.toLowerCase() === 'authorization') continue;
    next[name] = value;
  }
  return next;
};

const hasHeaders = (headers: Record<string, string>) => Object.keys(headers).length > 0;

const getTargetParam = (req: { query?: Query; url?: string | undefined }) => {
  // A repeated url parameter is ambiguous: never silently select its
  // first value (#2324; the resolveDirectoryQuery precedent in the git
  // routes). Express surfaces a repeat as an array; the raw-URL fallback
  // below counts the values instead of taking the first.
  if (Array.isArray(req.query?.url)) return null;
  let raw = isString(req.query?.url) ? req.query.url : '';
  if (!raw) {
    try {
      const values = new URL(req.url || '/', 'http://127.0.0.1').searchParams.getAll('url');
      if (values.length > 1) return null;
      raw = values[0] || '';
    } catch {
      raw = '';
    }
  }
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
};

const urlsMatchRuntime = (target: URL, apiBaseUrl: string) => {
  const base = normalizeBaseUrl(apiBaseUrl);
  if (!base) return false;
  try {
    const baseUrl = new URL(base);
    const targetForCompare = new URL(target.toString());
    if (targetForCompare.protocol === 'ws:') targetForCompare.protocol = 'http:';
    if (targetForCompare.protocol === 'wss:') targetForCompare.protocol = 'https:';
    return targetForCompare.origin === baseUrl.origin;
  } catch {
    return false;
  }
};

const protocolMatchesProxyType = (target: URL, type: 'ws' | 'sse') => {
  if (type === 'ws') return target.protocol === 'ws:' || target.protocol === 'wss:';
  return target.protocol === 'http:' || target.protocol === 'https:';
};

const pathMatchesProxyType = (target: URL, type: 'ws' | 'sse') => {
  return type === 'ws' ? isAllowedWebSocketPath(target.pathname) : isAllowedSsePath(target.pathname);
};

const resolveProxyTarget = (req: ProxyRequest, getDesktopRuntimeConfig: RuntimeConfigReader, type: 'ws' | 'sse') => {
  const config = getDesktopRuntimeConfig();
  const requestHeaders = sanitizeHeaders(config);
  const rawApiBaseUrl = config?.apiBaseUrl;
  const apiBaseUrl = normalizeBaseUrl(isHeaderString(rawApiBaseUrl) ? rawApiBaseUrl : undefined);
  const target = getTargetParam(req);
  if (!target || !apiBaseUrl || !hasHeaders(requestHeaders)) return null;
  if (!protocolMatchesProxyType(target, type)) return null;
  if (!pathMatchesProxyType(target, type)) return null;
  if (!urlsMatchRuntime(target, apiBaseUrl)) return null;
  return { target, requestHeaders, serverId: isHeaderString(config?.serverId) ? config.serverId : '' };
};

type ProxyTarget = NonNullable<ReturnType<typeof resolveProxyTarget>>;

const safeHeader = (headers: IncomingHttpHeaders, name: string) => {
  const value = headers?.[name.toLowerCase()];
  if (Array.isArray(value)) return value.find((item) => isHeaderString(item) && item.trim()) || '';
  return isHeaderString(value) ? value.trim() : '';
};

const buildSseRequestHeaders = (req: Request, requestHeaders: Record<string, string>) => {
  const headers: Record<string, string> = {};
  const accept = safeHeader(req.headers, 'accept');
  const lastEventId = safeHeader(req.headers, 'last-event-id');
  if (accept) headers.Accept = accept;
  if (lastEventId) headers['Last-Event-ID'] = lastEventId;
  return { ...headers, ...requestHeaders };
};

const MAX_QUEUED_BYTES = 32 * 1024 * 1024;
const healthSchema = z.object({ serverId: z.string() });
const MAX_HEALTH_BYTES = 64 * 1024;

const confirmServer = async (target: URL, headers: Record<string, string>, serverId: string, signal: AbortSignal) => {
  for (const asked of [{}, withoutCredentials(headers)]) {
    const answer = await fetch(new URL('/health', target), { headers: asked, redirect: 'manual', cache: 'no-store', signal });
    const named = answer.ok ? healthSchema.safeParse(await readBoundedResponseJson(answer, MAX_HEALTH_BYTES)).data?.serverId : undefined;
    if (named === serverId) return;
    if (named !== undefined) break;
  }
  throw new Error('A different server answers at this address now');
};

const openEventStream = async ({ target, requestHeaders, serverId }: ProxyTarget, headers: Record<string, string>, signal: AbortSignal) => {
  if (!serverId || isProxiedByEnv(target)) {
    if (serverId) await confirmServer(target, requestHeaders, serverId, signal);
    return fetch(target.toString(), { headers, redirect: serverId ? 'manual' : 'follow', signal });
  }
  const connection = openWindowConnection({ url: target.origin, headers: requestHeaders, serverId });
  const { status, headers: answered, body } = await connection.request({ path: `${target.pathname}${target.search}`, headers, signal });
  body.once('close', connection.close);
  return { ok: status >= 200 && status < 300, status, headers: new Headers({ 'content-type': answered['content-type'] ?? '', 'cache-control': answered['cache-control'] ?? '' }), body };
};

const rejectWebSocketUpgrade = (socket: Duplex, statusCode: number, message: string) => {
  socket.write(`HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
};

export const buildRealtimeProxySseUrl = (localOrigin: string, targetUrl: string) => {
  const url = new URL(PROXY_SSE_PATH, localOrigin);
  url.searchParams.set('url', targetUrl);
  return url.toString();
};

export const buildRealtimeProxyWsUrl = (localOrigin: string, targetUrl: string) => {
  const url = new URL(PROXY_WS_PATH, localOrigin);
  url.searchParams.set('url', targetUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
};

export const attachRealtimeProxy = ({ app, server, getDesktopRuntimeConfig, getUiAuthController, isRequestOriginAllowed, handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS, maxPendingBytes = MAX_PENDING_BYTES, maxBufferedBytes = MAX_BUFFERED_BYTES, stallTimeoutMs = SEND_STALL_MS }: RealtimeProxyOptions) => {
  if (!app || !server || !getDesktopRuntimeConfig) {
    return { stop: () => {} };
  }

  const originAllowed = async (req: IncomingMessage) => {
    if (!isRequestOriginAllowed) return false;
    try {
      return await isRequestOriginAllowed(req);
    } catch {
      return false;
    }
  };

  const ensureAuthenticated = async (req: IncomingMessage, res: SessionResponse | null) => {
    const controller = getUiAuthController ? getUiAuthController() : null;
    if (!controller?.ensureSessionToken) return false;
    const response = res || { setHeader: () => {} };
    const token = await controller.ensureSessionToken(req, response);
    return Boolean(token);
  };

  app.get(PROXY_SSE_PATH, async (req, res) => {
    if (!await ensureAuthenticated(req, res)) {
      res.status(401).json({ error: 'UI authentication required' });
      return;
    }
    if (!await originAllowed(req)) {
      res.status(403).json({ error: 'Realtime proxy origin is not allowed' });
      return;
    }
    const resolved = resolveProxyTarget(req, getDesktopRuntimeConfig, 'sse');
    if (!resolved) {
      res.status(404).json({ error: 'Realtime proxy is unavailable' });
      return;
    }

    const abort = new AbortController();
    req.on('close', () => abort.abort());
    res.once('close', trackRequestClientConnection(req, () => res.destroy()));

    // Bound only obtaining the upstream response with the handshake
    // deadline (#2698): a remote that accepts the connection but never
    // sends response headers must not pin this handler forever. The
    // timer is cleared as soon as response headers arrive, so a valid
    // long-lived SSE stream is not cut off by it; downstream disconnect
    // still aborts the fetch through the same controller.
    let handshakeTimedOut = false;
    const handshakeTimer = setTimeout(() => {
      handshakeTimedOut = true;
      abort.abort();
    }, handshakeTimeoutMs);
    try {
      const response = await openEventStream(resolved, buildSseRequestHeaders(req, resolved.requestHeaders), abort.signal);
      clearTimeout(handshakeTimer);
      if (!response.ok || !response.body) {
        res.status(response.status || 502).end();
        return;
      }

      res.status(response.status);
      res.setHeader('Content-Type', response.headers.get('content-type') || 'text/event-stream');
      res.setHeader('Cache-Control', response.headers.get('cache-control') || 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      // Honour downstream backpressure (#2715): the WebSocket branch
      // already bounds a slow peer through joinSockets, but this loop
      // ignored the buffered length,
      // so a fast upstream buffered without limit behind a stalled
      // reader. Check the buffered length before and after every write
      // and close the pair as too slow past the cap. The loop must not wait for 'drain' instead: 'drain'
      // fires only once the buffer has fully emptied, and write()
      // reports backpressure at the stream's high-water mark, which
      // can sit far below the cap — a stalled downstream would park
      // the loop under the cap forever and the cap would never be
      // enforced. Each iteration still awaits the next upstream chunk,
      // so a slow upstream throttles the loop on its own.
      let ssePeerTooSlow = false;
      for await (const chunk of response.body) {
        if (abort.signal.aborted || res.destroyed) break;
        if (res.writableLength > maxBufferedBytes) {
          ssePeerTooSlow = true;
          break;
        }
        res.write(chunk);
        if (res.writableLength > maxBufferedBytes) {
          ssePeerTooSlow = true;
          break;
        }
      }
      if (ssePeerTooSlow) {
        // Close the pair as too slow:
        // aborting stops the upstream pull and destroying the response
        // drops what the stalled downstream never drained, so memory
        // held per stalled connection stays bounded by the cap.
        abort.abort();
        if (!res.destroyed) res.destroy();
      } else if (!res.destroyed) {
        res.end();
      }
    } catch (error) {
      clearTimeout(handshakeTimer);
      if (handshakeTimedOut && !res.headersSent) {
        res.status(504).json({ error: 'Realtime proxy upstream handshake timed out' });
      } else if (!abort.signal.aborted && !res.headersSent) {
        res.status(502).json({ error: error instanceof Error ? error.message : 'Realtime proxy failed' });
      } else if (!res.destroyed) {
        res.end();
      }
    }
  });

  const wsServer = new WebSocketServer({ noServer: true, maxPayload: REALTIME_PROXY_WS_MAX_PAYLOAD_BYTES });

  wsServer.on('connection', (client, request) => {
    const resolved = resolveProxyTarget(request, getDesktopRuntimeConfig, 'ws');
    if (!resolved) {
      client.close(1008, 'Realtime proxy is unavailable');
      return;
    }

    // Frames sent before the upstream opens are held, within maxPendingBytes.
    const early: [RawData, boolean][] = [];
    let earlyBytes = 0;
    let settled = false;
    const attempt = new AbortController();
    const abandon = (code: number, reason: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(handshakeTimer);
      early.length = 0;
      attempt.abort();
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
        try { client.close(code, reason); } catch { /* already closing */ }
      }
    };
    // A wedged remote must fail the pair, not hold it open forever. The ws
    // handshake timeout is not honoured on every runtime this server runs on.
    const handshakeTimer = setTimeout(() => abandon(1011, 'Realtime proxy upstream handshake timed out'), handshakeTimeoutMs);
    // Per-frame bound (#1109): maxPayload alone is not enforced by the
    // bundled ws under every runtime (Bun delivers the oversized message
    // whole), so refuse it here, before it is forwarded or queued.
    const bounded = (listener: (data: RawData, isBinary: boolean) => void) => (data: RawData, isBinary: boolean) => {
      const frameBytes = Array.isArray(data) ? data.reduce((total, part) => total + part.byteLength, 0) : data.byteLength;
      if (frameBytes <= REALTIME_PROXY_WS_MAX_PAYLOAD_BYTES) {
        listener(data, isBinary);
        return;
      }
      client.close(1009, 'Realtime proxy frame too large');
    };
    const keep = bounded((data, isBinary) => {
      earlyBytes += Array.isArray(data) ? data.reduce((total, part) => total + part.byteLength, 0) : data.byteLength;
      if (earlyBytes > maxPendingBytes) {
        abandon(1013, 'Realtime proxy queue is full');
        return;
      }
      early.push([data, isBinary]);
    });
    client.on('message', keep);
    client.on('error', () => undefined);
    client.once('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(handshakeTimer);
      early.length = 0;
      attempt.abort();
    });
    openWindowConnection({ url: resolved.target.origin.replace(/^ws/, 'http'), headers: resolved.requestHeaders, serverId: resolved.serverId })
      .openSocket({ pathWithQuery: `${resolved.target.pathname}${resolved.target.search}`, protocols: [], sendOrigin: true, headers: {}, compress: true, maxPayload: REALTIME_PROXY_UPSTREAM_WS_MAX_PAYLOAD_BYTES, signal: attempt.signal })
      .then((upstream) => {
        client.off('message', keep);
        if (settled || client.readyState !== WebSocket.OPEN) {
          upstream.close(1001, 'The client left');
          return;
        }
        settled = true;
        clearTimeout(handshakeTimer);
        for (const [data, binary] of early) void upstream.send(asMessage(data, binary)).catch(() => undefined);
        joinSockets({
          send: (data, options, callback) => client.send(data, options, callback),
          close: (code, reason) => client.close(code, reason),
          terminate: () => client.terminate(),
          on: (event, listener) => { client.on(event, bounded(listener)); },
          once: (event, listener) => { client.once(event, listener); },
          pause: () => client.pause(),
          resume: () => client.resume(),
        }, upstream, { maxQueuedBytes: MAX_QUEUED_BYTES, stallMs: stallTimeoutMs });
      }, () => abandon(1011, 'Realtime proxy upstream error'));
  });

  const upgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (() => {
      try { return new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { return ''; }
    })();
    if (pathname !== PROXY_WS_PATH) return;
    void ensureAuthenticated(req, null).then((authenticated) => {
      if (!authenticated) {
        rejectWebSocketUpgrade(socket, 401, 'Unauthorized');
        return;
      }
      void originAllowed(req).then((allowed) => {
        if (!allowed) {
          rejectWebSocketUpgrade(socket, 403, 'Forbidden');
          return;
        }
        wsServer.handleUpgrade(req, socket, head, (ws) => {
          ws.once('close', trackRequestClientConnection(req, () => ws.terminate()));
          wsServer.emit('connection', ws, req);
        });
      }).catch(() => {
        rejectWebSocketUpgrade(socket, 403, 'Forbidden');
      });
    }).catch(() => {
      rejectWebSocketUpgrade(socket, 401, 'Unauthorized');
    });
  };

  server.on('upgrade', upgradeHandler);
  return {
    stop: () => {
      server.off('upgrade', upgradeHandler);
      wsServer.close();
    },
  };
};
