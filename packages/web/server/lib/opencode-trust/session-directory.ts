import { z } from 'zod';
import type { SessionDirectoryOptions, SessionDirectoryResolver } from './contracts.js';
import { readBoundedResponseJson } from '../shared/response-body.js';

const SESSION_DIRECTORY_CACHE_MS = 60 * 1000;
const SESSION_DIRECTORY_CACHE_LIMIT = 500;
const SESSION_LOOKUP_TIMEOUT_MS = 15 * 1000;
const SESSION_LOOKUP_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

const sessionRecordSchema = z.object({ location: z.object({ directory: z.string() }) });
const sessionResponseSchema = z.union([
  z.object({ data: sessionRecordSchema }).transform((payload) => payload.data.location.directory),
  sessionRecordSchema.transform((record) => record.location.directory),
]);

export const createSessionDirectoryResolver = ({ fetchImpl, buildOpenCodeUrl, getOpenCodeAuthHeaders, now = Date.now }: SessionDirectoryOptions): SessionDirectoryResolver => {
  const cache = new Map<string, { at: number; directory: string }>();
  return async (sessionID, { fresh = false } = {}) => {
    const cached = cache.get(sessionID);
    if (!fresh && cached && now() - cached.at < SESSION_DIRECTORY_CACHE_MS) return cached.directory;
    const response = await fetchImpl(buildOpenCodeUrl(`/api/session/${encodeURIComponent(sessionID)}`, ''), {
      headers: { Accept: 'application/json', ...getOpenCodeAuthHeaders() },
      signal: AbortSignal.timeout(SESSION_LOOKUP_TIMEOUT_MS),
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Session lookup answered ${response.status}`);
    }
    const directory = sessionResponseSchema.parse(await readBoundedResponseJson(response, SESSION_LOOKUP_RESPONSE_MAX_BYTES));
    cache.delete(sessionID);
    cache.set(sessionID, { at: now(), directory });
    if (cache.size > SESSION_DIRECTORY_CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    return directory;
  };
};
