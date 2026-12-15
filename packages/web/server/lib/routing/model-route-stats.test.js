import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  createRouteAttemptClient,
  queryRouteStats,
  registerModelRouteStatsRoutes,
  resolveOpenCodeDbPath,
} from './model-route-stats.js';

// The ledger rows the old seeded-database tests inserted, in the read API's
// row shape. The fake fetch below serves them through the stats and attempts
// endpoints the way the OpenCode server does (its own aggregation lives in
// opencode's model-route-log and is tested there); these tests pin the
// client, the response mapping and the route behaviour on this side.
const seedRows = (now = Date.now()) => {
  const row = (time, message, provider, model, outcome, extra = {}) => ({
    id: 0,
    timeStarted: time,
    timeEnded: time + 100,
    sessionID: null,
    assistantMessageID: message,
    routeID: 'r',
    providerID: provider,
    modelID: model,
    outcome,
    errorTag: extra.tag ?? null,
    errorCode: null,
    errorStatus: extra.status ?? null,
    errorMessage: extra.message ?? null,
    hedged: extra.hedged ?? null,
    firstTokenMs: extra.firstTokenMs ?? null,
    tokensPerSecond: extra.tokensPerSecond ?? null,
    tokensInput: null,
    tokensOutput: null,
    tokensReasoning: null,
  });
  return [
    // openai/x: 3 attempts, 2 failures (one shared 503), slow first tokens.
    row(now - 1000, 'm1', 'openai', 'x', 'success', { firstTokenMs: 120, tokensPerSecond: 40 }),
    row(now - 2000, 'm2', 'openai', 'x', 'failure', { tag: 'ProviderInternal', status: 503, message: 'upstream exploded' }),
    row(now - 3000, 'm3', 'openai', 'x', 'failure', { tag: 'ProviderInternal', status: 503, message: 'upstream exploded again' }),
    // A hedged pair: anthropic/y answered, openai/x lost.
    row(now - 4000, 'mh', 'anthropic', 'y', 'success', { hedged: true, firstTokenMs: 90, tokensPerSecond: 60 }),
    row(now - 4000, 'mh', 'openai', 'x', 'hedged-out', { hedged: true }),
    // Same pair shape but a single unhedged row must not count as a hedge.
    row(now - 5000, 'solo', 'anthropic', 'y', 'success', { firstTokenMs: 80, tokensPerSecond: 55 }),
  ];
};

const statsFor = (rows, since) => {
  const inWindow = rows.filter((row) => row.timeStarted >= since);
  const byTarget = new Map();
  for (const row of inWindow) {
    const key = `${row.providerID}/${row.modelID}`;
    const target = byTarget.get(key) ?? {
      providerID: row.providerID,
      modelID: row.modelID,
      attempts: 0,
      successes: 0,
      failures: 0,
      timeouts: 0,
      tokensInput: 0,
      tokensOutput: 0,
      tokensReasoning: 0,
      firstTokenSum: 0,
      firstTokenCount: 0,
      tokensPerSecondSum: 0,
      tokensPerSecondCount: 0,
      first: null,
      last: null,
      lastSuccess: null,
      lastFailure: null,
    };
    target.attempts += 1;
    if (row.outcome === 'success') target.successes += 1;
    if (row.outcome === 'failure' || row.outcome === 'timeout') target.failures += 1;
    if (row.outcome === 'timeout') target.timeouts += 1;
    target.tokensInput += row.tokensInput ?? 0;
    target.tokensOutput += row.tokensOutput ?? 0;
    target.tokensReasoning += row.tokensReasoning ?? 0;
    if (row.firstTokenMs != null) { target.firstTokenSum += row.firstTokenMs; target.firstTokenCount += 1; }
    if (row.tokensPerSecond != null) { target.tokensPerSecondSum += row.tokensPerSecond; target.tokensPerSecondCount += 1; }
    target.first = target.first === null ? row.timeStarted : Math.min(target.first, row.timeStarted);
    target.last = target.last === null ? row.timeEnded : Math.max(target.last, row.timeEnded);
    if (row.outcome === 'success') target.lastSuccess = target.lastSuccess === null ? row.timeStarted : Math.max(target.lastSuccess, row.timeStarted);
    if (row.outcome === 'failure' || row.outcome === 'timeout') target.lastFailure = target.lastFailure === null ? row.timeStarted : Math.max(target.lastFailure, row.timeStarted);
    byTarget.set(key, target);
  }
  const targets = [...byTarget.values()]
    .sort((a, b) => b.attempts - a.attempts)
    .map(({ firstTokenSum, firstTokenCount, tokensPerSecondSum, tokensPerSecondCount, ...target }) => ({
      ...target,
      avgFirstTokenMs: firstTokenCount ? Math.round(firstTokenSum / firstTokenCount) : null,
      avgTokensPerSecond: tokensPerSecondCount ? tokensPerSecondSum / tokensPerSecondCount : null,
    }));
  const errorGroups = new Map();
  for (const row of inWindow) {
    if (row.outcome === 'success') continue;
    const key = `${row.providerID}/${row.modelID}/${row.errorTag}/${row.errorCode}/${row.errorStatus}`;
    const group = errorGroups.get(key) ?? {
      providerID: row.providerID, modelID: row.modelID, tag: row.errorTag, code: row.errorCode,
      status: row.errorStatus, count: 0, lastTime: null, lastMessage: null,
    };
    group.count += 1;
    if (group.lastTime === null || row.timeStarted >= group.lastTime) {
      group.lastTime = row.timeStarted;
      group.lastMessage = typeof row.errorMessage === 'string' ? row.errorMessage.slice(0, 300) : null;
    }
    errorGroups.set(key, group);
  }
  const errors = [...errorGroups.values()].sort((a, b) => b.count - a.count).slice(0, 50);
  const hedgeGroups = new Map();
  for (const row of inWindow) {
    if (row.hedged !== true || row.assistantMessageID == null) continue;
    const hasRival = inWindow.some((rival) => rival !== row
      && rival.assistantMessageID === row.assistantMessageID
      && rival.hedged === true
      && (rival.providerID !== row.providerID || rival.modelID !== row.modelID));
    if (!hasRival) continue;
    const key = `${row.providerID}/${row.modelID}`;
    const group = hedgeGroups.get(key) ?? { providerID: row.providerID, modelID: row.modelID, hedges: 0, wins: 0 };
    group.hedges += 1;
    if (row.outcome === 'success') group.wins += 1;
    hedgeGroups.set(key, group);
  }
  return { targets, hedges: [...hedgeGroups.values()], errors, coverage: null };
};

