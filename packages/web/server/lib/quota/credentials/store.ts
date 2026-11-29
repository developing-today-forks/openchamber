import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renameSyncWithRetry } from '../../shared/atomic-rename.js';
import { readBoundedFileSync } from '../../shared/bounded-file-read.js';
import type { CredentialJson, ManagedCredential } from './contracts.js';

const MANAGED_QUOTA_PROVIDERS = new Set(['exe-dev', 'cursor', 'zenmux', 'opendesign']);

const credentialsDirectory = () => path.join(
  process.env.OPENCHAMBER_DATA_DIR
    ? path.resolve(process.env.OPENCHAMBER_DATA_DIR)
    : path.join(os.homedir(), '.config', 'openchamber'),
  'quota',
);

const credentialPath = (providerId: string) => {
  if (!MANAGED_QUOTA_PROVIDERS.has(providerId)) throw new Error('Unsupported credential provider');
  return path.join(credentialsDirectory(), `${providerId}.json`);
};

// A credential file is one provider token object — a few hundred bytes of
// JSON. 64 KiB is generous headroom for that shape, and anything past it is
// not a credential: the bounded reader refuses it (and any non-regular
// file, e.g. a FIFO, promptly) instead of buffering it whole through a
// synchronous read that would block the whole server (#1613). A refusal
// answers exactly like an unreadable file always has here: warn + null.
const QUOTA_CREDENTIAL_MAX_BYTES = 64 * 1024;
const isMissingFile = (value: unknown): value is { code: 'ENOENT' } => value !== null
  && (typeof value === 'object' || typeof value === 'function')
  && 'code' in value && value.code === 'ENOENT';
const isExistsFile = (value: unknown): value is { code: 'EEXIST' } => value !== null
  && (typeof value === 'object' || typeof value === 'function')
  && 'code' in value && value.code === 'EEXIST';

export const readQuotaCredential = <T>(providerId: string, normalize: (value: CredentialJson) => T) => {
  try {
    const result = readBoundedFileSync(credentialPath(providerId), QUOTA_CREDENTIAL_MAX_BYTES);
    if (!result.ok) {
      if (result.reason === 'missing') return null;
      console.warn(`Failed to read ${providerId} quota credentials`);
      return null;
    }
    const value: CredentialJson = JSON.parse(result.buffer.toString('utf8'));
    return normalize(value);
  } catch (error) {
    if (!isMissingFile(error)) console.warn(`Failed to read ${providerId} quota credentials`);
    return null;
  }
};

const removeTemporaryFile = (temporary: string) => {
  try {
    fs.unlinkSync(temporary);
  } catch {
    return;
  }
};

export const writeQuotaCredential = (providerId: string, credential: ManagedCredential) => {
  const target = credentialPath(providerId);
  const directory = path.dirname(target);
  if (fs.mkdirSync(directory, { recursive: true, mode: 0o700 })) fs.chmodSync(directory, 0o700);
  // Create the temp file exclusively ('wx') under an unpredictable name,
  // then rename it over the credential file. A symlink or file planted at
  // the old predictable <file>.<pid>.<timestamp>.tmp path is never
  // followed, renamed or removed: the write either creates a fresh temp
  // file of its own or retries under another name, and only a temp file
  // this call created is renamed or cleaned up (#2761; same
  // planted-symlink class as #2744).
  const body = `${JSON.stringify(credential, null, 2)}\n`;
  let lastExistsError: unknown;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const temporary = `${target}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    let created = false;
    try {
      fs.writeFileSync(temporary, body, { mode: 0o600, flag: 'wx' });
      created = true;
      fs.chmodSync(temporary, 0o600);
      renameSyncWithRetry((from, to) => fs.renameSync(from, to), temporary, target);
      fs.chmodSync(target, 0o600);
      return;
    } catch (error) {
      if (!created && isExistsFile(error)) {
        lastExistsError = error;
        continue;
      }
      throw error;
    } finally {
      if (created) removeTemporaryFile(temporary);
    }
  }
  throw lastExistsError ?? new Error(`could not allocate a unique temp file for ${target}`);
};

export const deleteQuotaCredential = (providerId: string) => {
  try { fs.unlinkSync(credentialPath(providerId)); } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
};

export const deleteLegacyOpenCodeGoCredential = () => {
  try {
    fs.unlinkSync(path.join(credentialsDirectory(), 'opencode-go.json'));
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
};

export const deleteLegacyOllamaCloudCredential = () => {
  const directory = credentialsDirectory();
  const report = (cause: unknown) => {
    if (!isMissingFile(cause)) {
      console.warn('Failed to remove obsolete Ollama Cloud credential:', cause);
    }
  };
  try {
    fs.unlinkSync(path.join(directory, 'ollama-cloud.json'));
  } catch (error) {
    report(error);
  }
  try {
    fs.rmSync(path.join(directory, 'ollama-cloud'), { recursive: true, force: true });
  } catch (error) {
    report(error);
  }
};
