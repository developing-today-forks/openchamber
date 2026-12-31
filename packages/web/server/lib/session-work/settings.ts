interface SessionWorkSettingsDocument {
  sessionWorkEnabled?: unknown;
  sessionWorkEntry?: unknown;
  sessionWorkIncludesPinned?: unknown;
  sessionDoneHintEnabled?: unknown;
}

/**
 * `sessionWorkEntry`: how sessions enter In work. `off` (only Track puts a
 * session in work), `every-message` (every sent message does), `jev` (Jev
 * reads each sent message and each finished turn and decides; without a
 * classification provider nothing enters, as with `off`).
 */
export type SessionWorkEntry = 'off' | 'every-message' | 'jev';

const SESSION_WORK_ENTRY_VALUES: ReadonlySet<unknown> = new Set<SessionWorkEntry>(['off', 'every-message', 'jev']);

const DEFAULT_SESSION_WORK_ENTRY: SessionWorkEntry = 'off';

export const isSessionWorkEntry = (value: unknown): value is SessionWorkEntry => SESSION_WORK_ENTRY_VALUES.has(value);

/**
 * The entry mode for a settings document. A document from before the setting
 * existed has none: until then every sent message put a session in work while
 * `sessionWorkEnabled` was on, so someone who had set that switch on keeps
 * that; everyone else gets the default.
 */
export const resolveSessionWorkEntry = (settings: SessionWorkSettingsDocument | null | undefined): SessionWorkEntry => {
  const entry = settings?.sessionWorkEntry;
  if (isSessionWorkEntry(entry)) return entry;
  return settings?.sessionWorkEnabled === true ? 'every-message' : DEFAULT_SESSION_WORK_ENTRY;
};

export const readWorkSettings = (settings: SessionWorkSettingsDocument | null | undefined) => ({
  enabled: settings?.sessionWorkEnabled !== false,
  pinnedInWork: settings?.sessionWorkIncludesPinned === true,
  doneHint: settings?.sessionDoneHintEnabled !== false,
});
