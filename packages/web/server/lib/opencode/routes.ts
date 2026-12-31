import { readOpenCodeInfo, isSupportedOpenCodeVersion } from './compatibility.js';
import { createSharedHealthProbe, parseHealthWaitMs, waitForOpenCodeHealth } from './health-wait.js';
import express from 'express';
import { z } from 'zod';
import { resolveNpmRegistryRequest } from '../npm/npm-registry-config.js';
import { readBoundedResponseJson, readBoundedResponseText } from '../shared/response-body.js';
import { readBoundedFile } from '../shared/bounded-file-read.js';
import { renameWithRetry } from '../shared/atomic-rename.js';
import { compareVersions } from '../version-order.js';
import fs from 'fs';
import path from 'path';
import {
  buildAppliedResponse,
} from './config-mutation-response.js';
import { getClaudeCliAuthStatus } from './claude-cli-auth.js';
import { outboundProxyUrlSchema, supportsOutboundProxySetting } from '../outbound-proxy.js';
import { OPENCODE_CONFIG_DIR } from './config-files.js';
import { settingsSurfaceOf } from '../settings/settings-files.js';
import { registerBehaviorConfigRoutes } from './behavior-config-routes.js';
import { errorFields, isConfigObject, optionalErrorFields, routeInputFields } from './route-inputs.js';
import { providerDiscoveryOwner } from './provider-discovery-owner.js';
import { machineProviderLabels } from './machine-provider-labels.js';
import { removeMachineProvider } from './machine-provider-removal.js';
import { machineProviderConfigPaths } from './machine-provider-endpoint.js';
import { getMessagingConfig, parseMessagingConfig, setMessagingConfig } from './messaging-config.js';
import { createSkillClientFactory } from './skill-body.js';
import {
  CREDENTIAL_LIST_ERROR,
  ENTERPRISE_MODE_ERROR,
  isCredentialListRequest,
  isEnterpriseMode,
  isProviderConnectRequest,
} from '../enterprise-mode.js';
import { discoverProviderModels } from './model-discovery.js';
import {
  modelSettingsRequestSchema,
  modelSettingsRequestError,
  checkProviderRemoval,
  readDisabledProviders,
  readModelSettings,
  readProviderOffState,
  setProviderDisabled,
  writeModelSettings,
} from './providers.js';
import { getModelsMetadata, peekModelsMetadata } from './models-metadata.js';
import { renewProviderAccount } from './login-exchange.js';
import { registeredProviderProjects, registerMachineProviderSetup } from './machine-provider-setup.js';
import { registerSettingsProjections } from './settings-projections.js';
import { isHubRequest } from '../upstreams/own-origin.js';
import { vcsInitRefusal, vcsInitRefusalBody } from '../git/repository-root.js';
import { isString, isBoolean, isRecord } from '../shared/object-guards.js';
import type { Application, RequestHandler } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import type { createOpenCodeResolutionRuntime } from './opencode-resolution-runtime.js';
import type { resolveOpenCodeUpgradeCapability } from './upgrade-capability.js';
import type { OpenCodeCompatibility } from './compatibility.js';
import type { getProviderSources, removeProviderConfig, upsertProviderConfig } from './providers.js';
import type { createProjectDirectoryRuntime } from '../projects/project-directory-runtime.js';
import type { SettingsSurface } from '../settings/settings-files.js';
import type { DiscoverProviderModelsOptions } from './model-discovery.js';

export interface OpenCodeRouteDependencies<Settings extends { opencodeBinary?: unknown } | null, SettingsResponse> {
  crypto: typeof import('node:crypto');
  getOpenCodeResolutionSnapshot: ReturnType<typeof createOpenCodeResolutionRuntime>['getOpenCodeResolutionSnapshot'];
  getOpenCodeUpgradeCapability: () => ReturnType<typeof resolveOpenCodeUpgradeCapability>;
  upgradeOpenCodeCli: () => Promise<void>;
  getOpenCodeCompatibility: () => Promise<OpenCodeCompatibility>;
  installOpenCodeV2: () => Promise<void>;
  formatSettingsResponse: (settings: Settings) => SettingsResponse;
  readSettingsFromDiskMigrated: (options?: { surface?: SettingsSurface | null }) => Promise<Settings>;
  takeSetAsideSettingsFiles: () => string[];
  persistSettings: (update: JsonObject, options?: { surface?: SettingsSurface | null; client?: string | null }) => Promise<SettingsResponse>;
  resolveProjectDirectory: ReturnType<typeof createProjectDirectoryRuntime>['resolveProjectDirectory'];
  getProviderSources: typeof getProviderSources;
  removeProviderConfig: typeof removeProviderConfig;
  upsertProviderConfig: typeof upsertProviderConfig;
  buildOpenCodeUrl: (route: string, prefix: string) => string;
  getOpenCodeAuthHeaders: () => Record<string, string>;
}

