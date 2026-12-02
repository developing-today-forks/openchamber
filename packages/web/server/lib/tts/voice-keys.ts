import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  preserveMalformedJsonFileSync,
  readDurableJsonFileSync,
  writeDurableJsonFileSync,
} from '../shared/durable-json-store.js';

type VoiceKeyKind = 'openai' | 'openaiCompatible' | 'stt';

const VOICE_KEY_KINDS: VoiceKeyKind[] = ['openai', 'openaiCompatible', 'stt'];

export const speechServerOrigin = (address: string | undefined) => {
  if (!address || !URL.canParse(address)) return null;
  const { protocol, origin } = new URL(address);
  return protocol === 'http:' || protocol === 'https:' ? origin : null;
};

const storedKey = z.string().trim().min(1).max(1024);
const approvedOrigin = z.string().refine((origin) => speechServerOrigin(origin) === origin);
const storedKeysSchema = z.object({
  openai: storedKey.optional().catch(undefined),
  openaiCompatible: storedKey.optional().catch(undefined),
  stt: storedKey.optional().catch(undefined),
  openaiCompatibleOrigins: z.array(approvedOrigin).catch([]),
  providerApprovals: z.array(z.object({
    provider: z.string().min(1),
    origin: approvedOrigin,
    entry: z.string().min(1).optional(),
    digest: z.string().min(1),
  })).optional().catch(undefined),
  identitySecret: z.string().min(32).optional().catch(undefined),
});
const patchValue = z.union([z.literal(''), z.null(), storedKey]);
export const voiceKeysPatchSchema = z.object({
  openai: patchValue.optional(),
  openaiCompatible: patchValue.optional(),
  stt: patchValue.optional(),
}).strict();

export type VoiceKeysPatch = z.input<typeof voiceKeysPatchSchema>;

const resolveDataDir = () => (process.env.OPENCHAMBER_DATA_DIR
  ? path.resolve(process.env.OPENCHAMBER_DATA_DIR)
  : path.join(os.homedir(), '.config', 'openchamber'));

const voiceKeysPath = () => path.join(resolveDataDir(), 'voice-keys.json');

// This store rides the shared durable-store primitive (design #976): the
// strict three-state reader judges the file, the preserve helper moves a
// malformed file aside, and the writer is mode-explicit. The schema is the
// reader's value judgement, so a parseable file holding the wrong shape is
// malformed here exactly as a torn one is.
const isStoredKeysValue = (value: unknown): value is z.infer<typeof storedKeysSchema> => storedKeysSchema.safeParse(value).success;

const errorDetails = z.object({ code: z.unknown().optional(), message: z.unknown().optional() });

const NO_STORED_KEYS: z.infer<typeof storedKeysSchema> = { openaiCompatibleOrigins: [] };

const readStoredKeys = (): z.infer<typeof storedKeysSchema> => {
  let result;
  try {
    result = readDurableJsonFileSync(voiceKeysPath(), { validateValue: isStoredKeysValue });
  } catch (error) {
    const details = errorDetails.safeParse(error).data;
    console.warn('[voice] voice-keys.json is unreadable:', details?.message ?? error);
    return NO_STORED_KEYS;
  }
  if (result.state === 'missing') return NO_STORED_KEYS;
  if (result.state === 'malformed') {
    // The parse error itself is never logged: it quotes the file, and the
    // file holds API keys.
    console.warn('[voice] voice-keys.json is malformed: ignoring its contents');
    return NO_STORED_KEYS;
  }
  return storedKeysSchema.parse(result.value);
};

// The update path cannot treat a malformed file as an empty store the way
// a read can: it rewrites the file from what it read, so the stored keys
// would be erased for good. Preserve the malformed bytes to the
// primitive's preserved sibling first, and fail closed when the file
// cannot even be read — an update that cannot see the current keys must
// not replace them. A
// 'replaced' preserve outcome means a valid file landed in the meantime:
// read that instead of the preserved one (bounded — repeated replacement
// is a race no update should chase).
const readStoredKeysForUpdate = (filePath: string, replacements = 0): z.infer<typeof storedKeysSchema> => {
  const result = readDurableJsonFileSync(filePath, { validateValue: isStoredKeysValue });
  if (result.state === 'missing') return { openaiCompatibleOrigins: [] };
  if (result.state === 'valid') return storedKeysSchema.parse(result.value);
  const preservation = preserveMalformedJsonFileSync(filePath, { validateValue: isStoredKeysValue });
  if (preservation.preserved) {
    console.warn(`[voice] voice-keys.json is malformed: preserved the unreadable file at ${preservation.preservedPath}`);
    return { openaiCompatibleOrigins: [] };
  }
  if (preservation.outcome === 'missing') return { openaiCompatibleOrigins: [] };
  if (preservation.outcome === 'replaced' && replacements < 3) {
    return readStoredKeysForUpdate(filePath, replacements + 1);
  }
  throw new Error(`Refusing to overwrite the malformed voice keys file at ${filePath}: it could not be preserved`);
};

