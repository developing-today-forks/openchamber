import type { JsonRequestBody, JsonRequestBodyValue } from './requestBodyTransport';

export function sessionMetadataRequest(sessionId: string, body: JsonRequestBody, conditional: boolean) {
  const values: { patch?: JsonRequestBodyValue; expected?: JsonRequestBodyValue } = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const expected = values.expected;
  if (conditional && expected === undefined) return null;
  const payload: JsonRequestBody = { sessionId };
  if (values.patch !== undefined) payload.patch = values.patch;
  if (conditional && expected !== undefined) payload.expected = expected;
  return {
    type: conditional ? 'api:sessions/metadata:compare-and-set' : 'api:sessions/metadata:set',
    payload,
  };
}
