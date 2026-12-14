import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  queryMessageModelAttribution,
  queryMessageModelAttributionFromApi,
  registerMessageModelAttributionRoutes,
} from './message-model-attribution.js';
import { createRouteAttemptClient } from './model-route-stats.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'message-model-attribution-'));

const seedDb = (dir) => {
  const dbPath = path.join(dir, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`create table route_attempt (
    id integer primary key autoincrement, time_started integer not null, time_ended integer not null,
    session_id text, assistant_message_id text, route_id text not null,
    provider_id text not null, model_id text not null, variant text,
    outcome text not null, error_tag text, error_message text
  )`);
  db.exec(`create table route_decision (
    id integer primary key autoincrement, time integer not null, session_id text,
    route_id text not null, selection text not null, reason text not null
  )`);
  const insertAttempt = db.prepare(`insert into route_attempt
    (time_started, time_ended, session_id, assistant_message_id, route_id, provider_id, model_id, variant, outcome, error_tag, error_message)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertDecision = db.prepare(`insert into route_decision
    (time, session_id, route_id, selection, reason) values (?, ?, ?, ?, ?)`);
  return { dbPath, insertAttempt, insertDecision, db };
};

describe('queryMessageModelAttribution', () => {
  it('attributes a plain success to its route and selection', async () => {
    const { dbPath, insertAttempt, insertDecision, db } = seedDb(tempDir());
    insertDecision.run(1000, 's1', 'fast-strong', 'round-robin', 'drawn');
    insertAttempt.run(1010, 1200, 's1', 'm1', 'fast-strong', 'github-copilot', 'gpt-6-luna', 'low', 'success', null, null);
    db.close();

    const result = await queryMessageModelAttribution(dbPath, { sessionID: 's1' });
    expect(result.available).toBe(true);
    expect(result.messages.m1).toEqual({
      providerID: 'github-copilot',
      modelID: 'gpt-6-luna',
      variant: 'low',
      routeID: 'fast-strong',
      selection: { mode: 'round-robin', reason: 'drawn' },
      failover: null,
    });
  });

  it('reports a failover from the earlier failing attempt', async () => {
    const { dbPath, insertAttempt, insertDecision, db } = seedDb(tempDir());
    insertDecision.run(1000, 's1', 'fast-strong', 'ordered', 'ordered');
    insertAttempt.run(1010, 1050, 's1', 'm1', 'fast-strong', 'openai', 'gpt-6-luna', null, 'failure', 'Timeout', 'first-token timeout');
    insertAttempt.run(1060, 1300, 's1', 'm1', 'fast-strong', 'github-copilot', 'gpt-6-luna', null, 'success', null, null);
    db.close();

    const result = await queryMessageModelAttribution(dbPath, { sessionID: 's1' });
    expect(result.messages.m1).toMatchObject({
      providerID: 'github-copilot',
      modelID: 'gpt-6-luna',
      routeID: 'fast-strong',
      failover: { providerID: 'openai', modelID: 'gpt-6-luna', errorTag: 'Timeout', errorMessage: 'first-token timeout' },
    });
  });

  it('does not mistake a hedge loser for a failover', async () => {
    const { dbPath, insertAttempt, db } = seedDb(tempDir());
    insertAttempt.run(1000, 1090, 's1', 'm1', 'fast-strong', 'openai', 'gpt-6-luna', null, 'hedged-out', null, null);
    insertAttempt.run(1000, 1100, 's1', 'm1', 'fast-strong', 'anthropic', 'claude-sonnet-5.5', null, 'success', null, null);
    db.close();

    const result = await queryMessageModelAttribution(dbPath, { sessionID: 's1' });
    expect(result.messages.m1.failover).toBeNull();
  });

  it('leaves route_id empty (no pool) as a null routeID with no selection', async () => {
    const { dbPath, insertAttempt, db } = seedDb(tempDir());
    insertAttempt.run(1000, 1100, 's1', 'm1', '', 'anthropic', 'claude-sonnet-5.5', 'high', 'success', null, null);
    db.close();

    const result = await queryMessageModelAttribution(dbPath, { sessionID: 's1' });
    expect(result.messages.m1).toEqual({
      providerID: 'anthropic',
      modelID: 'claude-sonnet-5.5',
      variant: 'high',
      routeID: null,
      selection: null,
      failover: null,
    });
  });

  it('only attributes messages for the requested session', async () => {
    const { dbPath, insertAttempt, db } = seedDb(tempDir());
    insertAttempt.run(1000, 1100, 's1', 'm1', '', 'openai', 'gpt-6', null, 'success', null, null);
    insertAttempt.run(1000, 1100, 's2', 'm2', '', 'openai', 'gpt-6', null, 'success', null, null);
    db.close();

    const result = await queryMessageModelAttribution(dbPath, { sessionID: 's1' });
    expect(Object.keys(result.messages)).toEqual(['m1']);
  });

  it('keeps a hostile message id as an own key without changing the map prototype', async () => {
    const { dbPath, insertAttempt, db } = seedDb(tempDir());
    insertAttempt.run(1000, 1100, 's1', '__proto__', '', 'openai', 'gpt-6', null, 'success', null, null);
    db.close();

    const result = await queryMessageModelAttribution(dbPath, { sessionID: 's1' });
    expect(Object.getPrototypeOf(result.messages)).toBeNull();
    expect(Object.hasOwn(result.messages, '__proto__')).toBe(true);
    expect(result.messages.__proto__.modelID).toBe('gpt-6');
  });

  it('rejects a missing sessionID', async () => {
    await expect(queryMessageModelAttribution(path.join(tempDir(), 'opencode.db'), {})).rejects.toThrow(/sessionID/);
  });
});

describe('queryMessageModelAttributionFromApi', () => {
  it('re-keys API rows by message id with the direct-read answer shape', async () => {
    const client = {
      attribution: async () => [
        {
          messageID: 'm1',
          providerID: 'github-copilot',
          modelID: 'gpt-6-luna',
          variant: null,
          routeID: 'fast-strong',
          selection: { mode: 'ordered', reason: 'ordered' },
          failover: {
            providerID: 'openai',
            modelID: 'gpt-6-luna',
            variant: null,
            errorTag: 'Timeout',
            errorMessage: 'first-token timeout',
          },
        },
        {
          messageID: 'm2',
          providerID: 'anthropic',
          modelID: 'claude-sonnet-5.5',
          variant: 'high',
          routeID: null,
          selection: null,
          failover: null,
        },
      ],
    };
    const result = await queryMessageModelAttributionFromApi(client, { sessionID: 's1' });
    expect(result.available).toBe(true);
    expect(result.messages.m1).toEqual({
      providerID: 'github-copilot',
      modelID: 'gpt-6-luna',
      variant: null,
      routeID: 'fast-strong',
      selection: { mode: 'ordered', reason: 'ordered' },
      failover: {
        providerID: 'openai',
        modelID: 'gpt-6-luna',
        variant: null,
        errorTag: 'Timeout',
        errorMessage: 'first-token timeout',
      },
    });
    expect(result.messages.m2.routeID).toBeNull();
    expect(Object.keys(result.messages)).toEqual(['m1', 'm2']);
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'keeps %s as an own message key without changing the map prototype',
    async (messageID) => {
      const result = await queryMessageModelAttributionFromApi({
        attribution: async () => [{ messageID, providerID: 'openai', modelID: 'gpt-6' }],
      }, { sessionID: 's1' });

      expect(Object.getPrototypeOf(result.messages)).toBeNull();
      expect(Object.hasOwn(result.messages, messageID)).toBe(true);
      expect(result.messages[messageID]).toEqual({
        providerID: 'openai',
        modelID: 'gpt-6',
        variant: null,
        routeID: null,
        selection: null,
        failover: null,
      });
      expect(JSON.parse(JSON.stringify(result.messages))).toEqual({
        [messageID]: result.messages[messageID],
      });
    },
  );

  it.each([
    { label: 'a non-string messageID', row: { messageID: 1, providerID: 'openai', modelID: 'gpt-6' } },
    { label: 'a missing messageID', row: { providerID: 'openai', modelID: 'gpt-6' } },
    { label: 'a missing providerID', row: { messageID: 'm1', modelID: 'gpt-6' } },
    { label: 'a non-string providerID', row: { messageID: 'm1', providerID: 2, modelID: 'gpt-6' } },
    { label: 'a missing modelID', row: { messageID: 'm1', providerID: 'openai' } },
    { label: 'a non-string modelID', row: { messageID: 'm1', providerID: 'openai', modelID: [] } },
  ])('rejects an attribution row with $label', async ({ row }) => {
    await expect(queryMessageModelAttributionFromApi({
      attribution: async () => [row],
    }, { sessionID: 's1' })).rejects.toMatchObject({
      code: 'invalid-attribution-response',
      status: 502,
    });
  });

  it('rejects a missing sessionID', async () => {
    await expect(queryMessageModelAttributionFromApi({ attribution: async () => [] }, {})).rejects.toThrow(/sessionID/);
  });
});

describe('createRouteAttemptClient.attribution', () => {
  const clientWith = (fetchImpl) =>
    createRouteAttemptClient({
      buildOpenCodeUrl: (pathname) => `http://opencode.test${pathname}`,
      getOpenCodeAuthHeaders: () => ({}),
      fetchImpl,
    });

  it('reads the attribution endpoint with the session query', async () => {
    const seen = [];
    const client = clientWith(async (url) => {
      seen.push(String(url));
      return { status: 200, ok: true, json: async () => ({ data: [{ messageID: 'm1' }] }) };
    });
    await expect(client.attribution('s1')).resolves.toEqual([{ messageID: 'm1' }]);
    expect(seen[0]).toContain('/api/experimental/route/attribution');
    expect(seen[0]).toContain('session=s1');
  });

  it('maps a 404 to no-attribution-endpoint, not no-tables', async () => {
    const client = clientWith(async () => ({ status: 404, ok: false, json: async () => ({}) }));
    await expect(client.attribution('s1')).rejects.toMatchObject({ code: 'no-attribution-endpoint' });
  });
});

