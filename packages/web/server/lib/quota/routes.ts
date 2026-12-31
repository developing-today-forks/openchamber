import express from 'express';
import { z } from 'zod';
import { deleteManagedCredential, getManagedCredentialStatus, normalizers, readManagedCredential, writeManagedCredential } from './credentials/providers.js';
import { importCursorCredential, validateCursorCredential } from './providers/cursor.js';
import { claimClaudeLimitReset, listClaudeLimitResets } from './providers/claude/limit-reset-claim.js';
import { claimCodexLimitReset, listCodexLimitResets } from './providers/codex-limit-reset-claim.js';
import { fetchExeDevUsage } from './providers/exe-dev.js';
import { validateOpenDesignCredential } from './providers/opendesign.js';
import { aliases as zaiAliases, giftResetTypes as zaiGiftResetTypes, useZaiGiftReset } from './providers/zai.js';
import { asNonEmptyString } from '../shared/guards.js';
import { ENTERPRISE_MODE_ERROR, isEnterpriseMode } from '../enterprise-mode.js';
import { isHubRequest } from '../upstreams/own-origin.js';
import { fetchQuota as fetchZenmuxQuota } from './providers/zenmux.js';
import {
  listConfiguredQuotaProviders,
  fetchQuotaForProvider,
  fetchQuotaForProviderInstances,
  fetchQuotaPools,
} from './index.js';
import { listExtensionQuotaProviders } from './extension-registry.js';
import { QuotaRouteError } from './route-error.js';
import type { Application, Request, Response } from '../shared/http-contracts.js';
import type { CredentialJson, CursorCredential, ExeDevCredential, ManagedCredentialProvider, OpenDesignCredential, ZenmuxCredential } from './credentials/contracts.js';

interface Credentials {
  'exe-dev': ExeDevCredential;
  cursor: CursorCredential;
  zenmux: ZenmuxCredential;
  opendesign: OpenDesignCredential;
}

type CredentialValidators = { [Provider in ManagedCredentialProvider]: (credential: Credentials[Provider]) => Promise<void | Awaited<ReturnType<typeof fetchExeDevUsage>>> };

interface QuotaProviders {
  listConfiguredQuotaProviders: typeof listConfiguredQuotaProviders;
  fetchQuotaForProvider: typeof fetchQuotaForProvider;
  fetchQuotaForProviderInstances?: typeof fetchQuotaForProviderInstances;
  fetchQuotaPools?: typeof fetchQuotaPools;
}

export interface QuotaRoutesDependencies {
  getQuotaProviders?: () => Promise<QuotaProviders>;
}

// The endpoint resolves its providers from the quota module itself, the
// same module the CLI reads through (code#2490, #2282), rather than through
// an injected resolver. getQuotaProviders stays as a thin pass-through for
// tests that stub the provider set.
const defaultQuotaProviders: QuotaProviders = {
  listConfiguredQuotaProviders,
  fetchQuotaForProvider,
  fetchQuotaForProviderInstances,
  fetchQuotaPools,
};

const resolveQuotaProviders = async (getQuotaProviders: QuotaRoutesDependencies['getQuotaProviders']) => (
  getQuotaProviders ? getQuotaProviders() : defaultQuotaProviders
);
const accountUsageQuery = z.object({
  providers: z.string().max(1024).regex(/^[a-z0-9,-]+$/).transform((value) => value.split(',')),
  refresh: z.literal('1').optional(),
});

const isManagedProvider = (value: unknown): value is ManagedCredentialProvider =>
  typeof value === 'string' && Object.hasOwn(normalizers, value);

const hasMessage = (value: unknown): value is { message?: unknown } =>
  value !== null && value !== undefined;

const errorMessage = (cause: unknown) => {
  if (!hasMessage(cause)) throw new TypeError(`Cannot read properties of ${cause} (reading 'message')`);
  return cause.message;
};

const isCredentialJson = (value: unknown): value is CredentialJson => {
  const pending = [value];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry === null || typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') continue;
    if (typeof entry !== 'object') return false;
    pending.push(...Object.values(entry));
  }
  return true;
};

const hasGiftResetFields = (value: unknown): value is { recordId?: unknown; resetType?: unknown; grantType?: unknown } =>
  value !== null && value !== undefined;

const isGiftResetType = (value: unknown): value is string =>
  typeof value === 'string' && zaiGiftResetTypes.includes(value);

const limitResetTargetSchema = z.object({
  kind: z.enum(['session', 'weekly', 'model', 'general']),
  model: z.string().min(1).max(200).optional(),
  account: z.string().min(1).max(128),
});

const limitResetClaimsInFlight = new Set<string>();

const validators: CredentialValidators = {
  'exe-dev': fetchExeDevUsage,
  cursor: validateCursorCredential,
  zenmux: async (credential) => {
    const result = await fetchZenmuxQuota({ readCredential: () => credential });
    if (!result.ok) throw new Error(result.error ?? 'Credential validation failed');
  },
  opendesign: validateOpenDesignCredential,
};

