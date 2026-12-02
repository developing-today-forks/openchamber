import type { JsonValue } from '@openchamber/sdk';

const MAX_PAIRING_PAYLOAD_LENGTH = 16_384;

type PairingDirectCandidate = {
  type: 'lan' | 'tunnel';
  url: string;
  priority?: number;
};

type PairingRelayCandidate = {
  type: 'relay';
  relayUrl: string;
  serverId: string;
  hostEncPubJwk: JsonWebKey;
  grant?: string;
  priority?: number;
};

export type PairingEndpointCandidate = PairingDirectCandidate | PairingRelayCandidate;

export type PairingConnectionPayload = {
  v: 2;
  pairingId: string;
  secret: string;
  label?: string;
  fingerprint?: string;
  expiresAt?: string;
  candidates: PairingEndpointCandidate[];
};

type EcPublicJwkView = {
  kty?: JsonValue;
  crv?: JsonValue;
  x?: JsonValue;
  y?: JsonValue;
};

type PairingCandidateView = {
  type?: JsonValue;
  url?: JsonValue;
  relayUrl?: JsonValue;
  serverId?: JsonValue;
  hostEncPubJwk?: JsonValue;
  grant?: JsonValue;
  priority?: JsonValue;
};

type PairingPayloadView = {
  v?: JsonValue;
  pairingId?: JsonValue;
  secret?: JsonValue;
  label?: JsonValue;
  fingerprint?: JsonValue;
  expiresAt?: JsonValue;
  candidates?: JsonValue;
};

const globalWithBuffer = globalThis as typeof globalThis & {
  Buffer?: {
    from: (value: string, encoding?: string) => { toString: (encoding: string) => string };
  };
};

const base64UrlEncode = (value: string): string => {
  if (globalWithBuffer.Buffer) {
    return globalWithBuffer.Buffer.from(value, 'utf8').toString('base64url');
  }
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.slice(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
};

const base64UrlDecode = (value: string): string | null => {
  try {
    if (globalWithBuffer.Buffer) {
      return globalWithBuffer.Buffer.from(value, 'base64url').toString('utf8');
    }
    const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
};

const normalizeHttpUrl = (value: JsonValue | undefined): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/g, '');
  } catch {
    return null;
  }
};

const normalizeWsUrl = (value: JsonValue | undefined): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
};

const isNonEmptyString = (value: JsonValue | undefined): value is string => typeof value === 'string' && value.length > 0;

const normalizeEcPublicJwk = (value: JsonValue | undefined): JsonWebKey | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  // SAFETY: the view names only the JWK fields validated on the next lines before the key is rebuilt.
  const jwk = value as EcPublicJwkView;
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') return null;
  if (!isNonEmptyString(jwk.x) || !isNonEmptyString(jwk.y)) return null;
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
};

const normalizePriority = (value: JsonValue | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export const normalizePairingCandidate = (value: JsonValue | undefined): PairingEndpointCandidate | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  // SAFETY: the view names only the candidate fields this normalizer reads, and each is validated before use.
  const record = value as PairingCandidateView;
  const priority = normalizePriority(record.priority);

  if (record.type === 'lan' || record.type === 'tunnel') {
    const url = normalizeHttpUrl(record.url);
    if (!url) return null;
    return priority === undefined ? { type: record.type, url } : { type: record.type, url, priority };
  }

  if (record.type === 'relay') {
    const relayUrl = normalizeWsUrl(record.relayUrl);
    if (!relayUrl) return null;
    const serverId = typeof record.serverId === 'string' ? record.serverId.trim() : '';
    if (!serverId) return null;
    const hostEncPubJwk = normalizeEcPublicJwk(record.hostEncPubJwk);
    if (!hostEncPubJwk) return null;
    const grant = typeof record.grant === 'string' && record.grant.trim() ? record.grant.trim() : undefined;
    const candidate: PairingRelayCandidate = {
      type: 'relay',
      relayUrl,
      serverId,
      hostEncPubJwk,
    };
    if (grant) candidate.grant = grant;
    if (priority !== undefined) candidate.priority = priority;
    return candidate;
  }

  return null;
};