describe('GET /api/model-routes/turns', () => {
  const createApp = (resolveDbPath) => {
    const app = express();
    registerMessageModelAttributionRoutes(app, { resolveDbPath });
    return app;
  };

  it('returns attribution for a seeded database', async () => {
    const { dbPath, insertAttempt, db } = seedDb(tempDir());
    insertAttempt.run(1000, 1100, 's1', 'm1', '', 'openai', 'gpt-6', null, 'success', null, null);
    db.close();

    const response = await request(createApp(() => dbPath)).get('/api/model-routes/turns?sessionID=s1');
    expect(response.status).toBe(200);
    expect(response.body.available).toBe(true);
    expect(response.body.messages.m1.providerID).toBe('openai');
  });

  it('requires sessionID', async () => {
    const response = await request(createApp(() => path.join(tempDir(), 'opencode.db'))).get('/api/model-routes/turns');
    expect(response.status).toBe(400);
  });

  it('returns available:false when telemetry is absent', async () => {
    const response = await request(createApp(() => path.join(tempDir(), 'missing.db'))).get(
      '/api/model-routes/turns?sessionID=s1',
    );
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ available: false, reason: 'no-database' });
  });

  it('answers from the attribution API and never resolves a database path when a client is wired', async () => {
    const app = express();
    registerMessageModelAttributionRoutes(app, {
      resolveDbPath: () => {
        throw new Error('must not resolve a local database path');
      },
      routeAttributionClient: {
        attribution: async (sessionID) => {
          expect(sessionID).toBe('s1');
          return [
            {
              messageID: 'm1',
              providerID: 'github-copilot',
              modelID: 'gpt-6-luna',
              variant: 'low',
              routeID: 'fast-strong',
              selection: { mode: 'round-robin', reason: 'drawn' },
              failover: null,
            },
          ];
        },
      },
    });
    const response = await request(app).get('/api/model-routes/turns?sessionID=s1');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      available: true,
      messages: {
        m1: {
          providerID: 'github-copilot',
          modelID: 'gpt-6-luna',
          variant: 'low',
          routeID: 'fast-strong',
          selection: { mode: 'round-robin', reason: 'drawn' },
          failover: null,
        },
      },
    });
  });

  it('falls back to the local store when the attribution API returns no rows', async () => {
    const { dbPath, insertAttempt, db } = seedDb(tempDir());
    insertAttempt.run(1000, 1100, 's1', 'm1', 'fast-strong', 'openai', 'gpt-6', null, 'success', null, null);
    db.close();

    const app = express();
    registerMessageModelAttributionRoutes(app, {
      resolveDbPath: () => dbPath,
      routeAttributionClient: { attribution: async () => [] },
    });
    const response = await request(app).get('/api/model-routes/turns?sessionID=s1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      available: true,
      messages: {
        m1: {
          providerID: 'openai',
          modelID: 'gpt-6',
          variant: null,
          routeID: 'fast-strong',
          selection: null,
          failover: null,
        },
      },
    });
  });

  it('falls back to the local store when API rows have an empty message id', async () => {
    const { dbPath, insertAttempt, db } = seedDb(tempDir());
    insertAttempt.run(1000, 1100, 's1', 'm1', 'fast-strong', 'openai', 'gpt-6', null, 'success', null, null);
    db.close();

    const app = express();
    registerMessageModelAttributionRoutes(app, {
      resolveDbPath: () => dbPath,
      routeAttributionClient: {
        attribution: async () => [{ messageID: '', providerID: 'openai', modelID: 'gpt-6' }],
      },
    });
    const response = await request(app).get('/api/model-routes/turns?sessionID=s1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      available: true,
      messages: {
        m1: {
          providerID: 'openai',
          modelID: 'gpt-6',
          variant: null,
          routeID: 'fast-strong',
          selection: null,
          failover: null,
        },
      },
    });
  });

  it('answers available:false naming the missing endpoint for an OpenCode without it', async () => {
    const app = express();
    registerMessageModelAttributionRoutes(app, {
      routeAttributionClient: {
        attribution: async () => {
          throw Object.assign(new Error('no endpoint'), { code: 'no-attribution-endpoint', status: 404 });
        },
      },
    });
    const response = await request(app).get('/api/model-routes/turns?sessionID=s1');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ available: false, reason: 'no-attribution-endpoint' });
  });

  it('answers available:false for an attribution row without string identifiers', async () => {
    const app = express();
    registerMessageModelAttributionRoutes(app, {
      routeAttributionClient: { attribution: async () => [{ messageID: '__proto__' }] },
    });
    const response = await request(app).get('/api/model-routes/turns?sessionID=s1');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ available: false, reason: 'invalid-attribution-response' });
  });

  it('reads no local database and answers remote-opencode when OpenCode is remote', async () => {
    const app = express();
    registerMessageModelAttributionRoutes(app, {
      resolveDbPath: () => {
        throw new Error('must not resolve a local database path');
      },
      isOpenCodeLocal: () => false,
    });
    const response = await request(app).get('/api/model-routes/turns?sessionID=s1');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ available: false, reason: 'remote-opencode' });
  });
});
