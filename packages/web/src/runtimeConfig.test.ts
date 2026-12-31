import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { createConfiguredWebAPIs, readRuntimeBootstrapConfig } from './runtimeConfig';
import type { RuntimeConfigDeps } from './runtimeConfig';
import type { RuntimeEndpointChangedDetail } from '@openchamber/ui/lib/runtime-switch';

// Dependency seams: the side-effecting runtime collaborators are injected
// into createConfiguredWebAPIs instead of mocked at the module boundary.
// The URL resolver, boot-outcome reader, and Web API factory stay real.
const initializeRuntimeEndpoint = vi.fn();
const runtimeChangeSubscribers: Array<(detail: RuntimeEndpointChangedDetail) => void> = [];
const restoreDesktopRelayRuntime = vi.fn(() => Promise.resolve());
const refreshRuntimeUrlAuthToken = vi.fn(() => Promise.resolve(''));
const setRuntimeAuthEndpoint = vi.fn();

const testDeps: Partial<RuntimeConfigDeps> = {
  getRuntimeExtraHeadersSync: () => ({}),
  refreshLocalRuntimeUrlAuthToken: () => Promise.resolve(''),
  refreshRuntimeUrlAuthToken,
  setRuntimeAuthEndpoint,
  setRuntimeBearerToken: () => {},
  setRuntimeExtraHeaders: () => {},
  installRuntimeFetchBridge: () => {},
  initializeRuntimeEndpoint,
  warmDesktopHostStatuses: () => Promise.resolve(),
  restoreDesktopRelayRuntime,
  reconnectToRuntimeBaseUrl: () => {},
  getRuntimeKey: () => 'local',
  subscribeRuntimeEndpointChanged: (callback) => {
    runtimeChangeSubscribers.push(callback);
    return () => {};
  },
};


const originalWindow = globalThis.window;

/** The window surface the runtime-config reader touches in these tests. */
interface RuntimeWindowStub {
  location: { origin: string; search: string };
  setTimeout: (callback: () => void, delay?: number) => number;
  parent?: RuntimeWindowStub;
  __OPENCHAMBER_API_BASE_URL__?: string;
  __OPENCHAMBER_CLIENT_TOKEN__?: string;
  __OPENCHAMBER_LOCAL_ORIGIN__?: string;
  __OPENCHAMBER_RUNTIME_HEADERS__?: Record<string, string>;
  __OPENCHAMBER_RELAY_HOST_ID__?: string;
  __OPENCHAMBER_EXPLICIT_RUNTIME__?: boolean;
  __OPENCHAMBER_RUNTIME_KEY__?: string;
  __OPENCHAMBER_WINDOW_RUNTIME__?: Window['__OPENCHAMBER_WINDOW_RUNTIME__'];
  __OPENCHAMBER_DESKTOP_BOOT_OUTCOME__?: {
    target: string;
    status: string;
    hostId: string;
    url: string;
    localAvailable: boolean;
  };
  __OPENCHAMBER_DESKTOP__?: {
    invoke: (command: string, args?: Record<string, string | boolean>) => Promise<void>;
  };
}

const installWindow = (value: RuntimeWindowStub) => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value,
  });
};

const makeWindow = (search = ''): RuntimeWindowStub => {
  const value: RuntimeWindowStub = {
    location: { origin: 'openchamber-ui://app', search },
    setTimeout: vi.fn(() => 1),
  };
  value.parent = value;
  return value;
};

beforeEach(() => {
  vi.clearAllMocks();
  installWindow(makeWindow());
});

afterAll(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: originalWindow,
  });
});

