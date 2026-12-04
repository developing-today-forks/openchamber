const TIMEOUT_MS = 30_000;

/** One route override as the server's `GET /api/route/overrides` returns it: the fields
 * core stores in `route-overrides.json`, plus the `summary`/`origin` decorations the
 * sentence interpreter attaches (opencode PR #2998). */
export type RouteOverrideEntry = {
  id: string;
  action: string;
  providers: string[];
  models: string[];
  routes: string[];
  fixed: boolean;
  factor?: number;
  weight?: number;
  schedule?: Record<string, unknown>;
  until?: number;
  text: string;
  source: string;
  createdAt: number;
  summary?: string;
  origin?: { key: string; option: string };
};

/** The envelope every override endpoint wraps its `data` in. */
type OverrideListPayload = { data: RouteOverrideEntry[] };

type OverrideErrorDetail = { error: string } | { message: string };

type BuildUrl = (pathname: string, query: string) => string;
type AuthHeaders = () => Record<string, string>;
type FetchImpl = typeof fetch;

const overrideApiError = (code: string, status: number, message: string) =>
  Object.assign(new Error(message), { code, status });

/** A type guard, not a cast: it establishes that `value` carries an override `data` array
 * before any caller indexes it. */
const isOverrideListPayload = (value: unknown): value is OverrideListPayload => {
  if (typeof value !== 'object' || value === null) return false;
  // SAFETY: the `typeof`/null check above proves `value` is a non-null object before the
  // read; only `.data` is read here, which is this guard's whole purpose.
  const data = (value as { data?: unknown }).data;
  return Array.isArray(data);
};

/** A type guard for the server's `{ error }` / `{ message }` rejection body. */
const isErrorDetail = (value: unknown): value is OverrideErrorDetail => {
  if (typeof value !== 'object' || value === null) return false;
  // SAFETY: the `typeof`/null check above proves `value` is a non-null object; `.error` and
  // `.message` are read defensively and narrowed with `typeof` checks before this returns.
  const record = value as { error?: unknown; message?: unknown };
  const errorOk = typeof record.error === 'string' && record.error !== '';
  const messageOk = typeof record.message === 'string' && record.message !== '';
  return errorOk || messageOk;
};

const serverMessage = (detail: OverrideErrorDetail): string =>
  'error' in detail ? detail.error : detail.message;

const readJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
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
  /** Runs one request and returns its parsed body, or the `undefined` a 204 yields. The
   * body stays `unknown` here on purpose: each caller narrows it with a type guard. */
  const request = async (
    pathname: string,
    { method = 'GET', body }: { method?: string; body?: unknown } = {},
  ): Promise<unknown> => {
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
      const detail = await readJson(response);
      const message = isErrorDetail(detail)
        ? serverMessage(detail)
        : `OpenCode route overrides failed with HTTP ${response.status}`;
      throw overrideApiError('route-api', response.status, message);
    }
    if (response.status === 204) return undefined;
    return readJson(response);
  };

  const list = async (): Promise<RouteOverrideEntry[]> => {
    const payload = await request('/api/route/overrides');
    if (!isOverrideListPayload(payload)) {
      throw overrideApiError('route-api', 502, 'OpenCode route overrides answered without a list payload');
    }
    return payload.data;
  };

  const add = async (items: RouteOverrideEntry[]): Promise<RouteOverrideEntry[]> => {
    let current: RouteOverrideEntry[] | undefined;
    for (const item of items) {
      const payload = await request('/api/route/overrides', { method: 'POST', body: item });
      if (!isOverrideListPayload(payload)) {
        throw overrideApiError('route-api', 502, 'OpenCode route overrides answered without a list payload');
      }
      current = payload.data;
    }
    return current ?? list();
  };

  const remove = async (id: string): Promise<RouteOverrideEntry[]> => {
    const before = await list();
    if (!before.some((item) => item.id === id)) return before;
    await request(`/api/route/overrides/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return list();
  };

  return { list, add, remove };
};
