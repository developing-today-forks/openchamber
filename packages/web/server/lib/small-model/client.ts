import os from 'node:os';
import path from 'node:path';
import { OpenCode } from '@opencode/client';
import { z } from 'zod';
import type { ModelInfo, OpenCodeClient } from '@opencode/client';
import type { SmallModelClient } from './contracts.js';
import { asNonEmptyString } from '../shared/guards.js';
import { parseModelSelection } from '../opencode/config-v2.js';
import { MANAGED_CONFIG_FILE_NAME } from '../opencode/instance-dir.js';
import { readTitleModel } from './title-model.js';
import { readLocationCatalog, waitForLocationPlugins } from '../opencode/location-plugins.js';
import { fetchWithRequestTimeout } from '../shared/request-timeout.js';

export interface OpenCodeRuntimeProviders {
  buildOpenCodeUrl: (requestPath: string, query: string) => string;
  getOpenCodeAuthHeaders: () => Record<string, string>;
  getDefaultDirectory?: () => string | null | Promise<string | null>;
}

export interface SmallModelRef {
  providerID: string;
  modelID: string;
  variant?: string;
}

interface TrustRefusal {
  code: 'opencode_trust_required';
  message?: unknown;
  directory?: unknown;
}

const isTrustRefusal = (value: unknown): value is TrustRefusal =>
  value !== null && (typeof value === 'object' || typeof value === 'function')
  && 'code' in value && value.code === 'opencode_trust_required';

const hasCause = (value: unknown): value is { cause?: unknown } =>
  value !== null && (typeof value === 'object' || typeof value === 'function');

const isDirectory = (value: unknown): value is string => typeof value === 'string';

const hasModelId = <T>(value: T): value is T & { id: string } =>
  Boolean(value) && typeof value === 'object' && value !== null
  && 'id' in value && typeof value.id === 'string';

const TrustRefusalResponse = z.object({
  code: z.literal('opencode_trust_required'),
  directory: z.string().trim().min(1),
});

/**
 * Cap for a 403 trust-refusal error body. The refusal payload is a small
 * JSON object ({ code, message, directory }) — a few hundred bytes at
 * most — so 8 KiB leaves ample headroom while bounding how much a single
 * failed request can buffer. Bodies over the cap, malformed JSON, or an
 * unreadable clone are treated as "not a refusal": the caller returns the
 * original response untouched so the SDK keeps its normal error handling,
 * and the clone is cancelled on over-cap instead of being read to the end.
 */
export const TRUST_REFUSAL_BODY_MAX_BYTES = 8_192;

