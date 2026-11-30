import { readConfigLayers } from '../opencode/config-files.js';
import { asNonEmptyString, isFiniteNumber, isNumber, isRecord, isString } from '../shared/object-guards.js';
import {
  fetchQuotaForProviderInstances,
  listConfiguredQuotaProviders,
  listQuotaProviderCatalogue,
} from './providers/index.js';
import type { OpenCodeConfigLayer, OpenCodeConfigLayers } from '../opencode/config-files.js';
import type { JsonValue } from '../shared/json-values.js';

type PoolProviderResult = Awaited<ReturnType<typeof fetchQuotaForProviderInstances>>[number];

interface CatalogueEntry {
  id: string;
  aliases: string[];
}

/**
 * One route pool stated in the merged OpenCode config: a model whose
 * definition carries `targets` (a tier on the route provider, a plan on a
 * facade provider, or a stage route), with its member providers resolved
 * to quota provider ids.
 */
export interface ResolvedQuotaPool {
  poolId: string;
  providerId: string;
  modelId: string;
  name: string | null;
  targets: string[];
  /** Quota provider ids the pool's leaves bill, in first-seen order. */
  memberProviderIds: string[];
  /** Leaf provider ids no catalogue entry or alias resolves. */
  unresolvedProviders: string[];
}

export interface QuotaPoolMember {
  providerId: string;
  configured: boolean;
  /** Per-credential results for a configured member; null when not configured or the fetch failed. */
  results: PoolProviderResult[] | null;
}

export interface QuotaPoolBindingWindow {
  providerId: string;
  credentialId?: string;
  window: string;
  usedPercent: number;
  resetAt: string | number | null;
}

export interface QuotaPool extends ResolvedQuotaPool {
  configured: boolean;
  /**
   * True only when every configured member's binding window is full. A
   * member with no window data never counts toward exhaustion: an
   * unreadable pool is unknown, not closed.
   */
  exhausted: boolean;
  /**
   * The fullest of the configured members' operative binding windows (each
   * member's least-full credential), or null when none reported one.
   */
  bindingWindow: QuotaPoolBindingWindow | null;
  members: QuotaPoolMember[];
}

interface PoolModelDef {
  providerId: string;
  modelId: string;
  name: string | null;
  targets: string[] | null;
}

const targetRef = (entry: JsonValue): string | null => {
  if (isString(entry)) return entry;
  if (isRecord(entry)) return asNonEmptyString(entry.model);
  return null;
};

const parseRef = (ref: string): { providerId: string; modelId: string } | null => {
  const bare = ref.split('#')[0] ?? '';
  const slash = bare.indexOf('/');
  if (slash <= 0 || slash === bare.length - 1) return null;
  return { providerId: bare.slice(0, slash), modelId: bare.slice(slash + 1) };
};

/**
 * Resolve every route pool in the merged OpenCode config to the quota
 * providers its leaves bill. A pool is any config model with `targets`;
 * expansion follows target refs through other pool models (tiers seat
 * plans, plans seat provider leaves, class fallbacks append further
 * routes) with a visited set, so fallback cycles terminate. A target
 * whose model has no `targets` of its own — or is not in the config at
 * all, as with runtime-overlay catalog models — is a leaf, and its
 * provider is a member. Leaf provider ids resolve to quota ids through
 * the catalogue: an exact id first, then the aliases a catalogue entry
 * answers to (the Codex row's `openai`, a configured instance's own id).
 */
export const resolveRoutePools = (mergedConfig: OpenCodeConfigLayer | null, catalogue: readonly CatalogueEntry[]): ResolvedQuotaPool[] => {
  const index = new Map<string, PoolModelDef>();
  if (isRecord(mergedConfig)) {
    for (const sectionKey of ['provider', 'providers']) {
      const section = mergedConfig[sectionKey];
      if (!isRecord(section)) continue;
      for (const [providerId, providerDef] of Object.entries(section)) {
        if (!isRecord(providerDef) || !isRecord(providerDef.models)) continue;
        for (const [modelId, modelDef] of Object.entries(providerDef.models)) {
          if (!isRecord(modelDef)) continue;
          const key = `${providerId}/${modelId}`;
          if (index.has(key)) continue;
          const targets = Array.isArray(modelDef.targets)
            ? modelDef.targets.map(targetRef).filter((ref): ref is string => ref !== null)
            : null;
          index.set(key, { providerId, modelId, name: asNonEmptyString(modelDef.name), targets });
        }
      }
    }
  }

  const aliasToId = new Map<string, string>();
  for (const entry of catalogue) {
    if (!aliasToId.has(entry.id)) aliasToId.set(entry.id, entry.id);
    for (const alias of entry.aliases ?? []) {
      if (!aliasToId.has(alias)) aliasToId.set(alias, entry.id);
    }
  }

  const pools: ResolvedQuotaPool[] = [];
  for (const def of index.values()) {
    if (!def.targets) continue;
    const leaves: string[] = [];
    const seenLeaves = new Set<string>();
    const visited = new Set<string>([`${def.providerId}/${def.modelId}`]);
    const expand = (targets: string[]) => {
      for (const ref of targets) {
        const parsed = parseRef(ref);
        if (!parsed) continue;
        const key = `${parsed.providerId}/${parsed.modelId}`;
        const targetDef = index.get(key);
        if (targetDef?.targets) {
          if (visited.has(key)) continue;
          visited.add(key);
          expand(targetDef.targets);
        } else if (!seenLeaves.has(parsed.providerId)) {
          seenLeaves.add(parsed.providerId);
          leaves.push(parsed.providerId);
        }
      }
    };
    expand(def.targets);

    const memberProviderIds: string[] = [];
    const unresolvedProviders: string[] = [];
    for (const leaf of leaves) {
      const quotaId = aliasToId.get(leaf);
      if (quotaId) {
        if (!memberProviderIds.includes(quotaId)) memberProviderIds.push(quotaId);
      } else {
        unresolvedProviders.push(leaf);
      }
    }
    pools.push({
      poolId: `${def.providerId}/${def.modelId}`,
      providerId: def.providerId,
      modelId: def.modelId,
      name: def.name,
      targets: def.targets,
      memberProviderIds,
      unresolvedProviders,
    });
  }
  return pools;
};