/** A fetch that answers like the OpenCode server's route_attempt read API over `rows`. */
const jsonResponse = (payload, status = 200) => new Response(JSON.stringify(payload), {
  status,
  headers: { 'content-type': 'application/json' },
});

const fakeRouteApiFetch = (rows) => async (url) => {
  const parsed = new URL(url);
  const since = Number(parsed.searchParams.get('since') ?? 0);
  if (parsed.pathname.endsWith('/api/route/attempts/stats')) {
    return jsonResponse({ data: statsFor(rows, since) });
  }
  if (parsed.pathname.endsWith('/api/route/attempts')) {
    const route = parsed.searchParams.get('route');
    const data = rows
      .filter((row) => row.timeStarted >= since && (route === null || row.routeID === route))
      .sort((a, b) => b.timeStarted - a.timeStarted);
    return jsonResponse({ data, cursor: {} });
  }
  return jsonResponse({}, 404);
};

const clientFor = (rows) => createRouteAttemptClient({
  buildOpenCodeUrl: (pathname) => `http://localhost:4096${pathname}`,
  getOpenCodeAuthHeaders: () => ({}),
  fetchImpl: fakeRouteApiFetch(rows),
});

describe('queryRouteStats', () => {
  it('aggregates per-target counts, latencies, errors and hedge wins', async () => {
    const stats = await queryRouteStats(clientFor(seedRows()), { hours: 1 });
    expect(stats.available).toBe(true);
    expect(stats.targets).toHaveLength(2);
    const openai = stats.targets.find((row) => row.providerID === 'openai');
    expect(openai).toMatchObject({ modelID: 'x', attempts: 4, failures: 2, timeouts: 0 });
    expect(openai.avgFirstTokenMs).toBe(120);
    expect(openai.avgTokensPerSecond).toBe(40);
    const providerError = stats.errors.find((row) => row.tag === 'ProviderInternal');
    expect(providerError).toMatchObject({
      providerID: 'openai',
      modelID: 'x',
      status: 503,
      count: 2,
      lastMessage: 'upstream exploded',
    });
    expect(stats.hedges).toEqual([
      { providerID: 'anthropic', modelID: 'y', hedges: 1, wins: 1 },
      { providerID: 'openai', modelID: 'x', hedges: 1, wins: 0 },
    ]);
  });

  it('reports no-database for an unreachable server and no-tables for a stock one', async () => {
    const unreachable = createRouteAttemptClient({
      buildOpenCodeUrl: (pathname) => `http://localhost:4096${pathname}`,
      getOpenCodeAuthHeaders: () => ({}),
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    });
    await expect(queryRouteStats(unreachable)).rejects.toMatchObject({ code: 'no-database' });
    const stock = createRouteAttemptClient({
      buildOpenCodeUrl: (pathname) => `http://localhost:4096${pathname}`,
      getOpenCodeAuthHeaders: () => ({}),
      fetchImpl: async () => jsonResponse({}, 404),
    });
    await expect(queryRouteStats(stock)).rejects.toMatchObject({ code: 'no-tables' });
  });

  it('rejects an over-cap telemetry response while streaming and cancels it (#3284)', async () => {
    // Oracle: the 16 MiB cap is enforced as chunks arrive — the read is
    // cancelled on the first crossing chunk, the tail is never pulled, and
    // the failure surfaces as the existing route-api failure, not as empty
    // telemetry. Content-Length is absent, so only the streamed count can
    // judge the size.
    const chunk = new Uint8Array(1024 * 1024);
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls <= 20) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const client = createRouteAttemptClient({
      buildOpenCodeUrl: (pathname) => `http://localhost:4096${pathname}`,
      getOpenCodeAuthHeaders: () => ({}),
      fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    await expect(client.stats(0)).rejects.toMatchObject({ code: 'route-api', status: 502 });
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(20);
  });

  it('rejects an over-cap response from its declared Content-Length without reading it (#3284)', async () => {
    let pulls = 0;
    const body = new ReadableStream({
      pull(controller) { pulls += 1; controller.enqueue(new Uint8Array(8)); },
    }, { highWaterMark: 0 });
    const client = createRouteAttemptClient({
      buildOpenCodeUrl: (pathname) => `http://localhost:4096${pathname}`,
      getOpenCodeAuthHeaders: () => ({}),
      fetchImpl: async () => new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(17 * 1024 * 1024) },
      }),
    });
    await expect(client.stats(0)).rejects.toMatchObject({ code: 'route-api', status: 502 });
    expect(pulls).toBe(0);
  });
});

