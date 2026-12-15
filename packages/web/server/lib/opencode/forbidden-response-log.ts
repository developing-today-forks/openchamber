// The OpenCode SDK discards the body of an undeclared status, so a 403 from
// OpenCode reaches callers as a bare "UnexpectedStatus: 403" with nothing
// naming what refused it. This records the refusal's error tag and message,
// with the request's method, path and target port, before the SDK sees the
// response. Request headers, query strings and directories are never logged.

import { isPlainObject, isString } from '../shared/object-guards.js';

const MAX_MESSAGE_LENGTH = 300;
// OpenCode's refusal is a small JSON object; anything bigger or slower is not
// worth holding a caller for, since the scheduler's run signal can be long.
const MAX_BODY_BYTES = 2048;
const BODY_READ_TIMEOUT_MS = 1_500;

// The fetch inputs this module describes. Spelled out instead of the global
// `RequestInfo` name: this file is also type-checked through the VS Code
// extension's program (lib: ES2022, no DOM), where that global is not
// declared, while the server program (DOM lib) resolves it to exactly this
// union — `RequestInfo` there is `Request | string`.
export type FetchInput = Request | URL | string;

export type ForbiddenResponseLogEntry = {
  label: string;
  method: string;
  path: string;
  port: string;
  tag: string | null;
  message: string | null;
};

const describeRequest = (input: FetchInput, init?: { method?: string }) => {
  const raw = input instanceof Request ? input.url : String(input);
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  try {
    const url = new URL(raw);
    return { method, path: url.pathname, port: url.port || (url.protocol === 'https:' ? '443' : '80') };
  } catch {
    return { method, path: '(unparsed)', port: '(unknown)' };
  }
};

// Reads the 403 body itself rather than a clone: a clone shares one stream
// with the original, and cancelling it waits for the unread original. The
// timer cancels through the reader, since a locked stream refuses
// body.cancel(). The cap matches readBoundedResponseText's behavior.
const readBody = async (response: Response) => {
  const declared = Number(response.headers.get('content-length'));
  const reader = response.body?.getReader();
  if (!reader) return '';
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    await reader.cancel().catch(() => {});
    return null;
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => {});
  }, BODY_READ_TIMEOUT_MS);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    // A cancelled read ends like a finished one; what arrived before the
    // deadline is not the whole body.
    return timedOut ? null : Buffer.concat(chunks, size).toString('utf8');
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

const parseRefusal = (text: string | null) => {
  try {
    const body: unknown = text === null ? null : JSON.parse(text);
    if (!isPlainObject(body)) return { tag: null, message: null };
    return {
      tag: isString(body._tag) ? body._tag : null,
      message: isString(body.message) ? body.message.slice(0, MAX_MESSAGE_LENGTH) : null,
    };
  } catch {
    return { tag: null, message: null };
  }
};

/**
 * Logs a 403 with what refused it and returns the response the caller should
 * use: the same object for any other status, and for a 403 a new response with
 * the same status, status text, headers and the bytes read (empty when the body
 * was too large or too slow).
 */
export const logForbiddenResponse = async (
  label: string,
  input: FetchInput,
  init: { method?: string } | undefined,
  response: Response,
  log: (message: string, entry: ForbiddenResponseLogEntry) => void = (message, entry) => console.warn(message, entry),
): Promise<Response> => {
  if (response.status !== 403) return response;
  const request = describeRequest(input, init);
  const text = await readBody(response);
  log('[opencode-403] OpenCode refused a request:', { label, ...request, ...parseRefusal(text) });
  const headers = new Headers(response.headers);
  // The bytes below are already decoded and complete (or empty).
  for (const name of ['content-length', 'content-encoding', 'transfer-encoding']) headers.delete(name);
  return new Response(text ?? '', { status: response.status, statusText: response.statusText, headers });
};

/** Wraps a fetch so a 403 from OpenCode is logged with what refused it. */
export const withForbiddenResponseLog = <I extends FetchInput, N extends { method?: string } | undefined>(
  label: string,
  run: (input: I, init?: N) => Promise<Response>,
) => async (input: I, init?: N): Promise<Response> => logForbiddenResponse(label, input, init, await run(input, init));