describe('readRuntimeBootstrapConfig', () => {
  test('reads the runtime injected into the current window', () => {
    const current = makeWindow();
    current.__OPENCHAMBER_API_BASE_URL__ = ' https://remote.example.com ';
    current.__OPENCHAMBER_CLIENT_TOKEN__ = ' remote-token ';
    current.__OPENCHAMBER_LOCAL_ORIGIN__ = ' http://127.0.0.1:3000 ';
    current.__OPENCHAMBER_RUNTIME_HEADERS__ = { 'x-openchamber-relay': 'relay-value' };
    current.__OPENCHAMBER_RELAY_HOST_ID__ = ' remote-host ';
    installWindow(current);

    expect(readRuntimeBootstrapConfig()).toEqual({
      apiBaseUrl: 'https://remote.example.com',
      clientToken: 'remote-token',
      localOrigin: 'http://127.0.0.1:3000',
      runtimeHeaders: { 'x-openchamber-relay': 'relay-value' },
      relayHostId: 'remote-host',
      explicitRuntime: false,
      runtimeKey: '',
    });
  });

  test('does not read runtime credentials directly from a parent window', () => {
    const parent = makeWindow();
    parent.__OPENCHAMBER_API_BASE_URL__ = 'https://remote.example.com';
    parent.__OPENCHAMBER_CLIENT_TOKEN__ = 'remote-token';
    const child = makeWindow();
    child.parent = parent;
    installWindow(child);

    expect(readRuntimeBootstrapConfig()).toEqual({
      apiBaseUrl: '',
      clientToken: '',
      localOrigin: '',
      runtimeHeaders: undefined,
      relayHostId: '',
      explicitRuntime: false,
      runtimeKey: '',
    });
  });
});

