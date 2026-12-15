// The OpenCode SDK discards the body of an undeclared status, so a 403 from
// OpenCode reaches callers as a bare "UnexpectedStatus: 403" with nothing
// naming what refused it. This records the refusal's error tag and message,
// with the request's method, path and target port, before the SDK sees the
// response. Request headers, query strings and directories are never logged.

const MAX_MESSAGE_LENGTH = 300;

export type ForbiddenResponseLogEntry = {
  label: string;
  method: string;
  path: string;
  port: string;
  tag: string | null;
  message: string | null;
};

const describeRequest = (input: RequestInfo | URL, init?: { method?: string }) => {
  const raw = input instanceof Request ? input.url : String(input);
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  try {
    const url = new URL(raw);
    return { method, path: url.pathname, port: url.port || (url.protocol === 'https:' ? '443' : '80') };
  } catch {
    return { method, path: '(unparsed)', port: '(unknown)' };
  }
};

const readRefusal = async (response: Response) => {
  try {
    const body: unknown = await response.clone().json();
    if (!body || typeof body !== 'object') return { tag: null, message: null };
    const { _tag, message } = body as { _tag?: unknown; message?: unknown };
    return {
      tag: typeof _tag === 'string' ? _tag : null,
      message: typeof message === 'string' ? message.slice(0, MAX_MESSAGE_LENGTH) : null,
    };
  } catch {
    return { tag: null, message: null };
  }
};

export const logForbiddenResponse = async (
  label: string,
  input: RequestInfo | URL,
  init: { method?: string } | undefined,
  response: Response,
  log: (message: string, entry: ForbiddenResponseLogEntry) => void = (message, entry) => console.warn(message, entry),
) => {
  if (response.status !== 403) return;
  const request = describeRequest(input, init);
  const refusal = await readRefusal(response);
  log('[opencode-403] OpenCode refused a request:', { label, ...request, ...refusal });
};

/** Wraps a fetch so a 403 from OpenCode is logged with what refused it; the response is returned unchanged. */
export const withForbiddenResponseLog = <I extends RequestInfo | URL, N extends { method?: string } | undefined>(
  label: string,
  run: (input: I, init?: N) => Promise<Response>,
) => async (input: I, init?: N): Promise<Response> => {
  const response = await run(input, init);
  await logForbiddenResponse(label, input, init, response);
  return response;
};
