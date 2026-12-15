/**
 * Read-only telemetry for OpenCode model pools, from OpenCode's own
 * route_attempt read API (`GET /api/route/attempts/stats` and
 * `GET /api/route/attempts`, opencode#2497/#2795). The server owns the
 * ledger now; this module used to open `opencode.db` directly and run the
 * same aggregates as SQL. No prompts or responses are stored in the ledger
 * (only exact error tags, codes, statuses, truncated messages, timings and
 * token counts), so reading it needs no enterprise gate — though bodies are
 * only present when a request opted in, and messages are truncated at the
 * source.
 *
 * Anything missing (OpenCode unreachable, a stock OpenCode without the
 * routing tables) reads as `{ available: false }`, never as an empty report.
 *
 * The direct-database helpers below (`openRouteDb`, `resolveOpenCodeDbPath`)
 * remain for `route-rules-routes.js`'s wait estimator, whose per-target
 * cooldown samples no API shape serves. Per-message attribution used to
 * need them too; it rides the attribution endpoint below since
 * opencode#2961 / openchamber#3057.
 */
import fs from 'node:fs';
import path from 'node:path';

import { keyNamesTarget } from './model-routes.js';
import { resolveOpenCodeDataDir } from './route-overrides-store.js';
import { readBoundedResponseText } from '../shared/response-body.js';

// Successful telemetry replies are bounded while streaming: the 30-second
// timeout limits duration, not bytes, and the shape checks below only run
// after parsing, so an unbounded response.json() would buffer and parse a
// runaway payload first. 16 MiB matches the established OpenCode loopback
// response bound used by the other bounded readers in this server.
export const ROUTE_TELEMETRY_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

// The driver is imported lazily: a static import of `node:sqlite` would keep
// the whole server from booting on a runtime that lacks it, and only this
// endpoint needs SQLite. Node and bun >= 1.2 expose `node:sqlite`; older bun
// releases only have `bun:sqlite`, so that is the fallback.
const loadSqlite = async () => {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    return (dbPath) => new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    // fall through to bun:sqlite
  }
  try {
    const { Database } = await import('bun:sqlite');
    return (dbPath) => new Database(dbPath, { readonly: true });
  } catch {
    throw Object.assign(new Error('Routing telemetry needs a runtime with node:sqlite or bun:sqlite'), {
      code: 'no-sqlite',
      status: 503,
    });
  }
};

/**
 * Where OpenCode keeps its database: `OPENCODE_DB` when set, else `opencode.db`,
 * both in OpenCode's data directory, which follows `XDG_DATA_HOME` as OpenCode does.
 */
export const resolveOpenCodeDbPath = (env = process.env) => {
  const dataDir = resolveOpenCodeDataDir(env);
  const configured = (env.OPENCODE_DB ?? '').trim();
  if (configured && configured !== ':memory:') return path.resolve(dataDir, configured);
  return path.join(dataDir, 'opencode.db');
};

const hasRouteTables = (db) => {
  const rows = db
    .prepare("select name from sqlite_master where type = 'table' and name in ('route_attempt', 'route_decision')")
    .all();
  return rows.some((row) => row.name === 'route_attempt');
};

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const routeApiError = (code, status, message) => Object.assign(new Error(message), { code, status });

/**
 * A client for OpenCode's route_attempt read API, built from the same
 * `buildOpenCodeUrl` / `getOpenCodeAuthHeaders` pair the rest of the routing
 * module calls OpenCode with. The error codes preserve the contract the
 * direct-database readers had: an unreachable server is `no-database`
 * (there is no ledger to read), a server that does not serve the read API
 * (a stock OpenCode) is `no-tables`, and any other HTTP failure carries
 * its status.
 */