describe('GET /api/model-routes/stats', () => {
  const createApp = (routeAttemptClient) => {
    const app = express();
    registerModelRouteStatsRoutes(app, { routeAttemptClient });
    return app;
  };

  it('returns aggregates for a seeded ledger', async () => {
    const response = await request(createApp(clientFor(seedRows()))).get('/api/model-routes/stats?hours=1');
    expect(response.status).toBe(200);
    expect(response.body.available).toBe(true);
    expect(response.body.targets).toHaveLength(2);
  });

  // Seed plus one attempt 100h ago: inside a reinterpreted 1e3-hour
  // (clamped 336h) window, outside the 24h default and a 2h window.
  const seedRowsWithOldAttempt = () => {
    const now = Date.now();
    const rows = seedRows(now);
    rows.push({
      id: 0, timeStarted: now - 100 * 3_600_000, timeEnded: now - 100 * 3_600_000 + 100,
      sessionID: null, assistantMessageID: 'm-old', routeID: 'r', providerID: 'openai', modelID: 'x',
      outcome: 'success', errorTag: null, errorCode: null, errorStatus: null, errorMessage: null,
      hedged: null, firstTokenMs: 100, tokensPerSecond: 50, tokensInput: null, tokensOutput: null, tokensReasoning: null,
    });
    return rows;
  };

  const openaiAttempts = (body) => body.targets.find((row) => row.providerID === 'openai')?.attempts;

  it.each(['1e3', '0x10', '2.0', '-5', '+2', ' 2 ', '01', '2.50'])(
    'falls back to the 24h default for the reinterpreted hours spelling %j',
    async (spelling) => {
      const response = await request(createApp(clientFor(seedRowsWithOldAttempt()))).get(
        `/api/model-routes/stats?hours=${encodeURIComponent(spelling)}`,
      );
      expect(response.status).toBe(200);
      expect(response.body.windowHours).toBe(24);
      expect(openaiAttempts(response.body)).toBe(4);
    },
  );

  it('honours canonical hours spellings, including a fractional window', async () => {
    const wide = await request(createApp(clientFor(seedRowsWithOldAttempt()))).get('/api/model-routes/stats?hours=200');
    expect(wide.body.windowHours).toBe(200);
    expect(openaiAttempts(wide.body)).toBe(5);
    const fractional = await request(createApp(clientFor(seedRowsWithOldAttempt()))).get('/api/model-routes/stats?hours=1.5');
    expect(fractional.body.windowHours).toBe(1.5);
    expect(openaiAttempts(fractional.body)).toBe(4);
  });

  it('returns available:false when telemetry is absent', async () => {
    const unreachable = createRouteAttemptClient({
      buildOpenCodeUrl: (pathname) => `http://localhost:4096${pathname}`,
      getOpenCodeAuthHeaders: () => ({}),
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    });
    const response = await request(createApp(unreachable)).get('/api/model-routes/stats');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ available: false, reason: 'no-database' });
  });

  it('reads no local database and answers remote-opencode when OpenCode is remote', async () => {
    const app = express();
    registerModelRouteStatsRoutes(app, {
      routeAttemptClient: {
        stats: async () => { throw new Error('must not read telemetry for a remote OpenCode'); },
      },
      isOpenCodeLocal: () => false,
    });
    const response = await request(app).get('/api/model-routes/stats');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ available: false, reason: 'remote-opencode' });
  });
});

describe('resolveOpenCodeDbPath', () => {
  it('honours OPENCODE_DB and :memory:', () => {
    expect(resolveOpenCodeDbPath({ OPENCODE_DB: '/tmp/custom.db' })).toBe('/tmp/custom.db');
    expect(resolveOpenCodeDbPath({ OPENCODE_DB: ':memory:' })).toMatch(/opencode\.db$/);
    expect(resolveOpenCodeDbPath({})).toMatch(/opencode\.db$/);
    expect(resolveOpenCodeDbPath({ XDG_DATA_HOME: '/srv/data' })).toBe('/srv/data/opencode/opencode.db');
    expect(resolveOpenCodeDbPath({ XDG_DATA_HOME: '/srv/data', OPENCODE_DB: 'other.db' })).toBe('/srv/data/opencode/other.db');
  });
});
