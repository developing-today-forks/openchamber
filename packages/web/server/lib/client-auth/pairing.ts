import {
  preserveMalformedJsonFile,
  readDurableJsonFile,
  writeDurableJsonFile,
} from '../shared/durable-json-store.js';
import type { PairingClientKind, PairingDependencies, PairingInput, PairingSession, PairingStore, RedemptionInput, StoredPairingSession, StoreInput } from './contracts.js';
import { constantTimeEqual, hasChmod, isInputArray, isStoreInput, isStoredInput, isString, normalizeOptionalString, normalizeTimestamp } from './inputs.js';
import { isClientRouteScopeList } from './scopes.js';
import { createKeyedSerializer } from '../shared/keyed-serializer.js';
import { CLIENT_POLICY_REFUSAL, refusesClientKindByPolicy } from './client-policy.js';
import type { RequestHandler } from '../shared/http-contracts.js';
import { resolveClientDedupeKey } from './hub-clients.js';

const STORE_VERSION = 1;
const PAIRING_ID_PREFIX = 'pair_';
const SECRET_BYTES = 32;
const FINGERPRINT_BYTES = 4;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_LABEL_LENGTH = 80;
const GENERIC_REDEEM_ERROR = 'Invalid or expired pairing session';

const PAIRING_LABEL_PLACEHOLDER = 'Pair new device';