export const createRouteAttemptClient = ({ buildOpenCodeUrl, getOpenCodeAuthHeaders, fetchImpl = fetch }) => {
  const request = async (pathname, params) => {
    const url = new URL(buildOpenCodeUrl(pathname, ''));
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { ...getOpenCodeAuthHeaders() },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw routeApiError('no-database', 404, `OpenCode route telemetry is unreachable: ${error?.message ?? error}`);
    }
    if (response.status === 404) {
      throw routeApiError('no-tables', 404, 'This OpenCode build does not record routing telemetry');
    }
    if (!response.ok) {
      throw routeApiError('route-api', response.status, `OpenCode route telemetry failed with HTTP ${response.status}`);
    }
    const read = await readBoundedResponseText(response, ROUTE_TELEMETRY_RESPONSE_MAX_BYTES);
    if (read.tooLarge) {
      throw routeApiError(
        'route-api',
        502,
        `OpenCode route telemetry response exceeded ${ROUTE_TELEMETRY_RESPONSE_MAX_BYTES} bytes`,
      );
    }
    return JSON.parse(read.text);
  };

  /** The stats aggregate for attempts started at or after `since` (ms epoch). */
  const stats = async (since) => {
    const body = await request('/api/route/attempts/stats', { since });
    if (!body?.data || !Array.isArray(body.data.targets)) {
      throw routeApiError('route-api', 502, 'OpenCode route telemetry answered without a stats payload');
    }
    return body.data;
  };

  /** One page of the attempts read (newest first), plus the cursor for the next page when more rows follow. */
  const attemptsPage = async ({ since, route, limit, cursor }) => {
    const body = await request('/api/route/attempts', { since, route, limit, cursor });
    if (!Array.isArray(body?.data)) {
      throw routeApiError('route-api', 502, 'OpenCode route telemetry answered without an attempts payload');
    }
    return { rows: body.data, next: body.cursor?.next };
  };

  /** Every attempt in the read, following cursors past the server's page cap. */
  const allAttempts = async (params) => {
    const rows = [];
    let cursor;
    // The page cap is the server's (1,000 rows); 100 pages bounds a single
    // read at 100k attempts, far past any window these readers sample.
    for (let page = 0; page < 100; page += 1) {
      const result = await attemptsPage({ ...params, limit: 1000, cursor });
      rows.push(...result.rows);
      if (!result.next) return rows;
      cursor = result.next;
    }
    return rows;
  };

  /**
   * Per-message route attribution for one session, from the server's
   * attribution endpoint (opencode#2961: `GET
   * /api/experimental/route/attribution`). A build without the endpoint
   * answers 404 like a stock build answers the reads above, but the
   * distinction matters to the attribution reader — its fallback reason
   * names the missing endpoint — so the shared `no-tables` is rethrown
   * here as `no-attribution-endpoint`.
   */
  const attribution = async (sessionID) => {
    let body;
    try {
      body = await request('/api/experimental/route/attribution', { session: sessionID });
    } catch (error) {
      if (error?.code === 'no-tables') {
        throw routeApiError(
          'no-attribution-endpoint',
          404,
          'This OpenCode build does not serve the route attribution endpoint (/api/experimental/route/attribution)',
        );
      }
      if (error instanceof SyntaxError) {
        throw routeApiError('invalid-attribution-response', 502, 'OpenCode route attribution returned invalid JSON');
      }
      throw error;
    }
    if (!Array.isArray(body?.data)) {
      throw routeApiError('invalid-attribution-response', 502, 'OpenCode route attribution answered without an attribution payload');
    }
    return body.data;
  };

  return { stats, attemptsPage, allAttempts, attribution };
};

/** A read-only handle on OpenCode's database with the routing tables; the caller closes it. */
export const openRouteDb = async (dbPath) => {
  if (!fs.existsSync(dbPath)) {
    throw Object.assign(new Error(`OpenCode database not found at ${dbPath}`), { code: 'no-database', status: 404 });
  }
  const openDatabase = await loadSqlite();
  const db = openDatabase(dbPath);
  if (!hasRouteTables(db)) {
    db.close();
    throw Object.assign(new Error('This OpenCode build does not record routing telemetry'), {
      code: 'no-tables',
      status: 404,
    });
  }
  return db;
};

/**
 * Aggregates over the last `hours` of attempts: per-target counts and
 * latencies, failures grouped by exact error, and hedge win rates from the
 * pairs of `hedged` rows that share an assistant message — all computed by
 * the OpenCode server's stats read. Throws with `status`/`code` for an
 * unreachable server (`no-database`) or stock OpenCode without the routing
 * tables (`no-tables`).
 *
 * Two server semantics differ from the direct-SQL read this replaces, both
 * deliberate on the server side: `failures` excludes content-policy
 * rejections (the ledger counts those separately, opencode#1084), and a
 * target's `lastAttempt` is its latest attempt's end time (the stats read
 * serves `max(time_ended)`), not its start.
 */
export const queryRouteStats = async (client, { hours = 24, now = Date.now() } = {}) => {
  const windowHours = Math.min(336, Math.max(0.1, Number(hours) || 24));
  const since = now - windowHours * 3_600_000;
  const data = await client.stats(since);
  return {
    available: true,
    windowHours,
    targets: data.targets.map((row) => ({
      providerID: row.providerID,
      modelID: row.modelID,
      attempts: row.attempts,
      failures: row.failures,
      timeouts: row.timeouts,
      avgFirstTokenMs: num(row.avgFirstTokenMs) === null ? null : Math.round(num(row.avgFirstTokenMs)),
      avgTokensPerSecond: num(row.avgTokensPerSecond),
      lastAttempt: row.last ?? null,
    })),
    errors: (data.errors ?? []).map((row) => ({
      ...row,
      lastMessage: typeof row.lastMessage === 'string' ? row.lastMessage.slice(0, 300) : null,
    })),
    hedges: data.hedges ?? [],
  };
};

/**
 * Each session with an attempt in the last `minutes`, on the target of its
 * latest attempt: a session that failed over or was moved since counts on
 * where it is now. Counting is left to the caller, because a pattern target
 * (`openai/*`) covers several concrete models.
 */
