import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { createGlobalMessageStreamHub } from './global-hub.js';
import { decodeOpenChamberCursor } from './sse-cursor.js';
import { createMessageStreamWsRuntime } from './runtime.js';

// OpenCode's cursor form, `<instance>:<sequence>`, as its feed puts it in `id:` lines.
const INSTANCE = '6b1f3c2e-8d4a-4f7b-9c3e-2a5d7e9f1b40';

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.OPEN = 1;
    this.readyState = 1;
    this.sent = [];
    this.closeCalls = [];
  }

  send(payload) {
    const frame = JSON.parse(payload);
    this.sent.push(frame);
    this.emit('frame', frame);
  }

  waitForFrame(predicate) {
    if (this.sent.some(predicate)) return Promise.resolve();
    return new Promise(resolve => {
      const onFrame = frame => {
        if (!predicate(frame)) return;
        this.removeListener('frame', onFrame);
        resolve();
      };
      this.on('frame', onFrame);
    });
  }

  ping() {
    void 0;
  }

  close(code, reason) {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
    this.emit('close');
  }
}

function createSseResponse({ blocks = [], signal, holdOpen = false }) {
  const encoder = new TextEncoder();
  let index = 0;

  return {
    ok: true,
    body: {
      getReader() {
        return {
          async cancel() {},
          async read() {
            if (index < blocks.length) {
              const next = blocks[index++];
              return { value: encoder.encode(next), done: false };
            }

            if (!holdOpen) {
              return { value: undefined, done: true };
            }

            return new Promise((resolve, reject) => {
              const onAbort = () => {
                signal.removeEventListener('abort', onAbort);
                const error = new Error('Aborted');
                error.name = 'AbortError';
                reject(error);
              };
              signal.addEventListener('abort', onAbort, { once: true });
            });
          },
        };
      },
    },
  };
}

