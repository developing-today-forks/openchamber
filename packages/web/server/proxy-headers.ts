const BROWSER_FETCH_METADATA_HEADERS = ['sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user'];

const PROXIED_CREDENTIAL_HEADERS = ['authorization', 'cookie'];

const filteredRequestHeaders = new Set([
  ...PROXIED_CREDENTIAL_HEADERS,
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'accept-encoding',
  ...BROWSER_FETCH_METADATA_HEADERS,
]);

export const PROXY_REQUEST_HEADERS_TO_STRIP = [...PROXIED_CREDENTIAL_HEADERS, ...BROWSER_FETCH_METADATA_HEADERS];

const filteredResponseHeaders = new Set([
  'set-cookie',
  'clear-site-data',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'www-authenticate',
  'content-encoding',
]);

const connectionNominatedHeaders = (value: string | string[] | null | undefined) => {
  const nominated = new Set<string>();

  for (const part of (Array.isArray(value) ? value : [value])) {
    if (!part) continue;
    for (const token of String(part).split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized.length > 0) {
        nominated.add(normalized);
      }
    }
  }

  return nominated;
};

export const collectForwardProxyHeaders = (requestHeaders: IncomingHttpHeaders | null | undefined, authHeaders: { Authorization?: string } = {}) => {
  const headers: Record<string, string> = {};
  const nominated = connectionNominatedHeaders(requestHeaders?.connection);

  for (const [key, value] of Object.entries(requestHeaders || {})) {
    if (!value) continue;
    const normalizedKey = key.toLowerCase();
    if (filteredRequestHeaders.has(normalizedKey)) continue;
    if (nominated.has(normalizedKey)) continue;
    headers[normalizedKey] = Array.isArray(value) ? value.join(', ') : String(value);
  }

  if (authHeaders.Authorization) {
    headers.Authorization = authHeaders.Authorization;
  }

  return headers;
};

export const shouldForwardProxyResponseHeader = (key: string | null | undefined) => {
  if (!isString(key) || key.trim().length === 0) {
    return false;
  }

  return !filteredResponseHeaders.has(key.toLowerCase());
};

interface HeaderResponse {
  setHeader: (key: string, value: string) => void;
}

const isHeaderResponse = (value: { setHeader?: unknown } | null | undefined): value is HeaderResponse =>
  typeof value?.setHeader === 'function';

export const applyForwardProxyResponseHeaders = (responseHeaders: Pick<Headers, 'entries'> & Partial<Pick<Headers, 'getSetCookie'>> | null | undefined, response: HeaderResponse | null | undefined) => {
  if (!responseHeaders || !isHeaderResponse(response)) {
    return;
  }

  const groupedHeaders = new Map();
  const entries = [...responseHeaders.entries()];
  const nominated = connectionNominatedHeaders(entries.find(([key]) => key.toLowerCase() === 'connection')?.[1]);

  for (const [key, value] of entries) {
    if (!shouldForwardProxyResponseHeader(key)) {
      continue;
    }
    if (nominated.has(key.toLowerCase())) {
      continue;
    }

    const normalizedKey = key.toLowerCase();
    const header = groupedHeaders.get(normalizedKey);
    if (header) {
      header.values.push(value);
    } else {
      groupedHeaders.set(normalizedKey, { key, values: [value] });
    }
  }

  const setCookies = responseHeaders.getSetCookie?.();
  if (setCookies && setCookies.length > 0) {
    groupedHeaders.set('set-cookie', { key: 'set-cookie', values: setCookies });
  }

  for (const { key, values } of groupedHeaders.values()) {
    response.setHeader(key, values.length === 1 ? values[0] : values);
  }
};
import type { IncomingHttpHeaders } from 'node:http';
import { isString } from './lib/shared/guards.js';
