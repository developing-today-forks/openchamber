/**
 * Per-assistant-message model attribution: which pool (if any) answered a
 * message, which selection picked that target, and whether it got there only
 * after an earlier attempt in the same message failed over.
 *
 * The primary read rides OpenCode's own attribution endpoint
 * (`GET /api/experimental/route/attribution`, opencode#2961), which computes
 * exactly this from the server's `route_attempt` and `route_decision`
 * ledger. The direct-database read below it (the original implementation)
 * remains for callers that have no OpenCode client configured. Every
 * request OpenCode runs writes a `route_attempt` row, routed or not
 * (`route_id` is `""` for a direct model), so this works for pool and
 * non-pool models alike. Nothing here invents data: a message with no
 * attempt rows (an OpenCode build without the routing tables, or history
 * older than the table) simply has no entry in `messages`.
 */
import { z } from 'zod';
import { createRouteAttemptClient, openRouteDb, resolveOpenCodeDbPath } from './model-route-stats.js';

const FAILOVER_OUTCOMES = new Set(['failure', 'timeout']);

const AttributionRowsSchema = z.array(z.object({
  messageID: z.string(),
  providerID: z.string(),
  modelID: z.string(),
  variant: z.string().nullable().optional(),
  routeID: z.string().nullable().optional(),
  selection: z.object({ mode: z.string(), reason: z.string() }).nullable().optional(),
  failover: z.object({
    providerID: z.string(),
    modelID: z.string(),
    variant: z.string().nullable(),
    errorTag: z.string().nullable(),
    errorMessage: z.string().nullable(),
  }).nullable().optional(),
}));

const sameTarget = (a, b) => a.provider_id === b.provider_id && a.model_id === b.model_id && (a.variant ?? null) === (b.variant ?? null);

/** Groups ascending-time attempt rows by assistant message id, dropping rows without one. */
const groupAttemptsByMessage = (rows) => {
  const byMessage = new Map();
  for (const row of rows) {
    if (!row.assistant_message_id) continue;
    const group = byMessage.get(row.assistant_message_id);
    if (group) group.push(row);
    else byMessage.set(row.assistant_message_id, [row]);
  }
  return byMessage;
};

/** Ascending-time decision rows, grouped by route id, for the nearest-preceding lookup below. */
const groupDecisionsByRoute = (rows) => {
  const byRoute = new Map();
  for (const row of rows) {
    const group = byRoute.get(row.route_id);
    if (group) group.push(row);
    else byRoute.set(row.route_id, [row]);
  }
  return byRoute;
};

/** The latest decision at or before `time` for `routeID`, or null. Rows are ascending, so this is the last match. */
const decisionBefore = (decisionsByRoute, routeID, time) => {
  const candidates = decisionsByRoute.get(routeID);
  if (!candidates) return null;
  let found = null;
  for (const decision of candidates) {
    if (decision.time > time) break;
    found = decision;
  }
  return found;
};

const attributeMessage = (rows, decisionsByRoute) => {
  const successIndex = rows.map((row) => row.outcome).lastIndexOf('success');
  const current = successIndex >= 0 ? rows[successIndex] : rows[rows.length - 1];
  const boundary = successIndex >= 0 ? successIndex : rows.length - 1;
  const priorFailure = rows
    .slice(0, boundary)
    .filter((row) => FAILOVER_OUTCOMES.has(row.outcome) && !sameTarget(row, current))
    .at(-1);
  const routeID = current.route_id || null;
  const decision = routeID ? decisionBefore(decisionsByRoute, routeID, current.time_started) : null;
  return {
    providerID: current.provider_id,
    modelID: current.model_id,
    variant: current.variant ?? null,
    routeID,
    selection: decision ? { mode: decision.selection, reason: decision.reason } : null,
    failover: priorFailure
      ? {
          providerID: priorFailure.provider_id,
          modelID: priorFailure.model_id,
          variant: priorFailure.variant ?? null,
          errorTag: priorFailure.error_tag ?? null,
          errorMessage: priorFailure.error_message ?? null,
        }
      : null,
  };
};

/**
 * Attributes every assistant message in `sessionID` that has at least one
 * recorded attempt. Throws the same typed errors as `openRouteDb`
 * (`no-database`, `no-tables`, `no-sqlite`) for a missing or stock database.
 */