describe('rebindUpstream (#2638)', () => {
  it('restarts the shared hub upstream so a connected client resumes receiving events on the new port', async () => {
    const server = new EventEmitter();
    const wsClients = new Set();
    let port = 4096;
    let fetchCalls = 0;

    // Port changes after a managed restart: buildOpenCodeUrl resolves the
    // CURRENT port on every attempt, exactly like production network-runtime.
    const buildOpenCodeUrl = vi.fn(() => `http://127.0.0.1:${port}/api/event`);
    const fetchImpl = vi.fn(async (_url, options) => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return createSseResponse({
          signal: options.signal,
          holdOpen: true,
          blocks: [`id: ${INSTANCE}:1\ndata: {"id":"evt-1","type":"session.updated","properties":{"sessionID":"ses_1"}}\n\n`],
        });
      }
      return createSseResponse({
        signal: options.signal,
        holdOpen: true,
        blocks: [`id: ${INSTANCE}:2\ndata: {"id":"evt-2","type":"session.updated","properties":{"sessionID":"ses_1"}}\n\n`],
      });
    });

    const globalHub = createGlobalMessageStreamHub({
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders: () => ({}),
      fetchImpl,
      upstreamReconnectDelayMs: 0,
    });

    const runtime = createMessageStreamWsRuntime({
      server,
      uiAuthController: null,
      isRequestOriginAllowed: async () => true,
      rejectWebSocketUpgrade() {
        throw new Error('upgrade should not be used in this test');
      },
      globalEventHub: globalHub,
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders: () => ({}),
      processForwardedEventPayload() {},
      wsClients,
      heartbeatIntervalMs: 5000,
      upstreamReconnectDelayMs: 0,
      fetchImpl,
    });

    const socket = new FakeSocket();
    runtime.wsServer.emit('connection', socket, { url: '/api/global/event/ws' });
    await socket.waitForFrame((frame) => frame.type === 'event' && decodeOpenChamberCursor(frame.eventId)?.upstream === `${INSTANCE}:1`);
    expect(fetchCalls).toBe(1);
    expect(socket.sent.some((frame) => frame.type === 'event' && decodeOpenChamberCursor(frame.eventId)?.upstream === `${INSTANCE}:1`)).toBe(true);

    // The managed process was restarted onto a new port while the old
    // process's SSE stream stays open (orphaned survivor).
    port = 5000;
    runtime.rebindUpstream();
    await socket.waitForFrame((frame) => frame.type === 'event' && decodeOpenChamberCursor(frame.eventId)?.upstream === `${INSTANCE}:2`);

    // The hub dialed the new port and the connected client received events
    // from the new upstream without reconnecting its own socket.
    expect(fetchCalls).toBe(2);
    expect(fetchImpl.mock.calls[1][0]).toContain(':5000/api/event');
    expect(socket.sent.some((frame) => frame.type === 'event' && decodeOpenChamberCursor(frame.eventId)?.upstream === `${INSTANCE}:2`)).toBe(true);
    // The connect to the new process sends the client a fresh ready.
    expect(socket.sent.filter((frame) => frame.type === 'ready')).toHaveLength(2);

    socket.close();
    await runtime.close();
  });

  it('closes directory-scoped sockets so their pinned readers reconnect to the new port', async () => {
    const server = new EventEmitter();
    const wsClients = new Set();
    let port = 4096;
    let fetchCalls = 0;

    const buildOpenCodeUrl = vi.fn(() => `http://127.0.0.1:${port}/event`);
    const fetchImpl = vi.fn(async (_url, options) => {
      fetchCalls += 1;
      return createSseResponse({
        signal: options.signal,
        holdOpen: true,
        blocks: [`id: ${INSTANCE}:1\ndata: {"id":"evt-1","type":"server.connected","properties":{}}\n\n`],
      });
    });

    const runtime = createMessageStreamWsRuntime({
      server,
      uiAuthController: null,
      isRequestOriginAllowed: async () => true,
      rejectWebSocketUpgrade() {
        throw new Error('upgrade should not be used in this test');
      },
      buildOpenCodeUrl,
      getOpenCodeAuthHeaders: () => ({}),
      processForwardedEventPayload() {},
      wsClients,
      heartbeatIntervalMs: 5000,
      upstreamReconnectDelayMs: 0,
      fetchImpl,
    });

    const directorySocket = new FakeSocket();
    runtime.wsServer.emit('connection', directorySocket, { url: '/api/event/ws?directory=%2Fproj' });
    await directorySocket.waitForFrame(frame => frame.eventId === 'evt-1');
    expect(fetchCalls).toBe(1);

    port = 5000;
    runtime.rebindUpstream();

    expect(directorySocket.readyState).toBe(3);
    expect(directorySocket.closeCalls.length).toBeGreaterThan(0);

    directorySocket.close();
    await runtime.close();
  });

  it('keeps the replacement upstream connected when the old reader reports its disconnect late', async () => {
    const server = new EventEmitter();
    let fetchCalls = 0;
    let releaseOld = () => {};
    const fetchImpl = vi.fn(async (_url, options) => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        // An orphaned survivor: its read ignores the abort and ends only when the old process lets go.
        let sent = false;
        const ended = new Promise(resolve => { releaseOld = resolve; });
        return {
          ok: true,
          body: {
            getReader: () => ({
              async cancel() {},
              async read() {
                if (!sent) {
                  sent = true;
                  return { value: new TextEncoder().encode(`id: ${INSTANCE}:1\ndata: {"id":"evt-1","type":"session.updated","properties":{"sessionID":"ses_1"}}\n\n`), done: false };
                }
                await ended;
                return { value: undefined, done: true };
              },
            }),
          },
        };
      }
      return createSseResponse({
        signal: options.signal,
        holdOpen: true,
        blocks: [`id: ${INSTANCE}:2\ndata: {"id":"evt-2","type":"session.updated","properties":{"sessionID":"ses_1"}}\n\n`],
      });
    });
    const globalHub = createGlobalMessageStreamHub({
      buildOpenCodeUrl: () => 'http://127.0.0.1:4096/api/event',
      getOpenCodeAuthHeaders: () => ({}),
      fetchImpl,
      upstreamReconnectDelayMs: 0,
    });
    const runtime = createMessageStreamWsRuntime({
      server,
      uiAuthController: null,
      isRequestOriginAllowed: async () => true,
      rejectWebSocketUpgrade() {
        throw new Error('upgrade should not be used in this test');
      },
      globalEventHub: globalHub,
      buildOpenCodeUrl: () => 'http://127.0.0.1:4096/api/event',
      getOpenCodeAuthHeaders: () => ({}),
      processForwardedEventPayload() {},
      wsClients: new Set(),
      heartbeatIntervalMs: 20,
      upstreamReconnectDelayMs: 0,
      fetchImpl,
    });

    const socket = new FakeSocket();
    runtime.wsServer.emit('connection', socket, { url: '/api/global/event/ws?heartbeat=20' });
    try {
      // Global frames carry an OpenChamber cursor wrapping OpenCode's `id:` line.
      await socket.waitForFrame((frame) => frame.type === 'event' && decodeOpenChamberCursor(frame.eventId)?.upstream === `${INSTANCE}:1`);
      runtime.rebindUpstream();
      await socket.waitForFrame((frame) => frame.type === 'event' && decodeOpenChamberCursor(frame.eventId)?.upstream === `${INSTANCE}:2`);

      // The old reader's loop ends only now, after the new reader is connected and the client ready.
      releaseOld();
      const sentBefore = socket.sent.length;
      const isIdleFrame = frame => frame.type === 'upstream-unavailable' || frame.payload?.type === 'openchamber:heartbeat';
      await socket.waitForFrame(frame => isIdleFrame(frame) && socket.sent.indexOf(frame) >= sentBefore);

      expect(globalHub.isConnected()).toBe(true);
      expect(socket.sent.filter(frame => frame.type === 'upstream-unavailable')).toEqual([]);
      expect(socket.sent.some(frame => frame.payload?.type === 'openchamber:heartbeat')).toBe(true);
    } finally {
      socket.close();
      await runtime.close();
      globalHub.stop();
    }
  });
});
