import type { DesktopSettings } from '@/lib/desktop';
import type { SettingsSyncedDetail } from '@/lib/persistence';

const listeners = new Set<() => void>();

export const subscribeToSettingsSynced = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const notifySettingsSynced = (): void => {
  for (const listener of listeners) listener();
};

export const dispatchSettingsSynced = (settings: DesktopSettings, bootstrap: boolean, adoptTheme = bootstrap): void => {
  if (typeof window === 'undefined') {
    return;
  }
  // Events are constructed from the dispatch target's own realm: the global
  // constructors can belong to a different window than the current one (a
  // webview, or a test file that replaced the globals), and a window rejects
  // an event created by another realm's constructor.
  window.dispatchEvent(new (window.CustomEvent ?? CustomEvent)<SettingsSyncedDetail>('openchamber:settings-synced', {
    detail: { settings, bootstrap, adoptTheme },
  }));
  notifySettingsSynced();
};
