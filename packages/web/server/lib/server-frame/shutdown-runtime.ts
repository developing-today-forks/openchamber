import net from 'node:net';

// How long a handoff leaves idle keep-alive sockets open, so each can take one more request with
// `Connection: close` before it is closed. Long enough for a client polling every few milliseconds.
const HANDOFF_IDLE_GRACE_MS = 1000;
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { isBoolean } from '../shared/object-guards.js';
import { stopActiveCommands } from '../fs/exec-command.js';
import { finalWritesSettled } from '../nodes/final-writes.js';

const STEP_TIMEOUT_MS = 5_000;
const GUEST_SERVICES_TIMEOUT_MS = 15_000;
const BEFORE_OPENCODE_TIMEOUT_MS = 22_000;
const TERMINAL_KILL_MS = 1_500;
const TERMINALS_MIN_MS = 3_000;
const OPENCODE_STOP_TIMEOUT_MS = 9_000;
const WHOLE_TIMEOUT_MS = 30_000;
const SERVER_CLOSE_MIN_MS = 1_000;

type Cleanup = () => void | Promise<void | object>;
type Stop = { stop: Cleanup };
type OptionalStop = Partial<Stop> | null;
type Close = { close: Cleanup };
type Timer = ReturnType<typeof setInterval>;

export interface ShutdownOptions {
  exitProcess?: boolean;
  // A self-handoff successor already serves this socket.
  handoff?: boolean;
  // A supervisor stop (SIGTERM) leaves OpenCode running for the next start.
  keepOpenCode?: boolean;
}

interface ShutdownDependencies {
  process: Pick<NodeJS.Process, 'exit'>;
  shutdownTimeoutMs: number;
  getExitOnShutdown: () => boolean;
  getIsShuttingDown: () => boolean;
  setIsShuttingDown: (value: boolean) => void;
  syncToHmrState: Cleanup;
  openCodeWatcherRuntime: Stop;
  chatDirectoryCleanupRuntime?: Stop | null;
  sessionRuntime: { dispose: Cleanup };
  sessionAssistRuntime?: OptionalStop;
  sessionWorkRuntime?: OptionalStop;
  sessionGoalRuntime?: OptionalStop;
  contextObligatoryRuntime?: OptionalStop;
  sessionWarmingRuntime?: OptionalStop;
  sessionTodosRuntime?: OptionalStop;
  usageHistoryRuntime?: OptionalStop;
  openChamberAccountRuntime?: OptionalStop;
  autoReviewRuntime?: OptionalStop;
  prWatchRuntime?: OptionalStop;
  extensionWaitsRuntime?: OptionalStop;
  laterPagesRuntime?: OptionalStop;
  sessionLead?: OptionalStop;
  mergeFollowRuntime?: OptionalStop;
  messageQueueRuntime?: OptionalStop;
  goalSpecJobRuntime?: OptionalStop;
  dispatchResultsRuntime?: OptionalStop;
  workflowRuntime?: { shutdown: Cleanup } | null;
  messageSearchRuntime?: OptionalStop;
  scheduledTasksRuntime?: OptionalStop;
  getHealthCheckInterval: () => Timer | null;
  clearHealthCheckInterval: (value: Timer) => void;
  getTerminalRuntime: () => { shutdown: (limitMs?: number) => void | Promise<void> } | null;
  setTerminalRuntime: (value: null) => void;
  getMessageStreamRuntime: () => Close | null;
  setMessageStreamRuntime: (value: null) => void;
  shouldSkipOpenCodeStop: () => boolean;
  getOpenCodePort: () => number | null;
  getOpenCodeProcess: () => Close | null;
  setOpenCodeProcess: (value: null) => void;
  waitForPortRelease: (port: number | null, timeoutMs: number) => Promise<boolean>;
  // Closes OpenCode processes left draining by a handoff (draining-opencode.js).
  closeDrainingOpenCode?: () => void | Promise<void>;
  // Why a supervisor stop must stop OpenCode after all (lifecycle `describeAdoptionBlocker`).
  describeOpenCodeAdoptionBlocker?: () => string | null;
  getServer: () => Server | null;
  getUiAuthController: () => { dispose: Cleanup } | null;
  setUiAuthController: (value: null) => void;
  getActiveTunnelController: () => Stop | null;
  setActiveTunnelController: (value: null) => void;
  tunnelAuthController: { clearActiveTunnel: Cleanup };
  beginGuestServiceShutdown: Cleanup;
  stopAllGuestServices: Cleanup;
  extensionServiceLifetime?: OptionalStop;
  extensionSessionEvents?: OptionalStop;
  getGuestSurfaceRuntime: () => Stop | null;
  getRealtimeProxyRuntime: () => Stop | null;
  getDictationRuntime: () => Stop | null;
  getRelayService: () => Stop | null;
  getServerAccount: () => { dispose: Cleanup } | null;
  getRelayReconcileTimer: () => Timer | null;
  getSpacesHost?: () => Close | null;
  stopAccountSync?: Cleanup;
  stopFolderWatches?: Cleanup;
  stopExecCommands?: Cleanup;
}

