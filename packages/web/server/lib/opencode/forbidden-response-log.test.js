import { OpenCode } from '@opencode/client';
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { logForbiddenResponse, withForbiddenResponseLog } from './forbidden-response-log.js';
import { createSkillClientFactory } from './skill-body.js';

// Oracle: OpenCode's own refusal body ({ _tag, message }, request-site.ts) and
// the request URL the test builds. Logged entries must carry exactly the
// method, path, port, tag and message, and never a credential, the directory
// header or the query string.

const SECRET = 'fixture-credential-value';
const DIRECTORY = '/fixture/private/directory';

const refusal = (body, init = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status: 403,
    headers: { 'content-type': 'application/json' },
    ...init,
  });

afterEach(() => vi.restoreAllMocks());

describe('logForbiddenResponse', () => {
  it('logs the refusal tag, message, method, path and target port of a 403', async () => {
    const entries = [];
    await logForbiddenResponse(
      'project-start',
      `http://127.0.0.1:64493/api/location?directory=${encodeURIComponent(DIRECTORY)}&token=${SECRET}`,
      { method: 'get', headers: { authorization: `Basic ${SECRET}`, 'x-opencode-directory': DIRECTORY } },
      refusal({ _tag: 'ForbiddenError', message: 'Cross-site requests to the API are not allowed' }),
      (message, entry) => entries.push({ message, entry }),
    );
    expect(entries).toEqual([{
      message: '[opencode-403] OpenCode refused a request:',
      entry: {
        label: 'project-start',
        method: 'GET',
        path: '/api/location',
        port: '64493',
        tag: 'ForbiddenError',
        message: 'Cross-site requests to the API are not allowed',
      },
    }]);
    const logged = JSON.stringify(entries);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain('fixture/private');
  });

  it('logs nothing for any status other than 403', async () => {
    const log = vi.fn();
    for (const status of [200, 201, 400, 401, 404, 500, 502]) {
      await logForbiddenResponse('skills', 'http://127.0.0.1:1/api/skill', undefined,
        new Response('{"_tag":"X","message":"y"}', { status }), log);
    }
    expect(log).not.toHaveBeenCalled();
  });

  it('still logs a 403 whose body is not a JSON refusal, without its contents', async () => {
    const entries = [];
    for (const body of ['<html>forbidden</html>', '', '[1,2]', '"text"', '{"_tag":5,"message":{}}']) {
      await logForbiddenResponse('scheduler', new Request('http://127.0.0.1:2/api/session', { method: 'POST' }),
        undefined, new Response(body, { status: 403 }), (_message, entry) => entries.push(entry));
    }
    expect(entries).toHaveLength(5);
    for (const entry of entries) {
      expect(entry).toEqual({ label: 'scheduler', method: 'POST', path: '/api/session', port: '2', tag: null, message: null });
    }
  });

  it('caps a long refusal message', async () => {
    const entries = [];
    await logForbiddenResponse('skills', 'http://127.0.0.1:3/api/skill', undefined,
      refusal({ _tag: 'ForbiddenError', message: 'x'.repeat(1500) }), (_message, entry) => entries.push(entry));
    expect(entries[0].message).toHaveLength(300);
  });

  it('does not buffer an oversized 403 body', async () => {
    const entries = [];
    await logForbiddenResponse('skills', 'http://127.0.0.1:3/api/skill', undefined,
      refusal({ _tag: 'ForbiddenError', message: 'x'.repeat(100_000) }), (_message, entry) => entries.push(entry));
    expect(entries[0]).toMatchObject({ tag: null, message: null });
  });

  it('gives up on a 403 body that never ends, discarding what arrived before the deadline', async () => {
    vi.useFakeTimers();
    try {
      // A complete refusal object on a connection that never closes: a
      // partial read must not be taken for the whole body.
      const endless = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"_tag":"X","message":"partial"}')); },
      });
      const entries = [];
      const pending = logForbiddenResponse('scheduler', 'http://127.0.0.1:4/api/session', { method: 'POST' },
        new Response(endless, { status: 403, headers: { 'content-encoding': 'gzip' } }), (_message, entry) => entries.push(entry));
      await vi.advanceTimersByTimeAsync(1_500);
      const replaced = await pending;
      expect(entries).toEqual([{ label: 'scheduler', method: 'POST', path: '/api/session', port: '4', tag: null, message: null }]);
      expect(replaced.status).toBe(403);
      expect(replaced.headers.get('content-encoding')).toBeNull();
      expect(await replaced.text()).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands the caller a 403 carrying the refusal it read', async () => {
    const body = { _tag: 'ForbiddenError', message: 'Cross-site requests to the API are not allowed' };
    const replaced = await logForbiddenResponse('skills', 'http://127.0.0.1:5/api/skill', undefined, refusal(body), () => {});
    expect(replaced.status).toBe(403);
    expect(await replaced.json()).toEqual(body);
  });
});

describe('withForbiddenResponseLog with the OpenCode SDK', () => {
  it('is wired into the skills client: a real 403 is logged with its tag and port', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 403;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ _tag: 'ForbiddenError', message: 'Cross-site requests to the API are not allowed' }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const client = createSkillClientFactory(
        () => ({ Authorization: `Basic ${SECRET}` }),
        (fetchPath) => `http://127.0.0.1:${port}${fetchPath}`,
      )(DIRECTORY);
      await expect(client.skill.list()).rejects.toThrow('UnexpectedStatus: 403');
      expect(warn.mock.calls.find(([message]) => message === '[opencode-403] OpenCode refused a request:')?.[1]).toEqual({
        label: 'skills',
        method: 'GET',
        path: '/api/skill',
        port: String(port),
        tag: 'ForbiddenError',
        message: 'Cross-site requests to the API are not allowed',
      });
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain('fixture/private');
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
  it('leaves the SDK error unchanged and records what refused the request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = OpenCode.make({
      baseUrl: 'http://127.0.0.1:64493',
      headers: { Authorization: `Basic ${SECRET}`, 'x-opencode-directory': encodeURIComponent(DIRECTORY) },
      fetch: withForbiddenResponseLog('skills', async () =>
        refusal({ _tag: 'ForbiddenError', message: 'Cross-site requests to the API are not allowed' })),
    });
    await expect(client.skill.list()).rejects.toThrow('UnexpectedStatus: 403');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toEqual({
      label: 'skills',
      method: 'GET',
      path: '/api/skill',
      port: '64493',
      tag: 'ForbiddenError',
      message: 'Cross-site requests to the API are not allowed',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  });

  it('returns successful responses untouched and logs nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ok = new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    const wrapped = withForbiddenResponseLog('skills', async () => ok);
    expect(await wrapped('http://127.0.0.1:1/api/skill')).toBe(ok);
    expect(warn).not.toHaveBeenCalled();
  });
});
