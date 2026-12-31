import type { JsonValue } from '@openchamber/sdk';

export type PairingDirectCandidate = {
  type: 'lan' | 'tunnel';
  url: string;
  priority?: number;
};

export type PairingRelayCandidate = {
  type: 'relay';
  relayUrl: string;
  serverId: string;
  hostEncPubJwk: JsonWebKey;
  grant?: string;
  priority?: number;
};

export type PairingEndpointCandidate = PairingDirectCandidate | PairingRelayCandidate;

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

export const normalizeHttpUrl = (value: unknown): string | null => {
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

export const normalizeWsUrl = (value: unknown): string | null => {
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

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const normalizeEcPublicJwk = (value: unknown): JsonWebKey | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  // SAFETY: the view names only the JWK fields validated on the next lines before the key is rebuilt.
  const jwk = value as EcPublicJwkView;
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') return null;
  if (!isNonEmptyString(jwk.x) || !isNonEmptyString(jwk.y)) return null;
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
};

const normalizePriority = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export const normalizePairingCandidate = (value: unknown): PairingEndpointCandidate | null => {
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
    if (!serverId || /\p{Surrogate}/u.test(serverId)) return null;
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

export const pairingConnectOrder = (candidates: readonly PairingEndpointCandidate[]): PairingEndpointCandidate[] => [
  ...candidates.filter((candidate) => candidate.type !== 'relay'),
  ...candidates.filter((candidate) => candidate.type === 'relay'),
];
