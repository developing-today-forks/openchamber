import type { DesktopSettings } from '@/lib/desktop';
import type { SettingsJsonValue } from '@/lib/settings/parsers';
import { parseSettingsDocument } from '@/lib/settings/registry';

let pending: string[] = [];
const listeners = new Set<() => void>();

const noteSetAsideSettingsFiles = (payload: SettingsJsonValue): void => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const listed = payload.settingsFilesSetAside;
  const names = Array.isArray(listed)
    ? listed.filter((name): name is string => typeof name === 'string' && name.length > 0)
    : [];
  if (names.length === 0) return;
  pending = [...pending, ...names];
  for (const listener of listeners) listener();
};

export const parseServerSettingsPayload = (payload: SettingsJsonValue): DesktopSettings | null => {
  noteSetAsideSettingsFiles(payload);
  return parseSettingsDocument(payload);
};

export const takeSetAsideSettingsFiles = (): string[] => {
  const names = pending;
  pending = [];
  return names;
};

export const subscribeToSetAsideSettingsFiles = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