export const queryMessageModelAttribution = async (dbPath, { sessionID } = {}) => {
  if (!sessionID) throw Object.assign(new Error('sessionID is required'), { code: 'invalid-session', status: 400 });
  const db = await openRouteDb(dbPath);
  try {
    const attempts = db
      .prepare(
        `select time_started, assistant_message_id, route_id, provider_id, model_id, variant,
          outcome, error_tag, error_message
        from route_attempt
        where session_id = ? and assistant_message_id is not null
        order by time_started asc`,
      )
      .all(sessionID);
    const decisions = db
      .prepare(
        `select time, route_id, selection, reason
        from route_decision
        where session_id = ?
        order by time asc`,
      )
      .all(sessionID);
    const decisionsByRoute = groupDecisionsByRoute(decisions);
    const messages = Object.create(null);
    for (const [assistantMessageID, rows] of groupAttemptsByMessage(attempts)) {
      messages[assistantMessageID] = attributeMessage(rows, decisionsByRoute);
    }
    return { available: true, messages };
  } finally {
    db.close();
  }
};

/**
 * The same attribution, served by OpenCode's attribution endpoint through
 * a route-attempt client (openchamber#3057). The endpoint's rows are
 * already in this module's answer shape — the server computes them from
 * the same ledger with the same semantics, nulls included — so this only
 * re-keys the rows by message id. Throws the client's typed errors: an
 * unreachable server is `no-database`, a build without the endpoint is
 * `no-attribution-endpoint`.
 */
export const queryMessageModelAttributionFromApi = async (client, { sessionID } = {}) => {
  if (!sessionID) throw Object.assign(new Error('sessionID is required'), { code: 'invalid-session', status: 400 });
  const rows = await client.attribution(sessionID);
  const parsedRows = AttributionRowsSchema.safeParse(rows);
  if (!parsedRows.success) {
    throw Object.assign(new Error('OpenCode route attribution answered without a valid attribution payload'), {
      code: 'invalid-attribution-response',
      status: 502,
    });
  }
  const messages = Object.create(null);
  for (const row of parsedRows.data) {
    if (!row?.messageID) continue;
    messages[row.messageID] = {
      providerID: row.providerID,
      modelID: row.modelID,
      variant: row.variant ?? null,
      routeID: row.routeID ?? null,
      selection: row.selection ?? null,
      failover: row.failover ?? null,
    };
  }
  return { available: true, messages };
};

export const registerMessageModelAttributionRoutes = (app, dependencies = {}) => {
  const { resolveDbPath = resolveOpenCodeDbPath, isOpenCodeLocal = () => true } = dependencies;
  // When the caller wires an OpenCode client (the production wiring does),
  // attribution answers from the server endpoint and the web server never
  // opens `opencode.db` for it. Without one, the direct read above remains.
  const client = dependencies.routeAttributionClient
    ?? (dependencies.buildOpenCodeUrl && dependencies.getOpenCodeAuthHeaders
      ? createRouteAttemptClient({
          buildOpenCodeUrl: dependencies.buildOpenCodeUrl,
          getOpenCodeAuthHeaders: dependencies.getOpenCodeAuthHeaders,
          fetchImpl: dependencies.fetchImpl,
        })
      : null);

  app.get('/api/model-routes/turns', async (req, res) => {
    const sessionID = req.query?.sessionID;
    if (!sessionID) return res.status(400).json({ error: 'sessionID is required' });
    // A remote OpenCode keeps its telemetry in its own database; a local file
    // here could be a stale one from another install, so read nothing.
    if (!isOpenCodeLocal()) return res.json({ available: false, reason: 'remote-opencode' });
    try {
      const result = client
        ? await queryMessageModelAttributionFromApi(client, { sessionID })
        : await queryMessageModelAttribution(resolveDbPath(), { sessionID });
      if (client && Object.keys(result.messages).length === 0) {
        return res.json(await queryMessageModelAttribution(resolveDbPath(), { sessionID }));
      }
      res.json(result);
    } catch (error) {
      // An older OpenCode server has no attribution endpoint, but its local
      // database still holds the same ledger the endpoint would read. Fall
      // back to the direct read before answering unavailable; when the
      // direct read is unavailable too, the original answer below stands.
      if (client && error?.code === 'no-attribution-endpoint') {
        try {
          return res.json(await queryMessageModelAttribution(resolveDbPath(), { sessionID }));
        } catch {
          // Fall through to the no-attribution-endpoint answer.
        }
      }
      if (
        error?.code === 'no-database'
        || error?.code === 'no-tables'
        || error?.code === 'no-sqlite'
        || error?.code === 'no-attribution-endpoint'
        || error?.code === 'invalid-attribution-response'
      ) {
        return res.json({ available: false, reason: error.code });
      }
      res.status(500).json({ error: error?.message ?? 'Failed to read routing telemetry' });
    }
  });
};
