
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import { renameWithRetry } from './bridge-atomic-write';
import {
  EMPTY_SHARED_PROJECT_CONFIG,
  ProjectSetupValidationError,
  SHARED_CONFIG_RELATIVE_PATH,
  SHARED_PROJECT_CONFIG_MAX_BYTES,
  SHARED_SETUP_KEYS,
  applySharedProjectSetupPatch,
  isSharedProjectConfigEmpty,
  mergeProjectSetup,
  parseSharedProjectConfig,
  personalProjectSetupOf,
  projectSetupPatchToStored,
  serializeSharedProjectConfig,
  sharedTrustHashOf,
  type JsonObject,
  type JsonValue,
  type ProjectSetupView,
  type SharedProjectConfigRead,
} from './project-setup';

export type ProjectSetupBridgeMessage = { id: string; type: string; payload?: unknown };
export type ProjectSetupBridgeResponse = { id: string; type: string; success: boolean; data?: unknown; error?: string };

export type SharedProjectFileRead =
  | { status: 'missing' }
  | { status: 'ok'; document: JsonObject }
  | { status: 'invalid'; reason: string };

class SharedProjectFileError extends Error {
  readonly code: 'shared_config_invalid' | 'project_checkout_missing';

  constructor(message: string, code: SharedProjectFileError['code']) {
    super(message);
    this.code = code;
  }
}

export type ProjectSetupPatch = JsonObject;

export type ProjectSetupStore = {
  read: (projectId: string) => Promise<ProjectSetupView>;
  update: (projectId: string, patch: ProjectSetupPatch | undefined) => Promise<ProjectSetupView>;
  updateShared: (projectId: string, patch: ProjectSetupPatch | undefined) => Promise<ProjectSetupView>;
  readSharedFile: (projectPath: string) => Promise<SharedProjectFileRead>;
  updateSharedEntry: (
    projectPath: string,
    key: string,
    mutate: (current: JsonValue | undefined) => JsonValue | undefined,
  ) => Promise<JsonValue | undefined>;
};

const PROJECT_ID_PATTERN = /^[a-zA-Z0-9._:-]+$/;

const MAX_PROJECT_CONFIG_FILE_STEM_LENGTH = 200;
const PERSONAL_PROJECT_CONFIG_MAX_BYTES = SHARED_PROJECT_CONFIG_MAX_BYTES;
const HASHED_PROJECT_CONFIG_FILE_STEM_PREFIX = 'path_sha256_';

export const projectConfigFileStemOf = (projectId: string): string => {
  if (projectId.length <= MAX_PROJECT_CONFIG_FILE_STEM_LENGTH) return projectId;
  const digest = crypto.createHash('sha256').update(projectId, 'utf8').digest('hex');
  return `${HASHED_PROJECT_CONFIG_FILE_STEM_PREFIX}${digest}`;
};

export const projectPathFromId = (projectId: string): string => {
  if (!projectId.startsWith('path_')) return '';
  const encoded = projectId.slice('path_'.length);
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return '';
  return Buffer.from(encoded, 'base64url').toString('utf8');
};

const isJsonObject = (value: JsonValue | undefined): value is JsonObject =>
  value instanceof Object && !Array.isArray(value);

const sanitizeProjectId = (value: string | undefined): string => {
  const projectId = typeof value === 'string' ? value.trim() : '';
  if (!projectId) throw new ProjectSetupValidationError('projectId is required');
  if (!PROJECT_ID_PATTERN.test(projectId)) throw new ProjectSetupValidationError('projectId contains unsupported characters');
  return projectId;
};

const readJsonDocumentIfPresent = async (filePath: string, missingCodes: string[]): Promise<JsonObject | null> => {
  let handle: fs.promises.FileHandle;
  try {
    const openFlags = process.platform === 'win32' ? 'r' : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
    handle = await fs.promises.open(filePath, openFlags);
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' && missingCodes.includes(error.code)) return null;
    throw error;
  }
  let raw: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`personal project config is not a regular file: ${filePath}`);
    }
    const tooLarge = (): Error => new Error(
      `personal project config is too large: ${filePath} exceeds the ${PERSONAL_PROJECT_CONFIG_MAX_BYTES}-byte limit`,
    );
    if (stat.size > PERSONAL_PROJECT_CONFIG_MAX_BYTES) throw tooLarge();
    const buffer = Buffer.alloc(PERSONAL_PROJECT_CONFIG_MAX_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > PERSONAL_PROJECT_CONFIG_MAX_BYTES) throw tooLarge();
    raw = buffer.toString('utf8', 0, total);
  } finally {
    await handle.close();
  }
  const parsed: JsonValue = JSON.parse(raw);
  return isJsonObject(parsed) ? parsed : {};
};

