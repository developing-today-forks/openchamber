import { getRuntimeExtraHeadersSync, refreshLocalRuntimeUrlAuthToken, refreshRuntimeUrlAuthToken, setRuntimeAuthEndpoint, setRuntimeBearerToken, setRuntimeExtraHeaders } from '@openchamber/ui/lib/runtime-auth';
import { installRuntimeFetchBridge } from '@openchamber/ui/lib/runtime-fetch';
import { getRuntimeKey, initializeRuntimeEndpoint, subscribeRuntimeEndpointChanged } from '@openchamber/ui/lib/runtime-switch';
import { warmDesktopHostStatuses } from '@openchamber/ui/lib/desktopHostStatus';
import { restoreDesktopRelayRuntime } from '@openchamber/ui/lib/desktopRelayRestore';
import { getInjectedBootOutcome } from '@openchamber/ui/lib/desktopBoot';
import { configureRuntimeUrlResolver } from '@openchamber/ui/lib/runtime-url';
import { opencodeClient } from '@openchamber/ui/lib/opencode/client';
import { useNodesStore } from '@openchamber/ui/lib/locations/nodes-store';
import { createWebAPIs } from './api';


const HOST_STATUS_WARMUP_DELAY_MS = 3_000;

const sameOrigin = (left: string, right: string): boolean => {
  if (!left || !right) return false;
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
};

declare global {
  interface Window {
    __OPENCHAMBER_API_BASE_URL__?: string;
    __OPENCHAMBER_CLIENT_TOKEN__?: string;
    __OPENCHAMBER_RUNTIME_HEADERS__?: Record<string, string>;
    __OPENCHAMBER_LOCAL_ORIGIN__?: string;
    __OPENCHAMBER_RELAY_HOST_ID__?: string;
    __OPENCHAMBER_EXPLICIT_RUNTIME__?: boolean;
    __OPENCHAMBER_RUNTIME_KEY__?: string;
    __OPENCHAMBER_WINDOW_RUNTIME__?: Omit<RuntimeBootstrapConfig, 'runtimeHeaders'> & { requestHeaders?: Record<string, string> };
    __OPENCHAMBER_READ_RUNTIME_CONFIG__?: () => (Omit<RuntimeBootstrapConfig, 'runtimeHeaders'> & { requestHeaders?: Record<string, string> }) | null;

    __OPENCHAMBER_DESKTOP__?: {
      invoke?: (cmd: 'desktop_set_window_runtime_key', args: { runtimeKey: string; privateRelay: boolean }) => Promise<void>;
    };
  }
}

type RuntimeBootstrapConfig = {
  apiBaseUrl: string;
  clientToken: string;
  localOrigin: string;
  runtimeHeaders?: Record<string, string>;
  relayHostId: string;
  explicitRuntime: boolean;
  runtimeKey: string;
};

const readWindowRuntimeSnapshot = () => {
  if (window.__OPENCHAMBER_WINDOW_RUNTIME__) return window.__OPENCHAMBER_WINDOW_RUNTIME__;
  const reader = window.__OPENCHAMBER_READ_RUNTIME_CONFIG__;
  if (!reader) return null;
  try {
    const snapshot = reader();
    if (!snapshot) return null;
    window.__OPENCHAMBER_WINDOW_RUNTIME__ = snapshot;
    return snapshot;
  } catch {
    return null;
  }
};

export const readRuntimeBootstrapConfig = (): RuntimeBootstrapConfig => {
  const packaged = readWindowRuntimeSnapshot();
  if (packaged) return { ...packaged, runtimeHeaders: packaged.requestHeaders };
  const readString = (value: string | undefined): string => typeof value === 'string' ? value.trim() : '';

  return {
    apiBaseUrl: readString(window.__OPENCHAMBER_API_BASE_URL__),
    clientToken: readString(window.__OPENCHAMBER_CLIENT_TOKEN__),
    localOrigin: readString(window.__OPENCHAMBER_LOCAL_ORIGIN__),
    runtimeHeaders: window.__OPENCHAMBER_RUNTIME_HEADERS__,
    relayHostId: readString(window.__OPENCHAMBER_RELAY_HOST_ID__),
    explicitRuntime: window.__OPENCHAMBER_EXPLICIT_RUNTIME__ === true,
    runtimeKey: readString(window.__OPENCHAMBER_RUNTIME_KEY__),
  };
};



let desktopRelayRestoreReady: Promise<void> = Promise.resolve();
export const getDesktopRelayRestoreReady = (): Promise<void> => desktopRelayRestoreReady;

export type RuntimeConfigDeps = {
  getRuntimeExtraHeadersSync: typeof getRuntimeExtraHeadersSync;
  refreshLocalRuntimeUrlAuthToken: typeof refreshLocalRuntimeUrlAuthToken;
  refreshRuntimeUrlAuthToken: typeof refreshRuntimeUrlAuthToken;
  setRuntimeAuthEndpoint: typeof setRuntimeAuthEndpoint;
  setRuntimeBearerToken: typeof setRuntimeBearerToken;
  setRuntimeExtraHeaders: typeof setRuntimeExtraHeaders;
  installRuntimeFetchBridge: typeof installRuntimeFetchBridge;
  initializeRuntimeEndpoint: typeof initializeRuntimeEndpoint;
  getRuntimeKey: typeof getRuntimeKey;
  subscribeRuntimeEndpointChanged: typeof subscribeRuntimeEndpointChanged;
  warmDesktopHostStatuses: typeof warmDesktopHostStatuses;
  restoreDesktopRelayRuntime: typeof restoreDesktopRelayRuntime;
  getInjectedBootOutcome: typeof getInjectedBootOutcome;
  configureRuntimeUrlResolver: typeof configureRuntimeUrlResolver;
  reconnectToRuntimeBaseUrl: () => void;
  createWebAPIs: typeof createWebAPIs;
};