const isNumber = (value: unknown): value is number => typeof value === 'number';

// The local /api/info probes share one named 3s deadline: a stalled
// OpenCode must settle the version, upgrade-status and health answers with
// their existing error shapes instead of hanging them forever.
const OPENCODE_INFO_DEADLINE_MS = 3_000;
// `/api/info` is a fixed-shape version document; 64 KiB leaves generous headroom.
export const OPENCODE_INFO_MAX_BYTES = 64 * 1024;

// A registry /latest document for one package version is a few KB; 1 MiB is
// generous headroom while still bounding the memory a user-configured
// registry can make the upgrade-status poll buffer (#1040).
export const OPENCODE_LATEST_VERSION_MAX_BYTES = 1024 * 1024;
let openCodeInfoDeadlineMs = OPENCODE_INFO_DEADLINE_MS;

const isDottedVersion = (version: string) => /^\d+(\.\d+)*$/.test(version.split(/[-+]/)[0] ?? '');

/** Test hook: replace the /api/info probe deadline; no argument restores the default. */
export const setOpenCodeInfoDeadlineForTest = (ms = OPENCODE_INFO_DEADLINE_MS) => {
  openCodeInfoDeadlineMs = ms;
};

export const registerOpenCodeRoutes = <Settings extends { opencodeBinary?: unknown } | null, SettingsResponse>(app: Application, dependencies: OpenCodeRouteDependencies<Settings, SettingsResponse>) => {
  const {
    crypto: _crypto,
    getOpenCodeResolutionSnapshot,
    getOpenCodeUpgradeCapability,
    upgradeOpenCodeCli,
    getOpenCodeCompatibility,
    installOpenCodeV2,
    formatSettingsResponse,
    readSettingsFromDiskMigrated,
    takeSetAsideSettingsFiles,
    persistSettings,
    resolveProjectDirectory,
    getProviderSources,
    removeProviderConfig,
    upsertProviderConfig,
    buildOpenCodeUrl,
    getOpenCodeAuthHeaders,
  } = dependencies;

  let authLibrary: typeof import('./auth.js') | null = null;
  const getAuthLibrary = async () => {
    if (!authLibrary) {
      authLibrary = await import('./auth.js');
    }
    return authLibrary;
  };

  const fetchLatestOpenCodeVersion = async () => {
    const request = resolveNpmRegistryRequest('@opencode/cli', 'latest');
    const response = await fetch(request.url, {
      headers: { Accept: 'application/json', ...request.headers },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`OpenCode npm registry responded with ${response.status}`);
    }
    const bounded = await readBoundedResponseText(response, OPENCODE_LATEST_VERSION_MAX_BYTES);
    if (bounded.tooLarge) {
      throw new Error(`OpenCode npm registry latest document exceeds ${OPENCODE_LATEST_VERSION_MAX_BYTES} bytes`);
    }
    const payload: unknown = JSON.parse(bounded.text);
    const fields = routeInputFields(payload);
    const version = isString(fields?.version) ? fields.version.trim().replace(/^v/, '') : '';
    if (!version) throw new Error('Failed to resolve latest OpenCode version');
    return version;
  };

  registerSettingsProjections(app, { readSettingsFromDiskMigrated, persistSettings }, settingsSurfaceOf);

  app.get('/api/config/settings', async (req, res) => {
    try {
      const surface = settingsSurfaceOf(req);
      const settings = await readSettingsFromDiskMigrated({ surface });
      const setAside = takeSetAsideSettingsFiles();
      const response = {
        ...formatSettingsResponse(settings),
        outboundProxySupported: supportsOutboundProxySetting() && surface !== 'mobile' && surface !== 'vscode',
      };
      res.json(setAside.length > 0 ? { ...response, settingsFilesSetAside: setAside } : response);
    } catch (error) {
      console.error('Failed to read settings:', error);
      res.status(500).json({ error: 'Failed to read settings' });
    }
  });

  app.get('/api/config/opencode-resolution', async (_req, res) => {
    try {
      const settings = await readSettingsFromDiskMigrated();
      const resolution = await getOpenCodeResolutionSnapshot(settings);
      res.json(resolution);
    } catch (error) {
      console.error('Failed to resolve OpenCode binary:', error);
      res.status(500).json({ error: 'Failed to resolve OpenCode binary' });
    }
  });

  app.get('/api/opencode/compatibility', async (_req, res) => {
    try { res.json(await getOpenCodeCompatibility()); }
    catch { res.status(503).json({ error: 'Could not check OpenCode compatibility.' }); }
  });

  let installInFlight: Promise<boolean> | null = null;
  app.post('/api/opencode/install-v2', async (_req, res) => {
    try {
      if (!installInFlight) {
        installInFlight = (async () => {
          const compatibility = await getOpenCodeCompatibility();
          if (!compatibility.canInstall) return false;
          await installOpenCodeV2();
          return true;
        })().finally(() => { installInFlight = null; });
      }
      const installed = await installInFlight;
      if (!installed) return res.status(409).json({ success: false, error: 'Automatic OpenCode v2 installation is unavailable for this runtime.' });
      return res.json({ success: true });
    } catch {
      return res.status(500).json({ success: false, error: 'OpenCode v2 installation or restart failed. Retry or use the installation guide.' });
    }
  });

  let upgradeInFlight: Promise<void> | null = null;
  app.post('/api/opencode/upgrade', async (_req, res) => {
    const capability = getOpenCodeUpgradeCapability();
    if (!capability.supported) {
      const bundled = capability.reason === 'bundled';
      const pinned = capability.reason === 'policy';
      return res.status(409).json({
        success: false,
        code: bundled ? 'OPENCODE_UPGRADE_MANAGED_BY_OPENCHAMBER' : 'OPENCODE_UPGRADE_UNSUPPORTED',
        error: bundled
          ? 'OpenCode is bundled with OpenChamber Desktop and updates with the app.'
          : pinned
            ? 'Your administrator manages this OpenCode installation.'
            : 'This OpenCode runtime cannot be upgraded by OpenChamber.',
      });
    }
    try {
      if (!upgradeInFlight) {
        upgradeInFlight = upgradeOpenCodeCli().finally(() => { upgradeInFlight = null; });
      }
      await upgradeInFlight;
      return res.json({ success: true });
    } catch (error) {
      return res.status(500).json({ success: false, error: errorFields(error).message });
    }
  });

  app.get('/api/opencode/upgrade-status', async (_req, res) => {
    try {
      const capability = getOpenCodeUpgradeCapability();
      // The info body is read inside its own task, not after Promise.all:
      // the probe deadline keeps running while the registry fetch is in
      // flight, and reading the body only afterwards can hit the abort and
      // discard an answer that arrived promptly (Codex finding, PR #799).
      const readInfo = async () => {
        const response = await fetch(buildOpenCodeUrl('/api/info', ''), {
          method: 'GET',
          headers: { Accept: 'application/json', ...getOpenCodeAuthHeaders() },
          signal: AbortSignal.timeout(openCodeInfoDeadlineMs),
        });
        const body = await readBoundedResponseJson(response, OPENCODE_INFO_MAX_BYTES);
        return { response, info: isRecord(body) ? body : null };
      };
      const [{ response: healthResponse, info }, latestVersion] = await Promise.all([
        readInfo(),
        fetchLatestOpenCodeVersion().catch(() => null),
      ]);
      if (!healthResponse.ok) {
        return res.status(healthResponse.status).json({
          available: null,
          error: info?.error || healthResponse.statusText || 'Failed to read OpenCode version',
        });
      }
      const currentVersion = isString(info?.version) ? info.version.replace(/^v/, '') : null;
      if (!currentVersion || !latestVersion) {
        return res.json({ available: null, currentVersion, latestVersion: latestVersion || null, upgrade: capability });
      }
      // A malformed version on either side never claims an update.
      const available = capability.reason === 'bundled' || capability.reason === 'policy'
        ? false
        : isDottedVersion(latestVersion) && isDottedVersion(currentVersion) && compareVersions(latestVersion, currentVersion) > 0;
      return res.json({
        available,
        currentVersion,
        latestVersion,
        upgrade: capability,
      });
    } catch (error) {
      return res.status(500).json({
        available: null,
        error: error instanceof Error ? error.message : 'Failed to check OpenCode upgrade status',
      });
    }
  });

  const probeOpenCodeHealth = async () => {
    try {
      const healthResponse = await fetch(buildOpenCodeUrl('/api/info', ''), {
        method: 'GET',
        headers: { Accept: 'application/json', ...getOpenCodeAuthHeaders() },
        signal: AbortSignal.timeout(openCodeInfoDeadlineMs),
      });
      const rawInfo: unknown = await readBoundedResponseJson(healthResponse, OPENCODE_INFO_MAX_BYTES);
      const info = routeInputFields(rawInfo);
      if (!healthResponse.ok) {
        return {
          healthy: false,
          status: healthResponse.status,
          body: { healthy: false, error: info?.error || healthResponse.statusText || 'OpenCode health check failed' },
        };
      }
      const parsed = await readOpenCodeInfo(Response.json(rawInfo));
      const healthy = parsed !== null && isSupportedOpenCodeVersion(parsed.version);
      return { healthy, final: true, status: 200, body: { healthy } };
    } catch (error) {
      return {
        healthy: false,
        status: 503,
        body: { healthy: false, error: error instanceof Error ? error.message : 'OpenCode health check failed' },
      };
    }
  };

  const sharedOpenCodeHealthProbe = createSharedHealthProbe({ probe: probeOpenCodeHealth });

  app.get('/api/opencode/health', async (req, res) => {
    let clientGone = false;
    res.on('close', () => { clientGone = true; });
    const result = await waitForOpenCodeHealth({
      probe: sharedOpenCodeHealthProbe,
      waitMs: parseHealthWaitMs(req.query?.wait),
      isAborted: () => clientGone,
    });
    if (clientGone) return;
    return res.status(result.status).json(result.body);
  });

  app.get('/api/opencode/version', async (_req, res) => {
    try {
      const healthResponse = await fetch(buildOpenCodeUrl('/api/info', ''), {
        method: 'GET',
        headers: { Accept: 'application/json', ...getOpenCodeAuthHeaders() },
        signal: AbortSignal.timeout(openCodeInfoDeadlineMs),
      });
      const rawInfo: unknown = await readBoundedResponseJson(healthResponse, OPENCODE_INFO_MAX_BYTES);
      const info = routeInputFields(rawInfo);
      if (!healthResponse.ok) {
        return res.status(healthResponse.status).json({
          version: null,
          error: info?.error || healthResponse.statusText || 'Failed to read OpenCode version',
        });
      }
      const version = isString(info?.version) ? info.version.replace(/^v/, '') : null;
      return res.json({ version });
    } catch (error) {
      return res.status(500).json({
        version: null,
        error: error instanceof Error ? error.message : 'Failed to read OpenCode version',
      });
    }
  });

  app.put<JsonObject | null | undefined>('/api/config/settings', async (req, res) => {
    const surface = settingsSurfaceOf(req);
    if (req.body && Object.hasOwn(req.body, 'outboundProxyUrl')) {
      if (isEnterpriseMode()) {
        res.status(403).json({ error: ENTERPRISE_MODE_ERROR, code: 'enterprise_mode' });
        return;
      }
      if (!outboundProxyUrlSchema.safeParse(req.body.outboundProxyUrl).success) {
        res.status(400).json({ error: 'Enter an HTTP or HTTPS proxy URL without credentials or a path.' });
        return;
      }
      if (surface === 'mobile' || surface === 'vscode') {
        res.status(403).json({ error: 'The outbound proxy cannot be changed from this client.' });
        return;
      }
      if (!supportsOutboundProxySetting()) {
        res.status(501).json({ error: 'This server runtime cannot apply a saved outbound proxy. Configure the launch environment instead.' });
        return;
      }
    }
    try {
      const client = z.string().regex(/^[A-Za-z0-9-]{1,64}$/).safeParse(req.query.client).data ?? null;
      const updated = await persistSettings(req.body ?? {}, { surface, client });
      res.json(updated);
    } catch (error) {
      console.error('[API:PUT /api/config/settings] Failed to save settings:', error);
      console.error('[API:PUT /api/config/settings] Error stack:', errorFields(error, 'stack').stack);
      res.status(500).json({ error: 'Failed to save settings' });
    }
  });

  app.get('/api/provider/disabled', (_req, res) => {
    try {
      // `providers` stays the toggleable `disabled_providers` list the UI
      // mirrors today; `offProviders`/`offReasons` add the effective off
      // set (#218): providers OpenCode refuses through a `provider.use`
      // deny policy or an `enabled_providers` omission, with the binding
      // reason per provider so the UI can render them read-only-off.
      // Allowlist omissions and wildcard policy denies can only be
      // enumerated against known provider ids, so the models.dev catalog
      // ids form the universe; when the catalog is unavailable the read
      // keeps its config-only universe, as before. The catalog comes from
      // the in-process cache only: provider loading awaits this route, so
      // a cold or stalled models.dev fetch must not sit on its critical
      // path. A background refresh warms the cache for later reads.
      const cachedCatalog = peekModelsMetadata();
      if (!cachedCatalog) {
        void getModelsMetadata().catch(() => {});
      }
      const knownProviderIds = cachedCatalog ? Object.keys(cachedCatalog) : [];
      const offState = readProviderOffState(null, knownProviderIds);
      return res.json({
        catalogReady: Boolean(cachedCatalog),
        providers: readDisabledProviders(null),
        offProviders: offState.providers,
        offReasons: offState.reasons,
        enabledProviders: offState.enabledProviders,
        enterpriseMode: isEnterpriseMode(),
      });
    } catch (error) {
      console.error('Failed to read disabled providers:', error);
      return res.status(500).json({ error: 'Failed to read disabled providers' });
    }
  });

  app.put<unknown, { providerId: string }>('/api/provider/:providerId/disabled', async (req, res) => {
    if (isHubRequest(req) && isEnterpriseMode()) return res.status(403).json({ error: ENTERPRISE_MODE_ERROR, code: 'enterprise_mode' });
    const body = routeInputFields(req.body);
    if (!isBoolean(body?.disabled)) {
      return res.status(400).json({ error: 'disabled must be true or false' });
    }
    try {
      const providers = setProviderDisabled(req.params.providerId, body.disabled, null);
      return res.json({ providers, ...buildAppliedResponse('Provider updated.') });
    } catch (error) {
      if (optionalErrorFields(error)?.statusCode === 400) return res.status(400).json({ error: errorFields(error).message });
      console.error('Failed to update disabled providers:', error);
      return res.status(500).json({ error: 'Failed to update disabled providers' });
    }
  });

  app.get<unknown, { providerId: string }>(['/api/provider/:providerId/source', '/api/provider/:providerId/source/machine'], async (req, res) => {
    try {
      const { providerId } = req.params;
      if (!providerId) {
        return res.status(400).json({ error: 'Provider ID is required' });
      }

      const headerDirectory = req.get('x-opencode-directory');
      const queryDirectory = Array.isArray(req.query?.directory)
        ? req.query.directory[0]
        : req.query?.directory;
      const requestedDirectory = headerDirectory || queryDirectory || null;

      let directory = null;
      const resolved = await resolveProjectDirectory(req);
      if (resolved.directory) {
        directory = resolved.directory;
      } else if (requestedDirectory) {
        return res.status(400).json({ error: resolved.error });
      }

      const sources = getProviderSources(providerId, directory);
      const { getProviderAuth } = await getAuthLibrary();
      sources.sources.auth.exists = providerId === 'claude-code'
        ? getClaudeCliAuthStatus().connected
        : Boolean(await getProviderAuth(providerId));

      const pairedView = isHubRequest(req) || req.path.endsWith('/machine');
      return res.json({
        providerId,
        sources: pairedView ? { ...sources.sources, editableLabels: machineProviderLabels(providerId, directory) !== null } : sources.sources,
        config: pairedView ? null : sources.config,
        inheritedCanonical: sources.inheritedCanonical,
      });
    } catch (error) {
      console.error('Failed to get provider sources:', error);
      return res.status(500).json({ error: errorFields(error).message || 'Failed to get provider sources' });
    }
  });

  const refuseInEnterpriseMode: RequestHandler = (_req, res, next) => (
    isEnterpriseMode() ? res.status(403).json({ error: ENTERPRISE_MODE_ERROR, code: 'enterprise_mode' }) : next()
  );
  app.use((req, res, next) => (
    isProviderConnectRequest(req.method ?? '', req.path) ? refuseInEnterpriseMode(req, res, next) : next()
  ));

  // OpenCode's own per-model settings (hidden, defaultVariant, lockVariant):
  // the catalog OpenChamber reads drops them, so Settings reads and writes
  // the config files here. The write lands in the user file only.
  app.get('/api/config/opencode-model-settings', async (req, res) => {
    try {
      const resolved = await resolveProjectDirectory(req);
      return res.json({ ...readModelSettings(resolved.directory || null), writable: !isEnterpriseMode() });
    } catch (error) {
      console.error('Failed to read OpenCode model settings:', error);
      return res.status(500).json({ error: 'Failed to read OpenCode model settings' });
    }
  });

  // The server-wide body parser covers only listed path prefixes, so this route parses its own.
  app.put('/api/config/opencode-model-settings', express.json({ limit: '16kb' }), refuseInEnterpriseMode, async (req, res) => {
    const request = modelSettingsRequestSchema.safeParse(req.body);
    if (!request.success) return res.status(400).json({ error: modelSettingsRequestError(request.error) });
    const { providerID, modelID, settings } = request.data;
    try {
      const resolved = await resolveProjectDirectory(req);
      const state = writeModelSettings(providerID, modelID, settings, resolved.directory || null);
      return res.json({ ...state, writable: true, ...buildAppliedResponse('Model settings updated.') });
    } catch (error) {
      if (error instanceof Error && 'statusCode' in error && error.statusCode === 409) return res.status(409).json({ error: error.message });
      console.error('Failed to write OpenCode model settings:', error);
      return res.status(500).json({ error: 'Failed to write OpenCode model settings' });
    }
  });

  // Every stored key, secrets included (OpenCode 2.0.20): this server reads it
  // for itself through `auth.js`, and no client gets it through the proxy.
  app.use((req, res, next) => (
    isCredentialListRequest(req.method ?? '', req.path)
      ? res.status(403).json({ error: CREDENTIAL_LIST_ERROR, code: 'credential_list_refused' })
      : next()
  ));

  app.use(async (req, res, next) => {
    const refusal = await vcsInitRefusal(req.method ?? '', req.originalUrl, req.headers);
    return refusal ? res.status(400).json(vcsInitRefusalBody(refusal)) : next();
  });

  app.put('/api/provider', refuseInEnterpriseMode, async (req, res) => {
    try {
      const body = routeInputFields(req.body);
      const providerID = isString(body?.providerID)
        ? body.providerID.trim()
        : (isString(body?.providerId) ? body.providerId.trim() : '');
      const config = body?.config;
      const scope = isString(body?.scope) ? body.scope : 'user';

      if (!providerID) {
        return res.status(400).json({ error: 'Provider ID is required' });
      }
      if (!isConfigObject(config)) {
        return res.status(400).json({ error: 'Provider config is required' });
      }
      if (scope !== 'user' && scope !== 'project' && scope !== 'custom') {
        return res.status(400).json({ error: 'Invalid scope' });
      }

      const headerDirectory = req.get('x-opencode-directory');
      const queryDirectory = Array.isArray(req.query?.directory)
        ? req.query.directory[0]
        : req.query?.directory;
      const requestedDirectory = headerDirectory || queryDirectory || null;

      let directory = null;
      if (scope === 'project' || requestedDirectory) {
        const resolved = await resolveProjectDirectory(req);
        if (!resolved.directory) {
          return res.status(400).json({ error: resolved.error || 'Working directory is required' });
        }
        directory = resolved.directory;
      } else {
        const resolved = await resolveProjectDirectory(req);
        if (resolved.directory) {
          directory = resolved.directory;
        }
      }

      const { getProviderAuth } = await getAuthLibrary();
      const hasStoredAuth = body?.hasCredential === true || Boolean(await getProviderAuth(providerID));
      const upsertResult = upsertProviderConfig(providerID, config, directory, scope, { hasStoredAuth });

      return res.json({
        ...buildAppliedResponse(
          `Provider ${providerID} saved.`,
        ),
        providerId: upsertResult.providerId,
        path: upsertResult.path,
        config: upsertResult.config,
      });
    } catch (error) {
      const failure = optionalErrorFields(error);
      const status = isNumber(failure?.statusCode) ? failure.statusCode : 500;
      console.error('Failed to upsert provider config:', error);
      return res.status(status).json({ error: errorFields(error).message || 'Failed to save provider config' });
    }
  });

  const machineClientFor = createSkillClientFactory(getOpenCodeAuthHeaders, buildOpenCodeUrl);
  const readRegisteredProjects = async () => registeredProviderProjects.parse(await readSettingsFromDiskMigrated());
  registerMachineProviderSetup(app, refuseInEnterpriseMode, resolveProjectDirectory, machineClientFor, readRegisteredProjects);

  app.post<unknown, { credentialId: string }>('/api/provider/accounts/:credentialId/renew', refuseInEnterpriseMode, async (req, res) => {
    const credentialId = isString(req.params?.credentialId) ? req.params.credentialId.trim() : '';
    if (!credentialId) {
      return res.status(400).json({ error: 'Credential ID is required' });
    }
    try {
      const result = await renewProviderAccount(credentialId);
      return res.json(result);
    } catch (error) {
      console.error('Failed to renew provider account:', error);
      return res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to renew provider account' });
    }
  });
  app.post('/api/provider/discover-models', refuseInEnterpriseMode, async (req, res) => {
    try {
      const body = routeInputFields(req.body);
      const providerID = isString(body?.providerID) ? body.providerID.trim() : '';
      let storedApiKey: DiscoverProviderModelsOptions['storedApiKey'] = null;
      let storedBaseURL: DiscoverProviderModelsOptions['storedBaseURL'];
      let storedKeyIsLiteral = false;
      if (providerID) {
        const resolved = await resolveProjectDirectory(req);
        if (req.query.directory && !resolved.directory) return res.status(404).json({ error: 'The selected checkout is unavailable.' });
        try {
          const { getProviderAuth } = await getAuthLibrary();
          const storedAuth = await getProviderAuth(providerID);
          const owner = providerDiscoveryOwner(providerID, resolved.directory || null);
          if (owner.authorized) {
            storedBaseURL = owner.url;
            storedKeyIsLiteral = storedAuth?.type === 'api';
            storedApiKey = storedAuth?.type === 'api' ? storedAuth.key : owner.inlineKey ?? owner.env.map((name) => process.env[name]).find(Boolean);
            if (!owner.inlineKey) storedKeyIsLiteral = true;
          }
        } catch {
          storedApiKey = null;
        }
      }
      return res.json(await discoverProviderModels(req.body, { storedApiKey, storedBaseURL, storedKeyIsLiteral }));
    } catch (error) {
      const failure = optionalErrorFields(error);
      const status = isNumber(failure?.statusCode) ? failure.statusCode : 500;
      return res.status(status).json({
        error: error instanceof Error ? error.message : 'Failed to discover provider models',
        code: isString(failure?.code) ? failure.code : 'discovery_failed',
      });
    }
  });

  registerBehaviorConfigRoutes(app, resolveProjectDirectory, machineClientFor);

  // Inter-session messaging (`messaging` in OpenCode config), written like
  // the web search choice. Writes are refused in enterprise mode: a
  // remote embedding endpoint or search model would receive message text.
  app.get('/api/config/messaging', async (req, res) => {
    try {
      const resolved = await resolveProjectDirectory(req);
      return res.json(getMessagingConfig(resolved.directory || null));
    } catch (error) {
      console.error('Failed to read the messaging config:', error);
      return res.status(500).json({ error: (error instanceof Error && error.message) || 'Failed to read the messaging config' });
    }
  });

  app.put('/api/config/messaging', refuseInEnterpriseMode, (req, res) => {
    const parsed = parseMessagingConfig(isRecord(req.body) ? req.body.messaging : undefined);
    if (parsed.error) {
      return res.status(400).json({ error: parsed.error });
    }
    try {
      return res.json(setMessagingConfig(parsed.value));
    } catch (error) {
      console.error('Failed to save the messaging config:', error);
      return res.status(500).json({ error: (error instanceof Error && error.message) || 'Failed to save the messaging config' });
    }
  });

  const removeProviderFromAllLayers = (providerId: string, directory: string | null) => {
    let removed = false;
    while (removeProviderConfig(providerId, directory, 'user')) removed = true;
    if (directory && removeProviderConfig(providerId, directory, 'project')) removed = true;
    if (removeProviderConfig(providerId, directory, 'custom')) removed = true;
    return removed;
  };

  app.get('/api/provider/:providerId/removal-check', refuseInEnterpriseMode, async (req, res) => {
    const target = await resolveProjectDirectory(req);
    if (!target.directory && req.query.machineOnly !== '1') return res.sendStatus(404);
    try {
      return res.json({ removable: checkProviderRemoval(req.params.providerId ?? '', target.directory) });
    } catch {
      return res.status(409).json({ error: 'The provider configuration could not be read or is read-only.' });
    }
  });

  app.delete('/api/provider/:providerId/auth', refuseInEnterpriseMode, async (req, res) => {
    try {
      const { providerId } = req.params;
      if (!providerId) {
        return res.status(400).json({ error: 'Provider ID is required' });
      }

      const scope = isString(req.query?.scope) ? req.query.scope : 'auth';
      const headerDirectory = req.get('x-opencode-directory');
      const queryDirectory = Array.isArray(req.query?.directory)
        ? req.query.directory[0]
        : req.query?.directory;
      const requestedDirectory = headerDirectory || queryDirectory || null;
      let directory = null;

      if (scope === 'project' || requestedDirectory) {
        const resolved = await resolveProjectDirectory(req);
        if (!resolved.directory) {
          return res.status(400).json({ error: resolved.error });
        }
        directory = resolved.directory;
      } else {
        const resolved = await resolveProjectDirectory(req);
        if (resolved.directory) {
          directory = resolved.directory;
        }
      }

      let removed = false;
      if (scope === 'auth') {
        return res.status(409).json({
          error: 'OpenCode 2 stores provider credentials itself. Disconnect the provider in Settings, which asks OpenCode to remove it.',
          code: 'PROVIDER_CREDENTIAL_OWNED_BY_OPENCODE',
        });
      } else if (scope === 'user' || scope === 'project' || scope === 'custom') {
        removed = removeProviderConfig(providerId, directory, scope);
      } else if (scope === 'machine') {
        const target = directory;
        const failure = await removeMachineProvider(providerId, target, () => target
          ? removeProviderConfig(providerId, target, 'project') : removeProviderFromAllLayers(providerId, null),
          async () => machineProviderConfigPaths(machineClientFor(target), await readRegisteredProjects(), target));
        if (failure) return res.status(failure.status).json({ error: failure.error });
        removed = true;
      } else if (scope === 'all') {
        removed = removeProviderFromAllLayers(providerId, directory);
      } else {
        return res.status(400).json({ error: 'Invalid scope' });
      }

      if (removed) {
        return res.json(Object.assign({ success: true, removed }, buildAppliedResponse('Provider disconnected successfully.')));
      }

      return res.json({
        success: true,
        removed,
        requiresReload: false,
        message: 'Provider was not connected',
      });
    } catch (error) {
      console.error('Failed to disconnect provider:', error);
      return res.status(500).json({ error: errorFields(error).message || 'Failed to disconnect provider' });
    }
  });

  const AGENTS_MD_PATH = path.join(OPENCODE_CONFIG_DIR, 'AGENTS.md');
  const MAX_BEHAVIOR_PROMPT_SIZE = 1024 * 1024;

  app.get('/api/behavior/agents-md', async (_req, res) => {
    try {
      // Open once and judge from the handle (design #1254): the file is
      // user-managed, so a stat-by-path-then-read-by-path gate lets a file
      // grown after the stat buffer whole past the cap. Growth is refused
      // from the bounded read with the same 413; a missing file still
      // answers exists: false, and a non-regular file throws the way a
      // read would have.
      const result = await readBoundedFile(AGENTS_MD_PATH, MAX_BEHAVIOR_PROMPT_SIZE);
      if (!result.ok) {
        if (result.reason === 'missing') {
          return res.json({ content: '', exists: false, path: AGENTS_MD_PATH });
        }
        if (result.reason === 'too-large') {
          return res.status(413).json({ error: `AGENTS.md exceeds maximum size of ${MAX_BEHAVIOR_PROMPT_SIZE} bytes` });
        }
        throw new Error(`AGENTS.md is not a regular file: ${AGENTS_MD_PATH}`);
      }
      return res.json({ content: result.buffer.toString('utf8'), exists: true, path: AGENTS_MD_PATH });
    } catch (error) {
      console.error('Failed to read AGENTS.md:', error);
      return res.status(500).json({ error: 'Failed to read AGENTS.md' });
    }
  });

  app.put('/api/behavior/agents-md', async (req, res) => {
    try {
      const body = routeInputFields(req.body);
      const content = isString(body?.content) ? body.content : '';

      if (content.length > MAX_BEHAVIOR_PROMPT_SIZE) {
        return res.status(413).json({ error: `Content exceeds maximum size of ${MAX_BEHAVIOR_PROMPT_SIZE} bytes` });
      }

      if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'expectedContent')) {
        const expected = body?.expectedContent;
        let current = null;
        try {
          const result = await readBoundedFile(AGENTS_MD_PATH, MAX_BEHAVIOR_PROMPT_SIZE);
          if (!result.ok) {
            if (result.reason === 'too-large') {
              return res.status(413).json({ error: `AGENTS.md exceeds maximum size of ${MAX_BEHAVIOR_PROMPT_SIZE} bytes` });
            }
            // A missing file compares as null, the same no-file value the
            // editor sends; a non-regular file throws the way a read would.
            if (result.reason !== 'missing') {
              throw new Error(`AGENTS.md is not a regular file: ${AGENTS_MD_PATH}`);
            }
          } else {
            current = result.buffer.toString('utf8');
          }
        } catch (error) {
          if (optionalErrorFields(error)?.code !== 'ENOENT') throw error;
        }
        if (current !== expected) {
          return res.status(409).json({
            error: 'AGENTS.md changed on disk since it was loaded',
            code: 'AGENTS_MD_CONFLICT',
          });
        }
      }

      const parentDir = path.dirname(AGENTS_MD_PATH);
      try {
        await fs.promises.access(parentDir);
      } catch {
        await fs.promises.mkdir(parentDir, { recursive: true });
      }

      // Atomic write: write to a temp sibling then rename, so a partial
      // failure or interruption preserves the previous file and concurrent
      // readers never observe an empty/partial file. rename replaces the
      // destination itself (including a symlink), it does not follow it.
      const tmp = `${AGENTS_MD_PATH}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await fs.promises.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await renameWithRetry((from, to) => fs.promises.rename(from, to), tmp, AGENTS_MD_PATH);
      } catch (error) {
        await fs.promises.unlink(tmp).catch(() => {});
        throw error;
      }

      return res.json(buildAppliedResponse(
        'AGENTS.md saved.',
      ));
    } catch (error) {
      console.error('Failed to write AGENTS.md:', error);
      return res.status(500).json({ error: errorFields(error).message || 'Failed to write AGENTS.md' });
    }
  });
};