async function readTrustRefusal(response: Response) {
  try {
    const clone = response.clone();
    const reader = clone.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > TRUST_REFUSAL_BODY_MAX_BYTES) {
        // A cloned body's tee waits for both branches to cancel. Let the
        // caller consume the untouched original instead of waiting on it here.
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const parsed = TrustRefusalResponse.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

let connection: OpenCodeRuntimeProviders | null = null;

export function configureOpenCodeRuntimeProviders(next: OpenCodeRuntimeProviders | null) {
  connection = next ?? null;
}

export function resetOpenCodeRuntimeProviders() {
  modelCache = null;
  modelCacheKey = '';
  modelCacheAt = 0;
}

const stripTrailingSlash = (value: string) => value.replace(/\/+$/, '');

export function getSmallModelClient(directory?: string | null, request?: {
  signal: AbortSignal | undefined;
  timeoutMs: number | undefined;
}): SmallModelClient | null {
  if (!connection) return null;
  let baseUrl;
  try {
    baseUrl = stripTrailingSlash(connection.buildOpenCodeUrl('', ''));
  } catch {
    return null;
  }
  const headers = { ...connection.getOpenCodeAuthHeaders() };
  const requested = isDirectory(directory) ? directory.trim() : '';
  const { getDefaultDirectory } = connection;
  return OpenCode.make({
    baseUrl,
    headers,
    fetch: async (input, init) => {
      const scope = requested || await getDefaultDirectory?.() || null;
      const scopedHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (scope) scopedHeaders.set('x-opencode-directory', encodeURIComponent(scope));
      const signal = request?.signal && init?.signal
        ? AbortSignal.any([request.signal, init.signal])
        : request?.signal ?? init?.signal;
      signal?.throwIfAborted();
      const { body, ...rest } = init ?? {};
      const fetchOptions: RequestInit = { ...rest, headers: scopedHeaders };
      if (body !== undefined) fetchOptions.body = body;
      if (signal) fetchOptions.signal = signal;
      const response = await fetchWithRequestTimeout(globalThis.fetch, input, fetchOptions, request?.timeoutMs);
      if (response.status === 403) {
        const body = await readTrustRefusal(response);
        if (body) {
          const directory = body.directory;
          throw Object.assign(
            new Error(`OpenCode is paused for ${directory}. Open the folder in OpenChamber and trust its configuration before trying again.`),
            { statusCode: 403, code: body.code, directory },
          );
        }
      }
      return response;
    },
  });
}

/**
 * Deadline for one catalog read. The SDK composes no default deadline, so
 * without a signal a stalled OpenCode hangs model resolution forever -
 * before the generation budget in index.js even starts. These reads are
 * loopback calls that answer in well under a second on a healthy instance;
 * 15 seconds (the deadline the quota providers use for the same kind of
 * read) only ever fires on a genuine stall, and the callers' existing
 * failure fallbacks take it from there.
 */
export const CATALOG_READ_TIMEOUT_MS = 15_000;

const catalogRequestOptions = () => ({ signal: AbortSignal.timeout(CATALOG_READ_TIMEOUT_MS) });

const MODEL_CACHE_TTL_MS = 30_000;
let modelCache: ModelInfo[] | null = null;
let modelCacheKey = '';
let modelCacheAt = 0;

const unwrap = <T>(payload: { data: T[] }) => (Array.isArray(payload?.data) ? payload.data : []);

export function getTrustRefusal(cause: unknown) {
  if (isTrustRefusal(cause)) return cause;
  if (hasCause(cause) && isTrustRefusal(cause.cause)) return cause.cause;
  return null;
}

export async function listModelInfos(client: OpenCodeClient, directory?: string | null, selection?: 'configured-only' | 'explicit-only') {
  const key = isDirectory(directory) ? directory : '';
  if (modelCache && modelCacheKey === key && Date.now() - modelCacheAt < MODEL_CACHE_TTL_MS) {
    return modelCache;
  }
  try {
    await waitForLocationPlugins(client);
    const models = unwrap(await client.model.list(undefined, catalogRequestOptions()));
    if (models.length === 0) return models;
    modelCache = models;
    modelCacheKey = key;
    modelCacheAt = Date.now();
    return models;
  } catch (error) {
    const refusal = getTrustRefusal(error);
    if (refusal) throw refusal;
    if (selection === 'configured-only') throw error;
    return modelCacheKey === key && modelCache ? modelCache : [];
  }
}

export async function listProviderInfos(client: OpenCodeClient) {
  try {
    await waitForLocationPlugins(client);
    return unwrap(await client.provider.list(undefined, catalogRequestOptions()));
  } catch (error) {
    const refusal = getTrustRefusal(error);
    if (refusal) throw refusal;
    return [];
  }
}

export async function getDefaultModelInfo(client: OpenCodeClient) {
  try {
    const payload = await client.model.default(undefined, catalogRequestOptions());
    const info = payload?.data ?? payload;
    return hasModelId(info) ? info : null;
  } catch (error) {
    const refusal = getTrustRefusal(error);
    if (refusal) throw refusal;
    return null;
  }
}

const readUserTitleModelRef = async (client: OpenCodeClient): Promise<SmallModelRef | null> => {
  const entries = await client.config.get();
  for (const entry of entries.toReversed()) {
    if (entry.type !== 'document' || (entry.path && path.basename(entry.path) === MANAGED_CONFIG_FILE_NAME)) continue;
    const ref = parseModelSelection(entry.info.agents?.title?.model);
    if (ref) return ref;
  }
  return null;
};

export async function getConfiguredSmallModelRef(client: OpenCodeClient, selection?: 'configured-only') {
  try {
    const { model } = (await client.agent.get({ agentID: 'title' }, catalogRequestOptions())).data;
    if (!model) return null;
    const picked = readTitleModel();
    if (picked?.providerID === model.providerID && picked.modelID === model.id) return await readUserTitleModelRef(client);
    const ref: SmallModelRef = { providerID: model.providerID, modelID: model.id };
    const variant = asNonEmptyString(model.variant);
    if (variant) ref.variant = variant;
    return ref;
  } catch (error) {
    const refusal = getTrustRefusal(error);
    if (refusal) throw refusal;
    if (selection === 'configured-only') throw error;
    return null;
  }
}

export function findModelInfo<ProviderID, ModelID>(models: ModelInfo[], providerID: ProviderID, modelID: ModelID) {
  const ofProvider = models.filter((model) => model?.providerID === providerID);
  return ofProvider.find((model) => model.id === modelID)
    ?? ofProvider.find((model) => model.modelID === modelID)
    ?? null;
}

export async function isModelMissingFromGlobalCatalog<ProviderID, ModelID>(
  directory: string,
  providerID: ProviderID,
  modelID: ModelID,
  signal?: AbortSignal,
): Promise<boolean> {
  const globalDir = process.env.XDG_CONFIG_HOME
    ? path.join(process.env.XDG_CONFIG_HOME, 'opencode')
    : path.join(os.homedir(), '.config', 'opencode');
  if (path.resolve(directory) === path.resolve(globalDir)) return false;
  const globalClient = getSmallModelClient(globalDir);
  if (!globalClient) return false;
  try {
    if (!(await waitForLocationPlugins(globalClient, signal))) return false;
    const models = unwrap(await globalClient.model.list(undefined, signal ? { signal } : undefined));
    if (models.length === 0) return false;
    return findModelInfo(models, providerID, modelID) === null;
  } catch {
    return false;
  }
}

export async function readOpenCodeCatalog(directory: string | null) {
  const client = getSmallModelClient(directory);
  if (!client) throw new Error('OpenCode on this computer is not running');
  const [models, providers] = await readLocationCatalog(client);
  if (!Array.isArray(providers?.data) || !Array.isArray(models?.data)) throw new Error('OpenCode answered no provider list');
  return { providers: providers.data, models: models.data };
}
