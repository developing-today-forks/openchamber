import * as z from 'zod';
import { readBoundedResponseText } from '../shared/response-body.js';

const TIMEOUT_MS = 30_000;

// Byte caps for this client's response bodies, enforced while streaming
// through the shared bounded reader: the timeout bounds duration, not
// bytes, and schema validation only runs after a body is buffered. The
// overrides list is a set of small entries, so 4 MiB is far past a
// legitimate payload; an error detail is a short message, capped like
// the other provider clients at 64 KiB.
export const ROUTE_OVERRIDES_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
export const ROUTE_OVERRIDES_ERROR_MAX_BYTES = 64 * 1024;

const routeOverrideWindowSchema = z.object({
  daysOfWeek: z.array(z.number()).optional(),
  daysOfMonth: z.array(z.number()).optional(),
  start: z.string().optional(),
  end: z.string().optional(),
  timezone: z.string().optional(),
  dates: z.array(z.string()).optional(),
  excludeDates: z.array(z.string()).optional(),
  excludeWindows: z.array(z.string()).optional(),
  from: z.number().optional(),
  until: z.number().optional(),
});

const routeOverrideEntrySchema = z.object({
  id: z.string(),
  action: z.enum(['avoid', 'prefer', 'allow-over-budget']),
  providers: z.array(z.string()),
  models: z.array(z.string()),
  routes: z.array(z.string()),
  fixed: z.boolean(),
  factor: z.number().optional(),
  weight: z.number().optional(),
  schedule: routeOverrideWindowSchema.optional(),
  until: z.number().optional(),
  text: z.string(),
  source: z.enum(['user', 'interpreter']),
  createdAt: z.number(),
  summary: z.string().optional(),
  origin: z.object({ key: z.string(), option: z.string() }).optional(),
});

const overrideListPayloadSchema = z.object({ data: z.array(routeOverrideEntrySchema) });
const overrideErrorDetailSchema = z.union([
  z.object({ error: z.string().min(1) }),
  z.object({ message: z.string().min(1) }),
]);

/** One route override as the server's `GET /api/route/overrides` returns it: the fields
 * core stores in `route-overrides.json`, plus the `summary`/`origin` decorations the
 * sentence interpreter attaches (opencode PR #2998). */
export type RouteOverrideEntry = z.infer<typeof routeOverrideEntrySchema>;

type OverrideErrorDetail = z.infer<typeof overrideErrorDetailSchema>;

type BuildUrl = (pathname: string, query: string) => string;
type AuthHeaders = () => Record<string, string>;
type FetchImpl = typeof fetch;

const overrideApiError = (code: string, status: number, message: string) =>
  Object.assign(new Error(message), { code, status });

const serverMessage = (detail: OverrideErrorDetail): string =>
  'error' in detail ? detail.error : detail.message;

const readJson = async <T>(response: Response, schema: z.ZodType<T>, maxBytes: number): Promise<T | null> => {
  try {
    // Bounded while streaming: an over-cap body is cancelled as soon as
    // it crosses the cap and reads as null here, exactly like a malformed
    // or schema-mismatched body did through response.json().
    const bounded = await readBoundedResponseText(response, maxBytes);
    if (bounded.tooLarge) return null;
    const parsed = schema.safeParse(JSON.parse(bounded.text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

export const createRouteOverridesClient = ({
  buildOpenCodeUrl,
  getOpenCodeAuthHeaders,
  fetchImpl = fetch,
}: {
  buildOpenCodeUrl: BuildUrl;
  getOpenCodeAuthHeaders: AuthHeaders;
  fetchImpl?: FetchImpl;
}) => {
  /** Runs one request and validates its response body against the endpoint schema. */
  const request = async <T>(
    pathname: string,
    responseSchema: z.ZodType<T>,
    { method = 'GET', body }: { method?: string; body?: unknown } = {},
  ): Promise<T | undefined> => {
    const url = new URL(buildOpenCodeUrl(pathname, ''));
    const headers = { ...getOpenCodeAuthHeaders() };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(TIMEOUT_MS) };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      throw overrideApiError(
        'unreachable',
        503,
        `OpenCode route overrides are unreachable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      const detail = await readJson(response, overrideErrorDetailSchema, ROUTE_OVERRIDES_ERROR_MAX_BYTES);
      const message = detail
        ? serverMessage(detail)
        : `OpenCode route overrides failed with HTTP ${response.status}`;
      throw overrideApiError('route-api', response.status, message);
    }
    if (response.status === 204) return undefined;
    const payload = await readJson(response, responseSchema, ROUTE_OVERRIDES_RESPONSE_MAX_BYTES);
    if (payload === null) {
      throw overrideApiError('route-api', 502, 'OpenCode route overrides answered with an invalid payload');
    }
    return payload;
  };

  const list = async (): Promise<RouteOverrideEntry[]> => {
    const payload = await request('/api/route/overrides', overrideListPayloadSchema);
    if (!payload) {
      throw overrideApiError('route-api', 502, 'OpenCode route overrides answered without a list payload');
    }
    return payload.data;
  };

  const add = async (items: RouteOverrideEntry[]): Promise<RouteOverrideEntry[]> => {
    let current: RouteOverrideEntry[] | undefined;
    for (const item of items) {
      const payload = await request('/api/route/overrides', overrideListPayloadSchema, { method: 'POST', body: item });
      if (!payload) {
        throw overrideApiError('route-api', 502, 'OpenCode route overrides answered without a list payload');
      }
      current = payload.data;
    }
    return current ?? list();
  };

  const remove = async (id: string): Promise<RouteOverrideEntry[]> => {
    const before = await list();
    if (!before.some((item) => item.id === id)) return before;
    await request(`/api/route/overrides/${encodeURIComponent(id)}`, z.undefined(), { method: 'DELETE' });
    return list();
  };

  return { list, add, remove };
};
