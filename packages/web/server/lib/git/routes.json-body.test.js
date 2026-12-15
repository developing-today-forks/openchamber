import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { registerGitRoutes } from './routes.js';

/**
 * Production-shaped HTTP tests for #3272.
 *
 * Production mounts registerGitRoutes on an app with no global JSON
 * parser, so these tests deliberately do the same: adding
 * app.use(express.json()) here would hide the very defect they exist to
 * catch. The routes must parse Git mutation bodies themselves, and
 * malformed or oversized JSON must be a client error that never
 * reaches the Git service.
 */
const createApp = (gitLibraryService) => {
  const app = express();
  registerGitRoutes(app, { gitLibraryService, jsonBodyLimit: '1kb' });
  return app;
};

describe('Git route JSON body parsing (#3272)', () => {
  it('parses a JSON commit body and reaches the injected service', async () => {
    const commit = vi.fn(async () => ({ sha: 'abc123' }));
    const app = createApp({ commit, stageFiles: vi.fn() });

    const response = await request(app)
      .post('/api/git/commit')
      .query({ directory: '/repo' })
      .send({ message: 'Add a thing', addAll: true })
      .expect(200);

    expect(response.body).toEqual({ sha: 'abc123' });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith('/repo', 'Add a thing', {
      addAll: true,
      files: undefined,
      stageFiles: undefined,
    });
  });

  it('parses a JSON stage body and reaches the injected service', async () => {
    const stageFiles = vi.fn(async () => undefined);
    const app = createApp({ commit: vi.fn(), stageFiles });

    await request(app)
      .post('/api/git/stage')
      .query({ directory: '/repo' })
      .send({ paths: ['a.txt', 'b.txt'] })
      .expect(200)
      .expect({ success: true });

    expect(stageFiles).toHaveBeenCalledTimes(1);
    expect(stageFiles).toHaveBeenCalledWith('/repo', ['a.txt', 'b.txt']);
  });

  it('rejects malformed JSON as a client error without invoking the service', async () => {
    const commit = vi.fn(async () => ({ sha: 'abc123' }));
    const app = createApp({ commit, stageFiles: vi.fn() });

    const response = await request(app)
      .post('/api/git/commit')
      .query({ directory: '/repo' })
      .set('Content-Type', 'application/json')
      .send('{"message": ')
      .expect(400);

    expect(response.body.code).toBe('INVALID_JSON_BODY');
    expect(commit).not.toHaveBeenCalled();
  });

  it('leaves a space-addressed body untouched for the downstream dispatcher (#3275)', async () => {
    // Production composition for isolated spaces: the Git parser runs
    // during route registration and the spaces dispatcher sees the request
    // afterwards; it rejects any request whose body the host already read
    // (space_request_body_consumed). The parser must therefore skip every
    // request the host's skipBodyParsing predicate selects, so the raw
    // body reaches the dispatcher unchanged.
    const commit = vi.fn(async () => ({ sha: 'abc123' }));
    const app = express();
    registerGitRoutes(app, {
      gitLibraryService: { commit, stageFiles: vi.fn() },
      jsonBodyLimit: '1kb',
      skipBodyParsing: (req) => String(req.query?.directory ?? '').startsWith('/spaces/'),
    });
    app.use((req, res) => {
      if (req.readableEnded) return res.json({ raw: '', consumedOnEntry: true });
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => res.json({ raw: Buffer.concat(chunks).toString('utf8'), consumedOnEntry: false }));
    });

    const payload = JSON.stringify({ message: 'Add a thing', addAll: true });
    const forwarded = await request(app)
      .post('/api/git/space-boundary-echo')
      .query({ directory: '/spaces/space1/repo' })
      .set('Content-Type', 'application/json')
      .send(payload)
      .expect(200);
    expect(forwarded.body).toEqual({ raw: payload, consumedOnEntry: false });
    expect(commit).not.toHaveBeenCalled();

    // A host (non-space) request to the same path is still parsed by the
    // Git parser, so the downstream reader sees no raw JSON body.
    const hosted = await request(app)
      .post('/api/git/space-boundary-echo')
      .query({ directory: '/repo' })
      .set('Content-Type', 'application/json')
      .send(payload)
      .expect(200);
    expect(hosted.body.raw).toBe('');
  });

  it('rejects oversized JSON as a client error without invoking the service', async () => {
    const commit = vi.fn(async () => ({ sha: 'abc123' }));
    const app = createApp({ commit, stageFiles: vi.fn() });

    const response = await request(app)
      .post('/api/git/commit')
      .query({ directory: '/repo' })
      .send({ message: 'x'.repeat(4096) })
      .expect(413);

    expect(response.body.code).toBe('INVALID_JSON_BODY');
    expect(commit).not.toHaveBeenCalled();
  });
});