describe('createConfiguredWebAPIs', () => {
  test('uses the configured desktop host id across changing SSH tunnel URLs', () => {
    const current = makeWindow();
    current.__OPENCHAMBER_DESKTOP_BOOT_OUTCOME__ = {
      target: 'remote',
      status: 'ok',
      hostId: 'ssh-castle',
      url: 'http://127.0.0.1:62545',
      localAvailable: true,
    };
    current.__OPENCHAMBER_API_BASE_URL__ = 'http://127.0.0.1:62545';
    current.__OPENCHAMBER_LOCAL_ORIGIN__ = 'http://127.0.0.1:3901';
    installWindow(current);

    createConfiguredWebAPIs(testDeps);

    expect(initializeRuntimeEndpoint).toHaveBeenCalledWith({
      apiBaseUrl: 'http://127.0.0.1:62545',
      runtimeKey: 'host:ssh-castle',
    });
  });

  test('a window opened for an explicit instance keeps its runtime instead of the default host', () => {
    const current = makeWindow();
    current.__OPENCHAMBER_API_BASE_URL__ = 'http://127.0.0.1:3901';
    current.__OPENCHAMBER_LOCAL_ORIGIN__ = 'http://127.0.0.1:3901';
    current.__OPENCHAMBER_EXPLICIT_RUNTIME__ = true;
    installWindow(current);

    createConfiguredWebAPIs(testDeps);

    expect(restoreDesktopRelayRuntime).not.toHaveBeenCalled();
  });

  test('a relay-capable explicit window still restores through its injected host id without refreshing URL auth against local', () => {
    const current = makeWindow();
    current.__OPENCHAMBER_API_BASE_URL__ = 'http://127.0.0.1:3901';
    current.__OPENCHAMBER_LOCAL_ORIGIN__ = 'http://127.0.0.1:3901';
    current.__OPENCHAMBER_CLIENT_TOKEN__ = 'paired-secret';
    current.__OPENCHAMBER_RUNTIME_HEADERS__ = { 'X-Paired': 'secret' };
    current.__OPENCHAMBER_RELAY_HOST_ID__ = 'relay-host';
    current.__OPENCHAMBER_EXPLICIT_RUNTIME__ = true;
    installWindow(current);

    createConfiguredWebAPIs(testDeps);

    expect(setRuntimeAuthEndpoint).toHaveBeenCalledWith({
      apiBaseUrl: '',
      clientToken: '',
      requestHeaders: {},
      runtimeChanged: false,
      relayPending: true,
    });
    expect(refreshRuntimeUrlAuthToken).not.toHaveBeenCalled();
    expect(restoreDesktopRelayRuntime).toHaveBeenCalledWith('relay-host', { reconnectActive: true });
  });

  test('the main window still restores the default host', () => {
    const current = makeWindow();
    current.__OPENCHAMBER_API_BASE_URL__ = 'http://127.0.0.1:3901';
    current.__OPENCHAMBER_LOCAL_ORIGIN__ = 'http://127.0.0.1:3901';
    installWindow(current);

    createConfiguredWebAPIs(testDeps);

    expect(restoreDesktopRelayRuntime).toHaveBeenCalledWith();
  });

  test('rehydrates the window-specific runtime identity with its endpoint', () => {
    const current = makeWindow();
    current.__OPENCHAMBER_API_BASE_URL__ = 'https://old.example';
    current.__OPENCHAMBER_RUNTIME_KEY__ = 'host:old';
    current.__OPENCHAMBER_RUNTIME_HEADERS__ = { 'X-Old': 'old-secret' };
    current.__OPENCHAMBER_WINDOW_RUNTIME__ = {
      apiBaseUrl: 'https://switched.example/prefix',
      clientToken: '',
      requestHeaders: {},
      localOrigin: '',
      relayHostId: '',
      runtimeKey: 'host:switched',
      explicitRuntime: true,
    };
    installWindow(current);

    createConfiguredWebAPIs(testDeps);

    expect(initializeRuntimeEndpoint).toHaveBeenCalledWith({
      apiBaseUrl: 'https://switched.example/prefix',
      runtimeKey: 'host:switched',
    });
    // Naming the endpoint is what stops the fallback to the injected headers of the old server.
    expect(setRuntimeAuthEndpoint).toHaveBeenCalledWith({
      apiBaseUrl: 'https://switched.example/prefix', clientToken: '', requestHeaders: {}, runtimeChanged: false,
    });
    expect(restoreDesktopRelayRuntime).not.toHaveBeenCalled();
  });

  test('reports the runtime key and transport to the desktop shell', () => {
    const invoke = vi.fn(() => Promise.resolve());
    const current = makeWindow();
    current.__OPENCHAMBER_API_BASE_URL__ = 'http://127.0.0.1:3901';
    current.__OPENCHAMBER_LOCAL_ORIGIN__ = 'http://127.0.0.1:3902';
    current.__OPENCHAMBER_DESKTOP__ = { invoke };
    installWindow(current);

    createConfiguredWebAPIs(testDeps);

    expect(invoke).toHaveBeenCalledWith('desktop_set_window_runtime_key', { runtimeKey: 'local', privateRelay: false });
    runtimeChangeSubscribers.at(-1)?.({ apiBaseUrl: '', previousApiBaseUrl: '', runtimeKey: 'host:abc123', previousRuntimeKey: 'local', privateRelay: true });
    expect(invoke).toHaveBeenLastCalledWith('desktop_set_window_runtime_key', { runtimeKey: 'host:abc123', privateRelay: true });
    runtimeChangeSubscribers.at(-1)?.({ apiBaseUrl: '', previousApiBaseUrl: '', runtimeKey: 'host:abc123', previousRuntimeKey: 'host:abc123', privateRelay: false });
    expect(invoke).toHaveBeenLastCalledWith('desktop_set_window_runtime_key', { runtimeKey: 'host:abc123', privateRelay: false });
  });

  test('skips the runtime key report when the desktop bridge is absent', () => {
    const current = makeWindow();
    current.__OPENCHAMBER_API_BASE_URL__ = 'http://127.0.0.1:3901';
    current.__OPENCHAMBER_LOCAL_ORIGIN__ = 'http://127.0.0.1:3902';
    installWindow(current);

    expect(() => createConfiguredWebAPIs(testDeps)).not.toThrow();
  });
});
