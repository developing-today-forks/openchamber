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