const normalizePairingPayload = (value: JsonValue | PairingConnectionPayload | undefined): PairingConnectionPayload | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  // SAFETY: the view names only the payload fields this normalizer reads, and each is validated before use.
  const record = value as PairingPayloadView;
  if (record.v !== 2) return null;
  const pairingId = typeof record.pairingId === 'string' ? record.pairingId.trim() : '';
  const secret = typeof record.secret === 'string' ? record.secret.trim() : '';
  if (!pairingId || !secret) return null;
  const candidates = Array.isArray(record.candidates)
    ? record.candidates.map(normalizePairingCandidate).filter((candidate): candidate is PairingEndpointCandidate => Boolean(candidate))
    : [];
  if (candidates.length === 0) return null;
  const expiresAt = typeof record.expiresAt === 'string' && record.expiresAt.trim() ? record.expiresAt.trim() : undefined;
  if (expiresAt) {
    const expiresTime = Date.parse(expiresAt);
    if (!Number.isFinite(expiresTime) || expiresTime <= Date.now()) return null;
  }
  const label = typeof record.label === 'string' && record.label.trim() ? record.label.trim() : undefined;
  const fingerprint = typeof record.fingerprint === 'string' && record.fingerprint.trim() ? record.fingerprint.trim() : undefined;
  const payload: Omit<PairingConnectionPayload, 'candidates'> = {
    v: 2,
    pairingId,
    secret,
  };
  if (label) payload.label = label;
  if (fingerprint) payload.fingerprint = fingerprint;
  if (expiresAt) payload.expiresAt = expiresAt;
  return { ...payload, candidates };
};

export const buildPairingConnectionPayload = (input: Omit<PairingConnectionPayload, 'v'>): PairingConnectionPayload => {
  const payload: Omit<PairingConnectionPayload, 'candidates'> = {
    v: 2,
    pairingId: input.pairingId.trim(),
    secret: input.secret.trim(),
  };
  const label = input.label?.trim();
  if (label) payload.label = label;
  const fingerprint = input.fingerprint?.trim();
  if (fingerprint) payload.fingerprint = fingerprint;
  const expiresAt = input.expiresAt?.trim();
  if (expiresAt) payload.expiresAt = expiresAt;
  return { ...payload, candidates: input.candidates };
};

export const encodePairingConnectionPayload = (payload: PairingConnectionPayload): string => {
  const normalized = normalizePairingPayload(payload);
  if (!normalized) throw new Error('Invalid pairing connection payload');
  const params = new URLSearchParams();
  params.set('v', '2');
  params.set('p', base64UrlEncode(JSON.stringify(normalized)));
  return `openchamber://connect?${params.toString()}`;
};

const stripTransferNoise = (value: string): string => value.replace(/[\s\p{Cc}\p{Cf}]+/gu, '');

const trimTransferNoise = (value: string): string => value.replace(/^[\s\p{Cc}\p{Cf}]+|[\s\p{Cc}\p{Cf}]+$/gu, '');

export const parsePairingConnectionPayload = (value: string): PairingConnectionPayload | null => {
  const trimmed = trimTransferNoise(value);
  if (!trimmed || trimmed.length > MAX_PAIRING_PAYLOAD_LENGTH) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'openchamber:' || url.hostname !== 'connect') return null;
    if (url.searchParams.get('v') !== '2') return null;
    const encoded = stripTransferNoise(url.searchParams.get('p') || '');
    if (!encoded || encoded.length > MAX_PAIRING_PAYLOAD_LENGTH) return null;
    const decoded = base64UrlDecode(encoded);
    if (!decoded || decoded.length > MAX_PAIRING_PAYLOAD_LENGTH) return null;
    return normalizePairingPayload(JSON.parse(decoded) as JsonValue);
  } catch {
    return null;
  }
};

export const parsePairingConnectionPayloadString = (value: string): PairingConnectionPayload | null => {
  const trimmed = trimTransferNoise(value);
  if (!trimmed || trimmed.length > MAX_PAIRING_PAYLOAD_LENGTH) return null;
  const question = trimmed.indexOf('?');
  if (question === -1 || !/^openchamber:\/\/connect\/?$/i.test(trimmed.slice(0, question))) return null;
  let version: string | null = null;
  let encoded: string | null = null;
  for (const part of trimmed.slice(question + 1).split('&')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq);
    const value_ = part.slice(eq + 1);
    if (key === 'v') version = value_;
    else if (key === 'p') encoded = stripTransferNoise(value_);
  }
  if (version !== '2' || !encoded || encoded.length > MAX_PAIRING_PAYLOAD_LENGTH) return null;
  const decoded = base64UrlDecode(encoded);
  if (!decoded || decoded.length > MAX_PAIRING_PAYLOAD_LENGTH) return null;
  try {
    return normalizePairingPayload(JSON.parse(decoded) as JsonValue);
  } catch {
    return null;
  }
};
