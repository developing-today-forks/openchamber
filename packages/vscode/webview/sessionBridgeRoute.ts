import { z } from 'zod';
import type { extractJsonBody, JsonRequestBody, JsonRequestBodyValue } from './requestBodyTransport';

type SessionBridgeRoute = { type: string; payload: JsonRequestBody } | { error: string };

const metadataBody = z.object({ patch: z.json().optional(), expected: z.json().optional() }).catch({});
const archivedDeleteBody = z.object({ archivedBefore: z.json().optional(), directory: z.json().optional() }).catch({});

const definedFields = (fields: Record<string, JsonRequestBodyValue | undefined>): JsonRequestBody =>
  Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, JsonRequestBodyValue] => entry[1] !== undefined));

export async function sessionBridgeRoute(
  pathname: string,
  method: string,
  readBody: () => ReturnType<typeof extractJsonBody>,
): Promise<SessionBridgeRoute | null> {
  if (method === 'POST' && pathname === '/api/openchamber/sessions/archive') return { type: 'api:sessions/archive', payload: await readBody() };
  if (method === 'POST' && pathname === '/api/openchamber/sessions/unarchive') return { type: 'api:sessions/unarchive', payload: await readBody() };
  const archivedDelete = pathname.match(/^\/api\/openchamber\/sessions\/([^/]+)\/delete-if-archived$/);
  if (method === 'POST' && archivedDelete) {
    const { archivedBefore, directory } = archivedDeleteBody.parse(await readBody());
    return { type: 'api:sessions/delete-if-archived', payload: definedFields({ sessionId: decodeURIComponent(archivedDelete[1]), archivedBefore, directory }) };
  }
  const metadata = pathname.match(/^\/api\/openchamber\/sessions\/([^/]+)\/metadata(\/compare-and-set)?$/);
  if (!metadata || (method !== 'GET' && method !== 'POST')) return null;
  const sessionId = decodeURIComponent(metadata[1]);
  if (method === 'GET') return { type: 'api:sessions/metadata:get', payload: { sessionId } };
  const { patch, expected } = metadataBody.parse(await readBody());
  if (!metadata[2]) return { type: 'api:sessions/metadata:set', payload: definedFields({ sessionId, patch }) };
  if (expected === undefined) return { error: 'expected must be an object' };
  return { type: 'api:sessions/metadata:compare-and-set', payload: definedFields({ sessionId, patch, expected }) };
}