export interface QuotaPoolsDeps {
  readLayers?: () => OpenCodeConfigLayers;
  listCatalogue?: typeof listQuotaProviderCatalogue;
  listConfigured?: typeof listConfiguredQuotaProviders;
  fetchInstances?: typeof fetchQuotaForProviderInstances;
  now?: () => number;
}

/**
 * The pools surface behind `GET /api/quota/pools`: every route pool in
 * the merged OpenCode config with per-pool attribution — each member
 * provider's per-credential quota results, the pool's binding window
 * (the fullest member window, the one that closes the pool first), and
 * whether every configured member is exhausted. Only configured members
 * are fetched; an unconfigured member is reported, never fetched, so a
 * held provider always answers with its own windows instead of the
 * dispatcher's "Unsupported provider".
 */
export const fetchQuotaPools = async (deps: QuotaPoolsDeps = {}): Promise<{ pools: QuotaPool[]; fetchedAt: number }> => {
  const readLayers = deps.readLayers ?? readConfigLayers;
  const listCatalogue = deps.listCatalogue ?? listQuotaProviderCatalogue;
  const listConfigured = deps.listConfigured ?? listConfiguredQuotaProviders;
  const fetchInstances = deps.fetchInstances ?? fetchQuotaForProviderInstances;
  const now = deps.now ?? Date.now;

  let mergedConfig: OpenCodeConfigLayer | null = null;
  try {
    mergedConfig = readLayers().mergedConfig;
  } catch (error) {
    console.error('Quota pools: failed to read the OpenCode config; answering no pools.', error);
  }

  const resolved = resolveRoutePools(mergedConfig, listCatalogue());
  const configuredIds = new Set(await listConfigured());
  const memberIds = [...new Set(resolved.flatMap((pool) => pool.memberProviderIds))].filter((id) => configuredIds.has(id));
  const resultsByProvider = new Map<string, PoolProviderResult[] | null>();
  await Promise.all(memberIds.map(async (id) => {
    try {
      resultsByProvider.set(id, await fetchInstances(id));
    } catch {
      resultsByProvider.set(id, null);
    }
  }));

  const pools = resolved.map((pool): QuotaPool => {
    const members: QuotaPoolMember[] = pool.memberProviderIds.map((providerId) => ({
      providerId,
      configured: configuredIds.has(providerId),
      results: configuredIds.has(providerId) ? resultsByProvider.get(providerId) ?? null : null,
    }));

    let bindingWindow: QuotaPoolBindingWindow | null = null;
    let configuredCount = 0;
    let exhaustedCount = 0;
    for (const member of members) {
      if (!member.configured) continue;
      configuredCount += 1;
      // Reduce per credential first: a credential's binding window is its
      // own fullest window, and the member's operative binding window is
      // the least-full of its credentials' — the member still serves while
      // any credential has headroom, so it counts toward exhaustion only
      // when every one of its credentials is full. A credential that
      // reported no window (or whose fetch failed) is not full: it leaves
      // the member unknown, not closed.
      let memberBinding: QuotaPoolBindingWindow | null = null;
      let sawCredentialWindow = false;
      let everyCredentialFull = true;
      for (const result of member.results ?? []) {
        if (!result?.ok) { everyCredentialFull = false; continue; }
        const windows = isRecord(result.usage) && isRecord(result.usage.windows) ? result.usage.windows : null;
        if (!windows) { everyCredentialFull = false; continue; }
        let credentialBinding: QuotaPoolBindingWindow | null = null;
        for (const [windowName, window] of Object.entries(windows)) {
          if (!isRecord(window)) continue;
          const usedPercent = window.usedPercent;
          if (!isFiniteNumber(usedPercent)) continue;
          if (!credentialBinding || usedPercent > credentialBinding.usedPercent) {
            const binding: QuotaPoolBindingWindow = {
              providerId: member.providerId,
              window: windowName,
              usedPercent,
              resetAt: isString(window.resetAt) || isNumber(window.resetAt) ? window.resetAt : null,
            };
            if (isString(result.credentialId)) binding.credentialId = result.credentialId;
            credentialBinding = binding;
          }
        }
        if (!credentialBinding) { everyCredentialFull = false; continue; }
        sawCredentialWindow = true;
        if (credentialBinding.usedPercent < 100) everyCredentialFull = false;
        if (!memberBinding || credentialBinding.usedPercent < memberBinding.usedPercent) memberBinding = credentialBinding;
      }
      if (sawCredentialWindow && everyCredentialFull) exhaustedCount += 1;
      if (memberBinding && (!bindingWindow || memberBinding.usedPercent > bindingWindow.usedPercent)) bindingWindow = memberBinding;
    }

    return {
      ...pool,
      configured: configuredCount > 0,
      exhausted: configuredCount > 0 && exhaustedCount === configuredCount,
      bindingWindow,
      members,
    };
  });

  return { pools, fetchedAt: now() };
};