const validateCredential = <Provider extends ManagedCredentialProvider>(providerId: Provider, credential: Credentials[Provider]) =>
  validators[providerId](credential);

const getProvider = (req: Request, res: Response) => {
  const providerId = req.params.providerId;
  if (!isManagedProvider(providerId)) {
    res.status(404).json({ code: 'UNSUPPORTED_PROVIDER', error: 'Unsupported credential provider' });
    return null;
  }
  return providerId;
};

const credentialError = (res: Response, cause: unknown) => res.status(400).json({
  code: 'INVALID_CREDENTIAL',
  error: cause instanceof Error ? cause.message : 'Credential validation failed',
});

export function registerQuotaRoutes(app: Application, { getQuotaProviders }: QuotaRoutesDependencies = {}) {
  app.use('/api/quota/credentials', (req, res, next) => {
    if (!isHubRequest(req)) return next();
    res.status(403).json({ code: 'host_only_route', error: 'Set up usage credentials in OpenChamber on this machine itself.' });
  });

  app.get('/api/quota/accounts/readable', async (req, res) => {
    const query = accountUsageQuery.safeParse(req.query);
    if (!query.success) return res.status(400).json({ code: 'INVALID_REQUEST' });
    res.set('Cache-Control', 'no-store');
    try {
      const { countReadableAccounts } = await import('./accounts.js');
      return res.json({ readable: await countReadableAccounts(query.data.providers) });
    } catch {
      return res.status(503).json({ code: 'ACCOUNT_USAGE_UNAVAILABLE' });
    }
  });

  app.get('/api/quota/accounts/usage', async (req, res) => {
    const query = accountUsageQuery.safeParse(req.query);
    if (!query.success) return res.status(400).json({ code: 'INVALID_REQUEST' });
    res.set('Cache-Control', 'no-store');
    try {
      const { listAccountUsage } = await import('./accounts.js');
      return res.json({ accounts: await listAccountUsage(query.data.providers, query.data.refresh === '1') });
    } catch {
      return res.status(503).json({ code: 'ACCOUNT_USAGE_UNAVAILABLE' });
    }
  });

  app.get('/api/quota/extensions', (_req, res) => {
    res.json({ extensions: listExtensionQuotaProviders() });
  });

  app.get('/api/quota/providers', async (_req, res) => {
    try {
      const { listConfiguredQuotaProviders } = await resolveQuotaProviders(getQuotaProviders);
      res.json({ providers: await listConfiguredQuotaProviders() });
    } catch (error) {
      console.error('Failed to list quota providers:', error);
      res.status(500).json({ error: errorMessage(error) || 'Failed to list quota providers' });
    }
  });

  // Registered before '/api/quota/:providerId': 'pools' is a surface of
  // its own, not a provider id — captured by the parameter route it
  // answered "Unsupported provider" and the pools surface did not exist
  // (code#12677).
  app.get('/api/quota/pools', async (_req, res) => {
    try {
      const { fetchQuotaPools } = await resolveQuotaProviders(getQuotaProviders);
      if (!fetchQuotaPools) {
        return res.status(501).json({ error: 'Quota pools are not available from this provider set' });
      }
      res.json(await fetchQuotaPools());
    } catch (error) {
      console.error('Failed to fetch quota pools:', error);
      res.status(500).json({ error: errorMessage(error) || 'Failed to fetch quota pools' });
    }
  });

  app.get('/api/quota/credentials/:providerId', (req, res) => {
    const providerId = getProvider(req, res);
    if (providerId) res.json(getManagedCredentialStatus(providerId));
  });

  app.put('/api/quota/credentials/:providerId', express.json({ limit: '16kb' }), async (req, res) => {
    const providerId = getProvider(req, res);
    if (!providerId) return;
    const credential = normalizers[providerId](isCredentialJson(req.body) ? req.body : undefined);
    if (!credential) return credentialError(res, new Error('Invalid credential'));
    try {
      await validateCredential(providerId, credential);
      res.json(writeManagedCredential(providerId, credential));
    } catch (error) {
      credentialError(res, error);
    }
  });

  app.post('/api/quota/credentials/:providerId/validate', async (req, res) => {
    const providerId = getProvider(req, res);
    if (!providerId) return;
    const credential = readManagedCredential(providerId);
    if (!credential) return res.status(404).json({ code: 'NOT_CONFIGURED', error: 'Not configured' });
    try {
      await validateCredential(providerId, credential);
      res.json({ valid: true });
    } catch (error) {
      credentialError(res, error);
    }
  });

  app.post('/api/quota/credentials/:providerId/import', async (req, res) => {
    const providerId = getProvider(req, res);
    if (!providerId) return;
    if (providerId !== 'cursor') return res.status(404).json({ code: 'IMPORT_UNAVAILABLE', error: 'Import unavailable' });
    try {
      res.json(await importCursorCredential());
    } catch (error) {
      credentialError(res, error);
    }
  });

  app.delete('/api/quota/credentials/:providerId', (req, res) => {
    const providerId = getProvider(req, res);
    if (!providerId) return;
    deleteManagedCredential(providerId);
    res.json({ configured: false });
  });

  app.get('/api/quota/:providerId', async (req, res) => {
    try {
      const { providerId } = req.params;
      if (!providerId) return res.status(400).json({ error: 'Provider ID is required' });
      const { fetchQuotaForProvider, fetchQuotaForProviderInstances } = await resolveQuotaProviders(getQuotaProviders);
      // Per-credential providers answer one labeled result per stored
      // credential (#474); the web route must carry all of them, not just the
      // active credential (#481). A single result keeps the long-standing
      // object shape so existing consumers see no change.
      if (fetchQuotaForProviderInstances) {
        const results = await fetchQuotaForProviderInstances(providerId);
        return res.json(results.length === 1 ? results[0] : results);
      }
      res.json(await fetchQuotaForProvider(providerId));
    } catch (error) {
      if (error instanceof QuotaRouteError) return res.status(error.status).json({ code: error.code, error: error.message });
      console.error('Failed to fetch quota:', error);
      res.status(500).json({ error: errorMessage(error) || 'Failed to fetch quota' });
    }
  });

  app.post('/api/quota/:providerId/gift-reset/use', express.json({ limit: '16kb' }), async (req, res) => {
    if (isHubRequest(req) && isEnterpriseMode()) return res.status(403).json({ code: 'enterprise_mode', error: ENTERPRISE_MODE_ERROR });
    try {
      const providerId = req.params.providerId;
      if (!providerId || !zaiAliases.includes(providerId)) {
        return res.status(404).json({ code: 'UNSUPPORTED_PROVIDER', error: 'Unsupported quota provider' });
      }
      const { recordId, resetType, grantType } = hasGiftResetFields(req.body) ? req.body : {};
      if (!Number.isFinite(recordId)
        || !isGiftResetType(resetType)
        || (grantType !== undefined && asNonEmptyString(grantType) === null)) {
        return res.status(400).json({ code: 'INVALID_REQUEST', error: 'Invalid gift reset request' });
      }
      await useZaiGiftReset({ recordId, resetType, grantType });
      res.json({ success: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message === 'Not configured') {
        return res.status(400).json({ code: 'NOT_CONFIGURED', error: 'Not configured' });
      }
      console.error('Failed to activate gift reset:', error);
      res.status(502).json({ error: message || 'Failed to activate gift reset' });
    }
  });

  app.get('/api/quota/:providerId/limit-resets', async (req, res) => {
    if (isHubRequest(req) && isEnterpriseMode()) return res.status(403).json({ code: 'enterprise_mode', error: ENTERPRISE_MODE_ERROR });
    const { providerId } = req.params;
    if (providerId !== 'claude' && providerId !== 'codex') {
      return res.status(404).json({ code: 'UNSUPPORTED_PROVIDER', error: 'Unsupported quota provider' });
    }
    try {
      res.json(providerId === 'claude' ? await listClaudeLimitResets() : await listCodexLimitResets());
    } catch (error) {
      if (error instanceof QuotaRouteError) return res.status(error.status).json({ code: error.code, error: error.message });
      console.error('Failed to read limit resets:', error);
      res.status(502).json({ code: 'RESETS_UNREADABLE', error: 'Failed to read the limit resets' });
    }
  });

  app.post('/api/quota/:providerId/limit-reset/use', express.json({ limit: '16kb' }), async (req, res) => {
    if (isHubRequest(req) && isEnterpriseMode()) return res.status(403).json({ code: 'enterprise_mode', error: ENTERPRISE_MODE_ERROR });
    const { providerId } = req.params;
    if (providerId !== 'claude' && providerId !== 'codex') {
      return res.status(404).json({ code: 'UNSUPPORTED_PROVIDER', error: 'Unsupported quota provider' });
    }
    if (!req.is('application/json')) {
      return res.status(415).json({ code: 'INVALID_REQUEST', error: 'A limit reset request must be JSON' });
    }
    const target = limitResetTargetSchema.safeParse(req.body);
    if (!target.success || (providerId === 'codex' && (target.data.kind !== 'general' || target.data.model !== undefined))) {
      return res.status(400).json({ code: 'INVALID_REQUEST', error: 'Invalid limit reset request' });
    }
    if (limitResetClaimsInFlight.has(providerId)) {
      return res.status(409).json({ code: 'RESET_REFUSED', error: 'A limit reset is already being used. Wait for it to finish.' });
    }
    limitResetClaimsInFlight.add(providerId);
    try {
      if (providerId === 'claude') await claimClaudeLimitReset(target.data);
      else await claimCodexLimitReset(target.data.account);
      res.json({ success: true });
    } catch (error) {
      if (error instanceof QuotaRouteError) return res.status(error.status).json({ code: error.code, error: error.message });
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      console.error('Failed to use a limit reset:', error);
      res.status(502).json({ code: 'RESET_FAILED', error: timedOut ? 'The request timed out before the reset was asked for. No reset was used.' : 'Failed to use the limit reset' });
    } finally {
      limitResetClaimsInFlight.delete(providerId);
    }
  });
}