export const queryActiveSessionsPerTarget = async (client, { minutes = 15, now = Date.now() } = {}) => {
  const since = now - Math.max(1, Number(minutes) || 15) * 60_000;
  const attempts = await client.allAttempts({ since });
  // The read is newest first, so a session's first row is its latest attempt:
  // the target that attempt went to is where the session counts.
  const latestBySession = new Map();
  for (const row of attempts) {
    if (row.sessionID == null || latestBySession.has(row.sessionID)) continue;
    latestBySession.set(row.sessionID, { providerID: row.providerID, modelID: row.modelID, sessionID: row.sessionID });
  }
  return { available: true, minutes, sessions: [...latestBySession.values()] };
};

/** Attempts and tokens per target over `hours`, for a simple recent-burn-rate estimate. */
export const queryAttemptCountsPerTarget = async (client, { hours = 24, now = Date.now() } = {}) => {
  const since = now - Math.max(0.1, Number(hours) || 24) * 3_600_000;
  const data = await client.stats(since);
  const targets = data.targets.map((row) => ({
    providerID: row.providerID,
    modelID: row.modelID,
    attempts: row.attempts,
    tokens: (row.tokensInput ?? 0) + (row.tokensOutput ?? 0) + (row.tokensReasoning ?? 0),
  }));
  return { available: true, hours, targets };
};

/**
 * Per target over the last `minutes`: attempts, failures, and when it last
 * succeeded and last failed. Rotation uses it to keep sessions off a target
 * that is failing right now.
 */
export const queryTargetReliability = async (client, { minutes = 15, now = Date.now() } = {}) => {
  const since = now - Math.max(1, Number(minutes) || 15) * 60_000;
  const data = await client.stats(since);
  return data.targets.map((row) => ({
    providerID: row.providerID,
    modelID: row.modelID,
    attempts: row.attempts,
    failures: row.failures,
    lastSuccess: row.lastSuccess ?? null,
    lastFailure: row.lastFailure ?? null,
  }));
};

/**
 * The sessions whose latest attempt in `routeID` within the last `minutes`
 * went to `providerID/modelID`, with that attempt's time. A session that has
 * since moved to another target of the route is left out.
 */
export const querySessionsOnTarget = async (client, { routeID, ref, minutes = 15, now = Date.now() }) => {
  const since = now - Math.max(1, Number(minutes) || 15) * 60_000;
  const rows = await client.allAttempts({ since, route: routeID });
  const latest = new Map();
  for (const row of rows) {
    if (row.sessionID == null || latest.has(row.sessionID)) continue;
    latest.set(row.sessionID, row);
  }
  return [...latest.values()]
    // A pattern target (`openai/*`) covers every concrete model OpenCode recorded under it.
    .filter((row) => keyNamesTarget(`${row.providerID}/${row.modelID}`, ref))
    .map((row) => ({ sessionID: row.sessionID, lastAttempt: row.timeStarted }));
};

// A stats window is judged by its spelling as written, like every other
// numeric query parameter in this server (#463-#592, #604): only a canonical
// decimal is honoured. Exponent (1e3), radix-prefixed (0x10, 0b101), signed
// (+2, -5), whitespace-padded (' 2 '), leading-zero (01) and non-canonical
// fraction (2.0, 2.50) spellings fall back to queryRouteStats' 24h default
// instead of being reinterpreted by its loose Number(...). A canonical
// fraction (1.5, 0.5) stays valid: the query layer supports sub-hour
// windows down to 0.1h. Same shape as pool-health.js's parser; the two
// modules import from each other, so the helper is not shared across them.
const CANONICAL_DECIMAL_QUERY = /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;

const parseCanonicalDecimalQuery = (value) => {
  if (Object.prototype.toString.call(value) !== '[object String]' || !CANONICAL_DECIMAL_QUERY.test(value)) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
};

export const registerModelRouteStatsRoutes = (app, dependencies = {}) => {
  const { buildOpenCodeUrl, getOpenCodeAuthHeaders, fetchImpl, isOpenCodeLocal = () => true } = dependencies;
  const client = dependencies.routeAttemptClient
    ?? (buildOpenCodeUrl && getOpenCodeAuthHeaders
      ? createRouteAttemptClient({ buildOpenCodeUrl, getOpenCodeAuthHeaders, fetchImpl })
      : null);

  app.get('/api/model-routes/stats', async (req, res) => {
    // A remote OpenCode keeps its telemetry in its own database; a local file
    // here could be a stale one from another install, so read nothing.
    if (!isOpenCodeLocal()) return res.json({ available: false, reason: 'remote-opencode' });
    if (!client) return res.json({ available: false, reason: 'no-database' });
    try {
      res.json(await queryRouteStats(client, { hours: parseCanonicalDecimalQuery(req.query?.hours) }));
    } catch (error) {
      if (error?.code === 'no-database' || error?.code === 'no-tables' || error?.code === 'no-sqlite') {
        return res.json({ available: false, reason: error.code });
      }
      res.status(500).json({ error: error?.message ?? 'Failed to read routing telemetry' });
    }
  });
};