const finishWithin = async (name: string, cleanup: Cleanup, timeoutMs: number): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = Math.max(0, timeoutMs);
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[shutdown] ${name} did not stop within ${(limit / 1000).toFixed(1)} s, going on without it`);
      resolve(false);
    }, limit);
  });
  try {
    return await Promise.race([Promise.resolve(cleanup()).then(() => true), expired]);
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
};

export const createGracefulShutdownRuntime = (dependencies: ShutdownDependencies) => {
  const {
    process,
    shutdownTimeoutMs,
    getExitOnShutdown,
    getIsShuttingDown,
    setIsShuttingDown,
    syncToHmrState,
    openCodeWatcherRuntime,
    chatDirectoryCleanupRuntime,
    sessionRuntime,
    sessionAssistRuntime,
    sessionWorkRuntime,
    sessionGoalRuntime,
    contextObligatoryRuntime,
    sessionWarmingRuntime,
    sessionTodosRuntime,
    usageHistoryRuntime,
    openChamberAccountRuntime,
    autoReviewRuntime,
    prWatchRuntime,
    extensionWaitsRuntime = null,
    laterPagesRuntime,
    sessionLead,
    mergeFollowRuntime,
    messageQueueRuntime,
    goalSpecJobRuntime,
    dispatchResultsRuntime,
    workflowRuntime = null,
    messageSearchRuntime,
    scheduledTasksRuntime,
    getHealthCheckInterval,
    clearHealthCheckInterval,
    getTerminalRuntime,
    setTerminalRuntime,
    getMessageStreamRuntime,
    setMessageStreamRuntime,
    shouldSkipOpenCodeStop,
    getOpenCodePort,
    getOpenCodeProcess,
    setOpenCodeProcess,
    waitForPortRelease,
    closeDrainingOpenCode,
    describeOpenCodeAdoptionBlocker,
    getServer,
    getUiAuthController,
    setUiAuthController,
    getActiveTunnelController,
    setActiveTunnelController,
    tunnelAuthController,
    beginGuestServiceShutdown,
    stopAllGuestServices,
    extensionServiceLifetime,
    extensionSessionEvents,
    getGuestSurfaceRuntime,
    getRealtimeProxyRuntime,
    getDictationRuntime,
    getRelayService,
    getServerAccount,
    getRelayReconcileTimer,
    getSpacesHost = () => null,
    stopAccountSync = () => {},
    stopFolderWatches = () => {},
    stopExecCommands = stopActiveCommands,
  } = dependencies;

  let shutdownPromise: Promise<void> | null = null;
  const serverConnections = new Set<Socket>();
  const busySocketRequests = new Map<Socket, number>();
  let closingHttpServer = false;
  // Set once this process has stopped accepting. Requests already on open connections still get
  // answers, each with `Connection: close`, so keep-alive clients move to whichever process accepts next.
  let acceptingStopped = false;
  let listenerClosed: Promise<boolean> | null = null;

  const trackServerConnections = (server: Server) => {
    const onConnection = (socket: Socket) => {
      if (closingHttpServer) {
        socket.destroy();
        return;
      }
      serverConnections.add(socket);
      socket.once('close', () => {
        serverConnections.delete(socket);
        busySocketRequests.delete(socket);
      });
    };
    const onRequest = (request: IncomingMessage, response: ServerResponse) => {
      const socket = request.socket;
      if (acceptingStopped) response.setHeader('Connection', 'close');
      busySocketRequests.set(socket, (busySocketRequests.get(socket) ?? 0) + 1);
      response.once('close', () => {
        const remaining = (busySocketRequests.get(socket) ?? 1) - 1;
        if (remaining > 0) busySocketRequests.set(socket, remaining);
        else busySocketRequests.delete(socket);
      });
    };
    server.on('connection', onConnection);
    server.on('request', onRequest);
    server.once('close', () => {
      server.off('connection', onConnection);
      server.off('request', onRequest);
    });
  };

  // Stops this process from accepting. When a successor holds the same listening socket, the socket
  // stays open and connections queued in the kernel go to the successor.
  // With keepIdleConnections, only the listener closes: http.Server.close() would also destroy idle
  // keep-alive sockets at once, and a client may be writing on one of them at that moment. Those sockets
  // instead answer their next request with `Connection: close`, and the drain closes them after a grace.
  const stopAccepting = (server: Server, { keepIdleConnections = false } = {}) => {
    acceptingStopped = true;
    if (!listenerClosed) {
      listenerClosed = new Promise<boolean>((resolve) => {
        const onClosed = () => {
          console.log('HTTP server closed');
          resolve(true);
        };
        if (keepIdleConnections) net.Server.prototype.close.call(server, onClosed);
        else server.close(onClosed);
      });
    }
    return listenerClosed;
  };

  // Stops accepting connections, then lets sockets with an in-flight HTTP request finish for up to
  // limitMs. Idle keep-alive and upgraded sockets are cut at once, or after idleGraceMs on a
  // handoff: their owning runtimes were stopped above, and net.Server.close() cannot complete while an
  // upgraded socket is open.
  const drainHttpServer = async (server: Server, { limitMs, idleGraceMs = 0 }: { limitMs: number; idleGraceMs?: number }) => {
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const closed = stopAccepting(server, { keepIdleConnections: idleGraceMs > 0 });
    const idleSweepAt = Date.now() + idleGraceMs;
    const sweepIdleSockets = () => {
      if (Date.now() < idleSweepAt) return;
      server.closeIdleConnections?.();
      for (const socket of serverConnections) {
        if (!busySocketRequests.has(socket)) socket.destroy();
      }
    };
    sweepIdleSockets();
    const sweepTimer = setInterval(sweepIdleSockets, 100);
    const drained = await Promise.race([
      closed,
      new Promise((resolve) => {
        graceTimer = setTimeout(() => resolve(false), limitMs);
      }),
    ]);
    clearInterval(sweepTimer);
    clearTimeout(graceTimer);
    if (!drained) {
      console.warn('Server close timeout reached, forcing shutdown');
      server.closeAllConnections?.();
      for (const socket of serverConnections) socket.destroy();
    }
  };

  // A check that throws cannot vouch for the next start either.
  const readAdoptionBlocker = () => {
    try {
      return describeOpenCodeAdoptionBlocker?.() ?? null;
    } catch (error) {
      return `the running OpenCode could not be checked: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  const stopManagedOpenCode = async ({ handoff = false, keepOpenCode = false }: ShutdownOptions) => {
    // A supervisor stop keeps OpenCode for the next start only when that start
    // can adopt it as it is. A self-handoff successor has already adopted it.
    const adoptionBlocker = keepOpenCode && !handoff ? readAdoptionBlocker() : null;
    if (shouldSkipOpenCodeStop()) {
      console.log('Skipping OpenCode shutdown (external server)');
      return;
    }
    if (keepOpenCode && !adoptionBlocker) {
      console.log('Leaving OpenCode running for the next start to adopt');
      return;
    }
    if (adoptionBlocker) console.warn(`Stopping OpenCode instead of leaving it for the next start: ${adoptionBlocker}`);
    if (closeDrainingOpenCode) {
      await finishWithin('draining OpenCode', closeDrainingOpenCode, OPENCODE_STOP_TIMEOUT_MS);
    }
    const portToRelease = getOpenCodePort();
    const openCodeProcess = getOpenCodeProcess();
    if (openCodeProcess) {
      console.log('Stopping OpenCode process...');
      await finishWithin('OpenCode', async () => {
        try {
          await openCodeProcess.close();
        } catch (error) {
          console.warn('Error closing OpenCode process:', error);
        }
      }, OPENCODE_STOP_TIMEOUT_MS);
      setOpenCodeProcess(null);
    }
    if (!(await waitForPortRelease(portToRelease, 5000))) {
      console.warn(`Timed out waiting for OpenCode port ${portToRelease} to be released during shutdown`);
    }
  };

  let openCodeStop: Promise<void> | null = null;
  const stopOpenCode = (options: ShutdownOptions) => (openCodeStop ??= stopManagedOpenCode(options));

  const runShutdown = async (options: ShutdownOptions = {}) => {
    if (getIsShuttingDown()) return;

    setIsShuttingDown(true);
    beginGuestServiceShutdown();
    extensionSessionEvents?.stop?.();
    extensionServiceLifetime?.stop?.();
    extensionWaitsRuntime?.stop?.();
    laterPagesRuntime?.stop?.();
    sessionLead?.stop?.();
    syncToHmrState();
    console.log('Starting graceful shutdown...');
    const startedAt = Date.now();
    const beforeOpenCode = startedAt + BEFORE_OPENCODE_TIMEOUT_MS;
    const exitProcess = isBoolean(options.exitProcess) ? options.exitProcess : getExitOnShutdown();

    // A handoff stops accepting before any runtime stops, so no new request reaches a stopped runtime.
    // The successor already serves this socket; only requests on open connections still come here.
    const server = getServer();
    const handoff = options.handoff === true;
    if (handoff && server) stopAccepting(server, { keepIdleConnections: true });

    const cleanupOperations: [name: string, cleanup: Cleanup, timeoutMs?: number][] = [
      ['running commands', stopExecCommands],
      ['relay timer', () => clearInterval(getRelayReconcileTimer() ?? undefined)],
      ['extension pages', () => getGuestSurfaceRuntime()?.stop()],
      ['realtime proxy', () => getRealtimeProxyRuntime()?.stop()],
      ['isolated spaces', () => getSpacesHost()?.close()],
      ['server account', () => getServerAccount()?.dispose()],
      ['final writes', finalWritesSettled],
      ['relay', () => getRelayService()?.stop()],
      ['dictation', () => getDictationRuntime()?.stop()],
      ['account sync', stopAccountSync],
      ['folder watches', stopFolderWatches],
      ['chat folders', () => chatDirectoryCleanupRuntime?.stop()],
      ['OpenCode events', () => openCodeWatcherRuntime.stop()],
      ['sessions', () => sessionRuntime.dispose()],
      ['session assist', () => sessionAssistRuntime?.stop?.()],
      ['session work', () => sessionWorkRuntime?.stop?.()],
      ['session goals', () => sessionGoalRuntime?.stop?.()],
      ['required context', () => contextObligatoryRuntime?.stop?.()],
      ['session warming', () => sessionWarmingRuntime?.stop?.()],
      ['session todos', () => sessionTodosRuntime?.stop?.()],
      ['usage history', () => usageHistoryRuntime?.stop?.()],
      ['OpenChamber account', () => openChamberAccountRuntime?.stop?.()],
      ['auto review', () => autoReviewRuntime?.stop?.()],
      ['pull request watch', () => prWatchRuntime?.stop?.()],
      ['merge follow', () => mergeFollowRuntime?.stop?.()],
      ['message queue', () => messageQueueRuntime?.stop?.()],
      ['goal spec jobs', () => goalSpecJobRuntime?.stop?.()],
      ['dispatch results', () => dispatchResultsRuntime?.stop?.()],
      ['workflows', () => workflowRuntime?.shutdown()],
      ['message search', () => messageSearchRuntime?.stop?.()],
      ['scheduled tasks', () => scheduledTasksRuntime?.stop?.()],
      ['extension services', stopAllGuestServices, GUEST_SERVICES_TIMEOUT_MS],
    ];
    for (const [name, cleanup, timeoutMs = STEP_TIMEOUT_MS] of cleanupOperations) {
      const finished = await finishWithin(name, cleanup, Math.min(timeoutMs, beforeOpenCode - Date.now()));
      if (!finished) stopOpenCode(options).catch(() => undefined);
    }

    const healthCheckInterval = getHealthCheckInterval();
    if (healthCheckInterval) {
      clearHealthCheckInterval(healthCheckInterval);
    }

    const terminalRuntime = getTerminalRuntime();
    if (terminalRuntime) {
      const timeLeft = Math.max(TERMINALS_MIN_MS, beforeOpenCode - Date.now());
      await finishWithin('terminals', () => terminalRuntime.shutdown(timeLeft - TERMINAL_KILL_MS), timeLeft);
      setTerminalRuntime(null);
    }

    const messageStreamRuntime = getMessageStreamRuntime();
    if (messageStreamRuntime) {
      await finishWithin('message stream', () => messageStreamRuntime.close(), Math.min(STEP_TIMEOUT_MS, beforeOpenCode - Date.now()));
      setMessageStreamRuntime(null);
    }

    await stopOpenCode(options);

    if (server) {
      closingHttpServer = true;
      const closeLimitMs = Math.max(SERVER_CLOSE_MIN_MS, Math.min(shutdownTimeoutMs, startedAt + WHOLE_TIMEOUT_MS - Date.now()));
      await drainHttpServer(server, { limitMs: closeLimitMs, idleGraceMs: handoff ? HANDOFF_IDLE_GRACE_MS : 0 });
    }

    const uiAuthController = getUiAuthController();
    if (uiAuthController) {
      uiAuthController.dispose();
      setUiAuthController(null);
    }

    const activeTunnelController = getActiveTunnelController();
    if (activeTunnelController) {
      console.log('Stopping active tunnel...');
      activeTunnelController.stop();
      setActiveTunnelController(null);
      tunnelAuthController.clearActiveTunnel();
    }

    console.log('Graceful shutdown complete');
    if (exitProcess) {
      process.exit(0);
    }
  };

  const gracefulShutdown = (options: ShutdownOptions = {}) => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = runShutdown(options);
    return shutdownPromise;
  };

  return {
    gracefulShutdown,
    trackServerConnections,
  };
};