// A plain slice at the cap can land between the halves of a surrogate pair,
// leaving a lone high surrogate that encodes as U+FFFD on disk and in the
// device list; move a cut that lands inside a pair back to the pair boundary.
const clipPairSafe = (text: string, limit: number) => {
  if (text.length <= limit) return text;
  const clipped = text.slice(0, limit);
  const last = clipped.charCodeAt(clipped.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? clipped.slice(0, -1) : clipped;
};

const normalizeStoredLabel = (value: string | null | undefined) => {
  const normalized = normalizeOptionalString(value);
  if (!normalized) return null;
  return clipPairSafe(normalized, MAX_LABEL_LENGTH);
};

export const normalizePairingClientKind = (value: string | null | undefined): PairingClientKind | null => {
  const normalized = normalizeOptionalString(value);
  return normalized === 'mobile' || normalized === 'desktop' || normalized === 'programmatic' || normalized === 'hub' ? normalized : null;
};

const normalizeAllowedClientKinds = (value: readonly string[] | null): PairingClientKind[] => {
  // The default stays mobile/desktop: a 'programmatic' client (a headless
  // automation enrollment, #2290) is admitted only when a pairing session
  // names the kind explicitly, so existing pairing links do not silently
  // gain a new redeemable kind.
  if (!value) return ['mobile', 'desktop'];
  const kinds = value.map(normalizePairingClientKind).filter((kind) => kind !== null);
  return kinds.length > 0 ? Array.from(new Set(kinds)) : ['mobile', 'desktop'];
};

const permittedClientKinds = (allowedClientKinds: PairingInput['allowedClientKinds'], refusesClientKind: (kind: string) => boolean) =>
  normalizeAllowedClientKinds(isInputArray(allowedClientKinds) ? allowedClientKinds.filter(isString) : null).filter((kind) => !refusesClientKind(kind));

export const refusePairingByPolicy: RequestHandler<Pick<PairingInput, 'allowedClientKinds'> | undefined> = (req, res, next) => {
  if (permittedClientKinds(req.body?.allowedClientKinds, refusesClientKindByPolicy).length > 0) return next();
  res.status(403).json({ ...CLIENT_POLICY_REFUSAL });
};

const publicSession = (session: StoredPairingSession): PairingSession => ({
  id: session.id,
  createdAt: session.createdAt,
  expiresAt: session.expiresAt,
  usedAt: session.usedAt,
  cancelledAt: session.cancelledAt,
  clientId: session.clientId,
  label: session.label || PAIRING_LABEL_PLACEHOLDER,
  fingerprint: session.fingerprint,
  allowedClientKinds: session.allowedClientKinds,
  createdByClientId: session.createdByClientId,
  usesRelay: session.usesRelay === true,
  localOnly: session.localOnly === true,
  scopes: session.scopes,
});

const isPendingSession = (session: StoredPairingSession) => !session.usedAt
  && !session.cancelledAt
  && Number.isFinite(Date.parse(session.expiresAt ?? ''))
  && Date.parse(session.expiresAt ?? '') > Date.now();

const redeemError = () => {
  const error = Object.assign(new Error(GENERIC_REDEEM_ERROR), { statusCode: 400 });
  return error;
};

export const createClientPairingRuntime = ({
  fsPromises,
  path,
  crypto,
  storePath,
  remoteClientAuthRuntime,
  ttlMs = DEFAULT_TTL_MS,
  refusesClientKind = () => false,
}: PairingDependencies = {}) => {
  if (!fsPromises || !path || !crypto || !storePath || !remoteClientAuthRuntime) {
    throw new Error('createClientPairingRuntime requires fsPromises, path, crypto, storePath, and remoteClientAuthRuntime');
  }

  const nowIso = () => new Date().toISOString();
  const hashSecret = (secret: string) => crypto.createHash('sha256').update(secret).digest('hex');
  const generateId = () => `${PAIRING_ID_PREFIX}${crypto.randomBytes(12).toString('hex')}`;
  const generateSecret = () => crypto.randomBytes(SECRET_BYTES).toString('base64url');
  const generateFingerprint = () => crypto.randomBytes(FINGERPRINT_BYTES).toString('hex').toUpperCase().replace(/^(.{4})(.{4})$/, '$1-$2');
  const serialize = createKeyedSerializer();
  const withStoreMutation = <T>(fn: () => Promise<T>) => serialize(storePath, fn);

  const normalizeStore = <Raw>(raw: Raw): PairingStore => normalizeStoreInput(isStoreInput(raw) ? raw : null);
  const normalizeStoreInput = (payload: StoreInput | null): PairingStore => ({
    version: STORE_VERSION,
    sessions: isInputArray(payload?.sessions)
      ? payload.sessions
        .filter(isStoredInput)
        .map((session): StoredPairingSession => {
          const scopes = session.scopes == null
            ? null
            : isClientRouteScopeList(session.scopes) ? Array.from(new Set(session.scopes)) : [];
          return {
            id: isString(session.id) ? session.id : generateId(),
            secretHash: isString(session.secretHash) ? session.secretHash : '',
            createdAt: isString(session.createdAt) ? session.createdAt : nowIso(),
            // A missing or unparseable expiresAt stays null: such a session is
            // expired everywhere it is judged (pending, relay demand, redeem,
            // sweep). Substituting a fresh TTL here would keep its pairing
            // secret redeemable indefinitely and persist the fabricated stamp.
            expiresAt: normalizeTimestamp(isString(session.expiresAt) ? session.expiresAt : null),
            usedAt: normalizeTimestamp(isString(session.usedAt) ? session.usedAt : null),
            cancelledAt: normalizeTimestamp(isString(session.cancelledAt) ? session.cancelledAt : null),
            clientId: normalizeOptionalString(isString(session.clientId) ? session.clientId : null),
            label: normalizeStoredLabel(isString(session.label) ? session.label : null),
            clientName: normalizeStoredLabel(isString(session.clientName) ? session.clientName : null),
            fingerprint: normalizeOptionalString(isString(session.fingerprint) ? session.fingerprint : null) || generateFingerprint(),
            allowedClientKinds: normalizeAllowedClientKinds(isInputArray(session.allowedClientKinds) ? session.allowedClientKinds.filter(isString) : null),
            createdByClientId: normalizeOptionalString(isString(session.createdByClientId) ? session.createdByClientId : null),
            usesRelay: session.usesRelay === true,
            localOnly: session.localOnly === true,
            scopes,
          };
        })
        .filter((session) => session.secretHash.length > 0)
      : [],
  });

  // This store rides the shared durable-store primitive (design #976):
  // the strict reader judges the file, the preserve helper moves a
  // malformed file aside under the collision-proof preserve name, and
  // the writer is mode-explicit. A torn or otherwise unparseable file is
  // pairing state, not an empty store: its bytes are preserved before
  // any later write can overwrite them, and the loss stays recoverable.
  // The value judgement stays the one this store always made - any
  // parsed JSON reaches normalizeStore, which tolerates every shape -
  // so only unparseable bytes are malformed here. The preserve helper
  // re-reads and re-judges the on-disk bytes before renaming anything,
  // so a valid replacement that landed in the meantime is never moved
  // aside (Codex, PR #890); a 'replaced' outcome re-reads that valid
  // file instead (bounded - repeated replacement is a race no read
  // should chase). A mutation must never overwrite bytes whose
  // preservation failed: they are the only copy of the pairing
  // sessions, so the read fails closed instead.
  const readStore = async (replacements = 0): Promise<PairingStore> => {
    const result = await readDurableJsonFile(storePath, { fs: fsPromises });
    if (result.state === 'valid') return normalizeStore(result.value);
    // The primitive collapses an absent file and an EXISTING empty or
    // whitespace-only file into the same 'missing' answer. Only the
    // absent file is the first-run case: empty bytes are unparseable,
    // and the pre-migration reader revalidated them before treating the
    // store as empty - another process sharing this file can replace
    // the empty bytes with valid state while this read is in flight,
    // and returning an empty store here would let a mutation overwrite
    // that replacement and drop its sessions (Codex, PR #1019). So a
    // 'missing' verdict goes through the preserve helper too: it
    // re-reads and re-judges the on-disk bytes, answers 'replaced' for
    // a valid replacement (re-read below), 'missing' for a truly
    // absent file (the first-run return) or for still-empty bytes
    // (which hold no sessions, so there is nothing to preserve), and
    // 'preserved' if the re-read bytes are malformed.
    const preservation = await preserveMalformedJsonFile(storePath, { fs: fsPromises });
    if (preservation.preserved) {
      console.warn(`Failed to read pairing store: preserved the unreadable file at ${preservation.preservedPath}`);
      return normalizeStore(null);
    }
    if (preservation.outcome === 'missing') return normalizeStore(null);
    if (preservation.outcome === 'replaced' && replacements < 3) {
      return readStore(replacements + 1);
    }
    throw new Error('Failed to preserve the unreadable pairing store; refusing to overwrite it');
  };

  const writeStore = async (store: PairingStore) => {
    // The directory mode stays stated here: the primitive's writer
    // creates the directory without a mode, and this store has always
    // made its directory 0o700. The file itself is written by the
    // primitive with its mode stated (0o600 - the store holds session
    // secret hashes), and the chmod keeps the mode true even when the
    // rename landed over an existing file with wider permissions.
    await fsPromises.mkdir(path.dirname(storePath), { recursive: true, mode: 0o700 });
    await writeDurableJsonFile(storePath, JSON.stringify(normalizeStore(store), null, 2), { fs: fsPromises, mode: 0o600 });
    if (hasChmod(fsPromises)) {
      await fsPromises.chmod(storePath, 0o600).catch(() => {});
    }
  };

  const sweepExpiredSessionsFromStore = (store: PairingStore) => {
    const now = Date.now();
    const cutoff = now - ttlMs;
    store.sessions = store.sessions.filter((session) => {
      const usedAt = Date.parse(session.usedAt || '');
      const cancelledAt = Date.parse(session.cancelledAt || '');
      const inactiveAt = Number.isFinite(usedAt) ? usedAt : cancelledAt;
      if (Number.isFinite(inactiveAt)) return inactiveAt >= cutoff;
      const expiresAt = Date.parse(session.expiresAt || '');
      return Number.isFinite(expiresAt) && expiresAt > now;
    });
  };

  const createPairingSession = async ({ label, clientName, allowedClientKinds, createdByClientId, usesRelay, localOnly, scopes }: PairingInput = {}) => {
    const kinds = permittedClientKinds(allowedClientKinds, refusesClientKind);
    if (kinds.length === 0) throw Object.assign(new Error(CLIENT_POLICY_REFUSAL.error), { statusCode: 403, code: CLIENT_POLICY_REFUSAL.code });
    const normalizedScopes = scopes == null ? null : Array.from(new Set(scopes));
    return withStoreMutation(async () => {
      const store = await readStore();
      sweepExpiredSessionsFromStore(store);
      const secret = generateSecret();
      const session: StoredPairingSession = {
        id: generateId(),
        secretHash: hashSecret(secret),
        createdAt: nowIso(),
        expiresAt: new Date(Date.now() + ttlMs).toISOString(),
        usedAt: null,
        cancelledAt: null,
        clientId: null,
        label: normalizeStoredLabel(isString(label) ? label : null),
        clientName: normalizeStoredLabel(isString(clientName) ? clientName : null),
        fingerprint: generateFingerprint(),
        allowedClientKinds: kinds,
        createdByClientId: normalizeOptionalString(isString(createdByClientId) ? createdByClientId : null),
        usesRelay: usesRelay === true,
        localOnly: localOnly === true,
        scopes: normalizedScopes,
      };
      store.sessions.push(session);
      await writeStore(store);
      return { pairing: { ...publicSession(session), secret } };
    });
  };

  const listPendingSessions = async () => withStoreMutation(async () => {
    const store = await readStore();
    return store.sessions.filter(isPendingSession).map(publicSession);
  });

  const hasActiveRelaySession = async () => withStoreMutation(async () => {
    const store = await readStore();
    return store.sessions.some((session) => session.usesRelay === true && isPendingSession(session));
  });

  const getPairingSession = async (id: string | null | undefined) => {
    const normalizedId = normalizeOptionalString(isString(id) ? id : null);
    if (!normalizedId) return null;
    return withStoreMutation(async () => {
      const store = await readStore();
      const session = store.sessions.find((entry) => entry.id === normalizedId);
      return session ? publicSession(session) : null;
    });
  };

  const cancelPairingSession = async (id: string | null | undefined) => {
    const normalizedId = normalizeOptionalString(isString(id) ? id : null);
    if (!normalizedId) return { cancelled: false };
    return withStoreMutation(async () => {
      const store = await readStore();
      const session = store.sessions.find((entry) => entry.id === normalizedId);
      if (!session) return { cancelled: false };
      if (!session.cancelledAt) session.cancelledAt = nowIso();
      await writeStore(store);
      return { cancelled: true, pairing: publicSession(session) };
    });
  };

  const redeemPairingSession = async ({
    pairingId,
    secret,
    clientLabel,
    clientKind,
    deviceName,
    devicePlatform,
    deviceModel,
    appVersion,
    dedupeKey,
    hubServerId,
  }: RedemptionInput = {}) => {
    const normalizedId = normalizeOptionalString(isString(pairingId) ? pairingId : null);
    const normalizedSecret = normalizeOptionalString(isString(secret) ? secret : null);
    const normalizedKind = clientKind === undefined || clientKind === null ? 'mobile' : normalizePairingClientKind(isString(clientKind) ? clientKind : null);
    if (!normalizedId || !normalizedSecret || normalizedKind === null || refusesClientKind(normalizedKind)) throw redeemError();
    const dedupe = resolveClientDedupeKey({
      clientKind: normalizedKind,
      dedupeKey: normalizeOptionalString(isString(dedupeKey) ? dedupeKey : null),
      hubServerId: normalizeOptionalString(isString(hubServerId) ? hubServerId : null),
    });
    if (!dedupe.ok) throw redeemError();

    return withStoreMutation(async () => {
      const store = await readStore();
      const session = store.sessions.find((entry) => entry.id === normalizedId);
      if (!session) throw redeemError();
      if (session.cancelledAt || session.usedAt) throw redeemError();
      const expiresAtMs = Date.parse(session.expiresAt ?? '');
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) throw redeemError();
      if (!session.allowedClientKinds.includes(normalizedKind)) throw redeemError();
      if (!constantTimeEqual(session.secretHash, hashSecret(normalizedSecret), crypto)) throw redeemError();

      const result = await remoteClientAuthRuntime.createClient({
        label: normalizedKind === 'hub'
          ? session.clientName || normalizeOptionalString(isString(clientLabel) ? clientLabel : null)
          : normalizeOptionalString(session.label),
        fallbackLabel: normalizeOptionalString(isString(clientLabel) ? clientLabel : null)
          || normalizeOptionalString(isString(deviceName) ? deviceName : null)
          || 'Remote client',
        clientKind: normalizedKind,
        dedupeKey: dedupe.dedupeKey || `pairing:${session.id}`,
        authMethod: 'pairing',
        pairingId: session.id,
        deviceName,
        devicePlatform,
        deviceModel,
        appVersion,
        usesRelay: session.usesRelay === true,
        localOnly: session.localOnly === true,
        scopes: session.scopes,
      });
      session.usedAt = nowIso();
      session.clientId = result.client?.id || null;
      await writeStore(store);
      return { pairing: publicSession(session), client: result.client, token: result.token, replacedClientIds: result.replacedClientIds ?? [] };
    });
  };

  const sweepExpiredSessions = async () => withStoreMutation(async () => {
    const store = await readStore();
    const before = store.sessions.length;
    sweepExpiredSessionsFromStore(store);
    const purged = before - store.sessions.length;
    if (purged > 0) await writeStore(store);
    return { purged };
  });

  return {
    createPairingSession,
    getPairingSession,
    listPendingSessions,
    hasActiveRelaySession,
    cancelPairingSession,
    redeemPairingSession,
    sweepExpiredSessions,
  };
};
