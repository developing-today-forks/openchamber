/**
 * Whether OpenCode's database looks broken, judged from reads other modules
 * already make. On 2026-12-14 a test truncated the live database in place
 * through an inherited `OPENCODE_DB` (`lead/recovery/2026-12-15/CAUSE.md`), and
 * for two hours the session list answered 400 and health checks failed while
 * the only trace was a log line repeated every few seconds. This module turns
 * those reads into one state that `/health` reports and the UI shows as a
 * banner, and announces the change once as a notification.
 *
 * A read whose error names a database failure (SQLite corruption or I/O) is
 * failing at once; any other failure counts only after `threshold` in a row
 * from the same source, so one timeout during a restart stays quiet. A source
 * recovers on its own next success.
 */

export type DatabaseHealthSource = 'session-list' | 'health-check';
export type DatabaseReadResult = { ok: true } | { ok: false; detail: string };
export type OpenCodeDatabaseHealth =
  | { state: 'ok' }
  | { state: 'failing'; since: string; reason: string };

interface DatabaseHealthOptions {
  onFailing: (health: Extract<OpenCodeDatabaseHealth, { state: 'failing' }>) => void;
  onRecovered: () => void;
  now?: () => number;
  threshold?: number;
}

const DATABASE_ERROR = /database disk image is malformed|file is not a database|disk I\/O error|SQLITE_(?:CORRUPT|IOERR|NOTADB)/i;
const DETAIL_LIMIT = 200;
const SOURCE_LABEL = {
  'session-list': 'the session list',
  'health-check': 'the health check',
} satisfies Record<DatabaseHealthSource, string>;

export const namesDatabaseError = (detail: string) => DATABASE_ERROR.test(detail);

export const createOpenCodeDatabaseHealth = ({ onFailing, onRecovered, now = Date.now, threshold = 3 }: DatabaseHealthOptions) => {
  const failures = new Map<DatabaseHealthSource, { count: number; databaseError: boolean; detail: string }>();
  let current: OpenCodeDatabaseHealth = { state: 'ok' };

  const reasonFor = (source: DatabaseHealthSource, failure: { count: number; databaseError: boolean; detail: string }) => {
    const detail = failure.detail.slice(0, DETAIL_LIMIT);
    return failure.databaseError
      ? `OpenCode reports a database error in ${SOURCE_LABEL[source]}: ${detail}`
      : `${SOURCE_LABEL[source]} failed ${failure.count} times in a row: ${detail}`;
  };

  const failingSource = () => {
    for (const [source, failure] of failures) {
      if (failure.databaseError || failure.count >= threshold) return { source, failure };
    }
    return null;
  };

  const report = (source: DatabaseHealthSource, result: DatabaseReadResult) => {
    if (result.ok) failures.delete(source);
    else {
      const previous = failures.get(source);
      failures.set(source, {
        count: (previous?.count ?? 0) + 1,
        databaseError: (previous?.databaseError ?? false) || namesDatabaseError(result.detail),
        detail: result.detail,
      });
    }
    const failing = failingSource();
    if (failing && current.state === 'ok') {
      current = { state: 'failing', since: new Date(now()).toISOString(), reason: reasonFor(failing.source, failing.failure) };
      onFailing(current);
    } else if (failing && current.state === 'failing') {
      current = { ...current, reason: reasonFor(failing.source, failing.failure) };
    } else if (!failing && current.state === 'failing') {
      current = { state: 'ok' };
      onRecovered();
    }
  };

  return {
    report,
    snapshot: (): OpenCodeDatabaseHealth => current,
  };
};

type Notify = (payload: { title: string; body: string; tag: string; kind: string; showWhenFocused: boolean }) => void;

/** The server's instance: a failure is logged loudly and announced once as a desktop and in-app notification. */
export const createAnnouncedOpenCodeDatabaseHealth = ({ notify }: { notify: Notify }) => createOpenCodeDatabaseHealth({
  onFailing: ({ reason }) => {
    console.error(`[opencode-database] OpenCode's database looks broken; sessions may be missing or unreadable. ${reason}`);
    notify({
      title: 'OpenCode database problem',
      body: 'OpenCode cannot read its sessions. Stop other OpenCode processes and do not delete anything until it is fixed.',
      tag: 'opencode-database',
      kind: 'opencode-database',
      showWhenFocused: true,
    });
  },
  onRecovered: () => console.log('[opencode-database] OpenCode reads its sessions again'),
});