const defaultRuntimeConfigDeps: RuntimeConfigDeps = {
  getRuntimeExtraHeadersSync,
  refreshLocalRuntimeUrlAuthToken,
  refreshRuntimeUrlAuthToken,
  setRuntimeAuthEndpoint,
  setRuntimeBearerToken,
  setRuntimeExtraHeaders,
  installRuntimeFetchBridge,
  initializeRuntimeEndpoint,
  getRuntimeKey,
  subscribeRuntimeEndpointChanged,
  warmDesktopHostStatuses,
  restoreDesktopRelayRuntime,
  getInjectedBootOutcome,
  configureRuntimeUrlResolver,
  reconnectToRuntimeBaseUrl: () => { opencodeClient.reconnectToRuntimeBaseUrl(); },
  createWebAPIs,
};

export const createConfiguredWebAPIs = (overrides: Partial<RuntimeConfigDeps> = {}) => {
  const deps = { ...defaultRuntimeConfigDeps, ...overrides };
  const { apiBaseUrl, clientToken, localOrigin, runtimeHeaders, relayHostId, explicitRuntime, runtimeKey } = readRuntimeBootstrapConfig();
  const bootOutcome = deps.getInjectedBootOutcome();
  const desktopHostId = relayHostId || (bootOutcome?.target === 'remote' ? bootOutcome.hostId : '');

  const effectiveApiBaseUrl = relayHostId ? '' : apiBaseUrl;
  const urls = deps.configureRuntimeUrlResolver({
    apiBaseUrl: relayHostId ? '' : (apiBaseUrl || undefined),
    realtimeBaseUrl: relayHostId ? '' : (apiBaseUrl || undefined),
  });
  const isLocal = !relayHostId && Boolean(localOrigin) && (!apiBaseUrl || sameOrigin(apiBaseUrl, localOrigin));
  const before = deps.getRuntimeKey();
  deps.initializeRuntimeEndpoint({
    apiBaseUrl: effectiveApiBaseUrl,
    runtimeKey: runtimeKey || (isLocal ? 'local' : (desktopHostId ? `host:${desktopHostId}` : null)),
  });
  if (deps.getRuntimeKey() !== before) useNodesStore.getState().resetForRuntimeSwitch(deps.getRuntimeKey());

  const reportWindowRuntimeKey = (runtimeKey: string, privateRelay = false): void => {
    const key = runtimeKey.trim();
    const invoke = window.__OPENCHAMBER_DESKTOP__?.invoke;
    if (!key || !invoke) return;
    void invoke('desktop_set_window_runtime_key', { runtimeKey: key, privateRelay }).catch(() => {});
  };
  reportWindowRuntimeKey(deps.getRuntimeKey(), Boolean(relayHostId));
  deps.subscribeRuntimeEndpointChanged((detail) => reportWindowRuntimeKey(detail.runtimeKey, detail.privateRelay));
  if (window.__OPENCHAMBER_WINDOW_RUNTIME__ || relayHostId) {
    const authEndpoint: Parameters<typeof setRuntimeAuthEndpoint>[0] = {
      apiBaseUrl: effectiveApiBaseUrl,
      clientToken: relayHostId ? '' : clientToken,
      requestHeaders: relayHostId ? {} : runtimeHeaders,
      runtimeChanged: false,
    };
    if (relayHostId) authEndpoint.relayPending = true;
    deps.setRuntimeAuthEndpoint(authEndpoint);
  } else {
    deps.setRuntimeBearerToken(clientToken || null);
    deps.setRuntimeExtraHeaders(runtimeHeaders || null);
  }

  deps.reconnectToRuntimeBaseUrl();
  if (!relayHostId) {
    void deps.refreshRuntimeUrlAuthToken(effectiveApiBaseUrl || undefined).catch(() => {});
    if (localOrigin && !sameOrigin(effectiveApiBaseUrl, localOrigin) && Object.keys(deps.getRuntimeExtraHeadersSync()).length > 0) {
      void deps.refreshLocalRuntimeUrlAuthToken(localOrigin).catch(() => {});
    }
  }
  deps.installRuntimeFetchBridge();





  const restoreRelayRuntime = (): Promise<void> => {


    if (relayHostId) return deps.restoreDesktopRelayRuntime(relayHostId, { reconnectActive: true });

    if (explicitRuntime) return Promise.resolve();

    return deps.restoreDesktopRelayRuntime();
  };
  desktopRelayRestoreReady = Promise.race([
    restoreRelayRuntime().catch(() => {}),

    new Promise<void>((resolve) => { window.setTimeout(resolve, 10_000); }),
  ]).then(() => {


    deps.reconnectToRuntimeBaseUrl();
  });




  void desktopRelayRestoreReady.then(() => {
    window.setTimeout(() => { void deps.warmDesktopHostStatuses().catch(() => {}); }, HOST_STATUS_WARMUP_DELAY_MS);
  });
  return deps.createWebAPIs({ urls });
};