const writeJsonAtomic = async (filePath: string, text: string): Promise<void> => {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.promises.writeFile(tmp, text, 'utf8');
    await renameWithRetry(tmp, filePath);
  } catch (error) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
};

const PERSONAL_SETUP_KEYS = [
  'setup-worktree', 'setup-worktree-wait', 'setupWorktreeMode', 'teardownWorktree', 'createWorktreeCommand',
  'projectActions', 'projectActionsPrimaryId', 'draftStarters', 'hiddenSharedActionIds', 'sharedTrust',
  'projectPath',
];
const IDENTITY_ID = /^(?:git_[0-9a-f]{32}|path_[A-Za-z0-9_-]+)$/;

type StoredDocument = NonNullable<Awaited<ReturnType<typeof readJsonDocumentIfPresent>>>;

const pickSetupKeys = (document: StoredDocument, keep: boolean) => (
  Object.fromEntries(Object.entries(document).filter(([key]) => PERSONAL_SETUP_KEYS.includes(key) === keep))
);

export const createProjectSetupStore = (
  projectsDir: string = path.join(os.homedir(), '.config', 'openchamber', 'projects'),
): ProjectSetupStore => {
  const filePathFor = (projectId: string): string => path.join(projectsDir, `${projectConfigFileStemOf(sanitizeProjectId(projectId))}.json`);
  const storageIdOf = async (projectId: string): Promise<string> => {
    const registry = await readJsonDocumentIfPresent(path.join(path.dirname(projectsDir), 'project-identities.json'), ['ENOENT']).catch(() => null);
    const projects = isJsonObject(registry?.projects) ? registry.projects : {};
    const record = projects[projectId];
    const identity = isJsonObject(record) && isJsonObject(record.identity) ? record.identity.id : undefined;
    const candidate = String(identity ?? '');
    return IDENTITY_ID.test(candidate) ? candidate : projectId;
  };
  const setupPathFor = async (projectId: string): Promise<string> => (
    path.join(projectsDir, projectConfigFileStemOf(await storageIdOf(sanitizeProjectId(projectId))), 'setup.json')
  );
  const legacyFilePathFor = (projectId: string): string | null => {
    const safeProjectId = sanitizeProjectId(projectId);
    if (projectConfigFileStemOf(safeProjectId) === safeProjectId) return null;
    return path.join(projectsDir, `${safeProjectId}.json`);
  };
  const readCheckoutDocument = async (projectId: string): Promise<JsonObject> => {
    const current = await readJsonDocumentIfPresent(filePathFor(projectId), ['ENOENT']);
    if (current) return current;
    const legacyPath = legacyFilePathFor(projectId);
    const legacy = legacyPath ? await readJsonDocumentIfPresent(legacyPath, ['ENOENT', 'ENAMETOOLONG']) : null;
    return legacy ?? {};
  };
  const readPersonalDocument = async (projectId: string, setupPath?: string): Promise<StoredDocument> => (
    await readJsonDocumentIfPresent(setupPath ?? await setupPathFor(projectId), ['ENOENT'])
      ?? pickSetupKeys(await readCheckoutDocument(projectId), true)
  );
  const writePersonalDocument = async (projectId: string, setupPath: string, document: StoredDocument): Promise<void> => {
    await writeJsonAtomic(setupPath, JSON.stringify(pickSetupKeys(document, true), null, 2));
    const checkout = await readCheckoutDocument(projectId);
    if (!PERSONAL_SETUP_KEYS.some((key) => Object.hasOwn(checkout, key))) return;
    await writeJsonAtomic(filePathFor(projectId), JSON.stringify(pickSetupKeys(checkout, false), null, 2));
    const legacyPath = legacyFilePathFor(projectId);
    if (legacyPath) await fs.promises.rm(legacyPath, { force: true }).catch(() => {});
  };
  const writeChains = new Map<string, Promise<unknown>>();
  const serialized = <T,>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = writeChains.get(key) ?? Promise.resolve();
    const next = previous.then(task);
    const settled = next.catch(() => undefined);
    writeChains.set(key, settled);
    void settled.then(() => {
      if (writeChains.get(key) === settled) writeChains.delete(key);
    });
    return next;
  };
  const sharedChainKeyOf = async (projectPath: string): Promise<string> => {
    const resolved = path.resolve(projectPath);
    return `shared:${await fs.promises.realpath(resolved).catch(() => resolved)}`;
  };

  const projectPathOf = (projectId: string, personalRaw: JsonObject): string => {
    const storedPath = personalRaw.projectPath;
    return projectPathFromId(projectId) || (typeof storedPath === 'string' ? storedPath.trim() : '');
  };
  const sharedConfigPathOf = (projectPath: string): string => path.join(projectPath, ...SHARED_CONFIG_RELATIVE_PATH.split('/'));

  // Open once and read from the handle, mirroring the web reader in
  // project-config.js: stat-then-readFile by path would follow a symlink to
  // a device or FIFO and buffer without bound, and a file swapped or grown
  // between the two calls escapes the gate. O_NONBLOCK (POSIX only) keeps
  // open() itself from blocking on a FIFO with no writer before
  // handle.stat() can reject it as non-regular.
  const readSharedConfigRaw = async (filePath: string): Promise<string> => {
    const openFlags = process.platform === 'win32' ? 'r' : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
    const handle = await fs.promises.open(filePath, openFlags);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error(`shared project config is not a regular file: ${filePath}`);
      }
      const tooLarge = (): Error => new Error(
        `shared project config is too large: ${filePath} exceeds the ${SHARED_PROJECT_CONFIG_MAX_BYTES}-byte limit`,
      );
      if (stat.size > SHARED_PROJECT_CONFIG_MAX_BYTES) throw tooLarge();
      const buffer = Buffer.alloc(SHARED_PROJECT_CONFIG_MAX_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > SHARED_PROJECT_CONFIG_MAX_BYTES) throw tooLarge();
      return buffer.toString('utf8', 0, total);
    } finally {
      await handle.close();
    }
  };

  const readSharedText = async (projectPath: string): Promise<{ status: 'missing' } | { status: 'invalid'; reason: string } | { status: 'text'; raw: string }> => {
    try {
      return { status: 'text', raw: await readSharedConfigRaw(sharedConfigPathOf(projectPath)) };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { status: 'missing' };
      return { status: 'invalid', reason: error instanceof Error ? error.message : String(error) };
    }
  };

  const readSharedAt = async (projectPath: string): Promise<SharedProjectConfigRead> => {
    const read = await readSharedText(projectPath);
    return read.status === 'text' ? parseSharedProjectConfig(read.raw) : read;
  };

  const readShared = async (projectId: string, personalRaw: JsonObject): Promise<SharedProjectConfigRead> => {
    const projectPath = projectPathOf(projectId, personalRaw);
    if (!projectPath) return { status: 'missing' };
    return readSharedAt(projectPath);
  };

  const isDirectory = (projectPath: string): Promise<boolean> =>
    fs.promises.stat(projectPath).then((stat) => stat.isDirectory()).catch(() => false);

  const writeSharedFile = async (projectPath: string, text: string | null): Promise<void> => {
    const sharedPath = sharedConfigPathOf(projectPath);
    if (text === null) {
      await fs.promises.rm(sharedPath, { force: true });
      await fs.promises.rmdir(path.dirname(sharedPath)).catch(() => {});
      return;
    }
    await writeJsonAtomic(sharedPath, text);
  };

  const readSharedFile = async (projectPath: string): Promise<SharedProjectFileRead> => {
    const read = await readSharedAt(projectPath);
    if (read.status === 'ok') return { status: 'ok', document: read.document };
    if (read.status === 'invalid') return { status: 'invalid', reason: read.reason };
    return read;
  };

  const updateSharedEntry: ProjectSetupStore['updateSharedEntry'] = async (projectPath, key, mutate) => {
    if (SHARED_SETUP_KEYS.includes(key)) throw new Error(`${key} belongs to the shared setup writer`);
    return serialized(await sharedChainKeyOf(projectPath), async () => {
      if (!(await isDirectory(projectPath))) {
        throw new SharedProjectFileError('project checkout not found', 'project_checkout_missing');
      }
      const read = await readSharedFile(projectPath);
      if (read.status === 'invalid') {
        throw new SharedProjectFileError(`${SHARED_CONFIG_RELATIVE_PATH} is invalid: ${read.reason}`, 'shared_config_invalid');
      }
      const document = read.status === 'ok' ? read.document : Object.fromEntries([['version', 1]]);
      const current = Object.hasOwn(document, key) ? document[key] : undefined;
      const next = mutate(current);
      if (next === current) return current;

      const entries = Object.entries(document).filter(([entryKey]) => entryKey !== key);
      if (next !== undefined) entries.push([key, next]);
      const nextDocument = Object.fromEntries(entries);
      const onlyVersion = Object.keys(nextDocument).every((entryKey) => entryKey === 'version');
      await writeSharedFile(projectPath, onlyVersion ? null : `${JSON.stringify(nextDocument, null, 2)}\n`);
      return next;
    });
  };

  const mergedViewOf = async (projectId: string, personalRaw: JsonObject): Promise<ProjectSetupView> =>
    mergeProjectSetup(personalProjectSetupOf(personalRaw), await readShared(projectId, personalRaw));

  const read = async (projectId: string): Promise<ProjectSetupView> => mergedViewOf(projectId, await readPersonalDocument(projectId));

  const update = async (projectId: string, patch: ProjectSetupPatch | undefined): Promise<ProjectSetupView> => {
    const setupPath = await setupPathFor(projectId);
    const stored = projectSetupPatchToStored(patch);
    return serialized(setupPath, async () => {
      const existing = await readPersonalDocument(projectId, setupPath);
      const merged: JsonObject = { ...existing, ...stored };
      for (const [key, value] of Object.entries(stored)) {
        if (value === undefined) delete merged[key];
      }
      await writePersonalDocument(projectId, setupPath, merged);
      return mergedViewOf(projectId, merged);
    });
  };

  const updateShared = async (projectId: string, patch: ProjectSetupPatch | undefined): Promise<ProjectSetupView> => {
    const setupPath = await setupPathFor(projectId);
    return serialized(setupPath, async () => {
      const personalRaw = await readPersonalDocument(projectId, setupPath);
      const projectPath = projectPathOf(projectId, personalRaw);
      if (!projectPath || !(await isDirectory(projectPath))) throw new ProjectSetupValidationError('project checkout not found');
      const nextShared = await serialized(await sharedChainKeyOf(projectPath), async () => {
        const currentRead = await readSharedAt(projectPath);
        // Same rule as the web writer: a size-limit refusal is not a broken
        // file — falling back to the empty config would let a patch overwrite
        // settings the gate refused to read (or delete the file). Reject and
        // leave the file unchanged; other invalid reads keep the repair
        // behaviour.
        if (
          currentRead.status === 'invalid'
          && typeof currentRead.reason === 'string'
          && currentRead.reason.startsWith('shared project config is too large:')
        ) {
          throw new ProjectSetupValidationError(currentRead.reason);
        }
        const current = currentRead.status === 'ok' ? currentRead.config : EMPTY_SHARED_PROJECT_CONFIG;
        const document = currentRead.status === 'missing' ? undefined : currentRead.document;
        const applied = applySharedProjectSetupPatch(current, patch);
        const content = isSharedProjectConfigEmpty(applied, document) ? null : serializeSharedProjectConfig(applied, document);
        if (content !== null && Buffer.byteLength(content, 'utf8') > SHARED_PROJECT_CONFIG_MAX_BYTES) {
          throw new ProjectSetupValidationError(
            `shared project config is too large: ${projectPath} exceeds the ${SHARED_PROJECT_CONFIG_MAX_BYTES}-byte limit`,
          );
        }
        await writeSharedFile(projectPath, content);
        return applied;
      });
      const hash = sharedTrustHashOf(nextShared);
      const personalNext: JsonObject = { ...personalRaw };
      if (hash) personalNext.sharedTrust = { hash, trustedAt: Date.now() };
      else delete personalNext.sharedTrust;
      await writePersonalDocument(projectId, setupPath, personalNext);
      return mergedViewOf(projectId, personalNext);
    });
  };

  return { read, update, updateShared, readSharedFile, updateSharedEntry };
};

const projectSetupProjectIdSchema = z.object({ projectId: z.string().optional() });
const projectSetupPatchSchema = z.object({ patch: z.record(z.string(), z.json()).optional() });

export async function handleProjectSetupBridgeMessage(
  message: ProjectSetupBridgeMessage,
  store: ProjectSetupStore,
): Promise<ProjectSetupBridgeResponse | null> {
  const { id, type, payload } = message;
  if (type !== 'api:project-setup:get' && type !== 'api:project-setup:update' && type !== 'api:project-setup:update-shared') return null;

  try {
    const projectId = sanitizeProjectId(projectSetupProjectIdSchema.safeParse(payload).data?.projectId);
    const patch = projectSetupPatchSchema.safeParse(payload).data?.patch;
    const data = type === 'api:project-setup:get'
      ? await store.read(projectId)
      : type === 'api:project-setup:update'
        ? await store.update(projectId, patch)
        : await store.updateShared(projectId, patch);
    return { id, type, success: true, data };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Project config request failed';
    return { id, type, success: false, error: message };
  }
}