export const readVoiceKey = (kind: VoiceKeyKind) => readStoredKeys()[kind];

export const describeVoiceKeys = () => {
  const keys = readStoredKeys();
  return Object.fromEntries(VOICE_KEY_KINDS.map((kind) => [kind, Boolean(keys[kind])]));
};

const writeStoredKeys = (keys: z.infer<typeof storedKeysSchema>) => {
  writeDurableJsonFileSync(voiceKeysPath(), JSON.stringify(keys, null, 2), { mode: 0o600 });
};

const keyIdSecret = crypto.randomBytes(32);
export const keyIdOf = (key: string) => crypto.createHmac('sha256', keyIdSecret).update(key).digest('base64url');

export const speechServerKeyId = () => {
  const key = readVoiceKey('openaiCompatible');
  return key === undefined ? undefined : keyIdOf(key);
};

export const readSpeechServerKey = (address: string) => {
  const { openaiCompatible: key, openaiCompatibleOrigins: origins } = readStoredKeys();
  if (key === undefined) return null;
  const origin = speechServerOrigin(address);
  const approved = origin !== null && origins.includes(origin);
  return { keyId: keyIdOf(key), approvedKey: approved ? key : undefined };
};

export const approveSpeechServer = (address: string, keyId: string): 'added' | 'kept' | 'refused' => {
  const keys = readStoredKeys();
  const origin = speechServerOrigin(address);
  if (origin === null || keys.openaiCompatible === undefined || keyIdOf(keys.openaiCompatible) !== keyId) return 'refused';
  if (keys.openaiCompatibleOrigins.includes(origin)) return 'kept';
  writeStoredKeys({ ...keys, openaiCompatibleOrigins: [...keys.openaiCompatibleOrigins, origin] });
  return 'added';
};

export interface ApprovalSubject {
  id: string;
  key: string;
  credentialID?: string | undefined;
}

const digestOf = (key: string, secret: string) => crypto.createHmac('sha256', secret).update(key).digest('base64url');

export const hasProviderServerGrant = (origin: string, provider: string | undefined) =>
  readStoredKeys().providerApprovals?.some((grant) => grant.origin === origin && (provider === undefined || grant.provider === provider)) === true;

export const isProviderServerApproved = (provider: ApprovalSubject, origin: string) => {
  const { providerApprovals, identitySecret } = readStoredKeys();
  if (identitySecret === undefined) return false;
  const digest = digestOf(provider.key, identitySecret);
  return providerApprovals?.some((grant) => grant.provider === provider.id && grant.origin === origin && grant.entry === provider.credentialID && grant.digest === digest) === true;
};

export const approveProviderServer = (provider: ApprovalSubject, address: string, keyId: string): 'added' | 'kept' | 'refused' => {
  const origin = speechServerOrigin(address);
  if (origin === null || keyIdOf(provider.key) !== keyId) return 'refused';
  if (isProviderServerApproved(provider, origin)) return 'kept';
  const keys = readStoredKeys();
  const identitySecret = keys.identitySecret ?? crypto.randomBytes(32).toString('base64url');
  const others = (keys.providerApprovals ?? []).filter((grant) => grant.provider !== provider.id || grant.origin !== origin);
  const grant = { provider: provider.id, origin, entry: provider.credentialID, digest: digestOf(provider.key, identitySecret) };
  writeStoredKeys({ ...keys, identitySecret, providerApprovals: [...others, grant] });
  return 'added';
};

export const updateVoiceKeys = (body: VoiceKeysPatch, speechServer?: string) => {
  const patch = voiceKeysPatchSchema.parse(body);
  const filePath = voiceKeysPath();
  const next = { ...readStoredKeysForUpdate(filePath) };
  for (const kind of VOICE_KEY_KINDS) {
    if (!(kind in patch)) continue;
    const value = patch[kind];
    if (value) next[kind] = value;
    else delete next[kind];
  }
  if ('openaiCompatible' in patch) {
    const origin = next.openaiCompatible === undefined ? null : speechServerOrigin(speechServer);
    next.openaiCompatibleOrigins = origin === null ? [] : [origin];
  }
  writeStoredKeys(next);
  return describeVoiceKeys();
};
