import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';

import { canonicalizePath, checkProtectedMutationTarget, isPathWithin } from '../protected-paths.js';
import { errorCodeOf, isString } from '../shared/object-guards.js';

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

export interface FileIdentity {
  dev: number;
  ino: number;
  size: number;
  nlink: number;
}

export interface ReadOnlySqliteLike {
  all: (sql: string, params?: (string | number)[]) => unknown[];
}

export interface OwnerInspection {
  owned: boolean;
  reason?: string;
}

const ownerIdentitySchema = z.object({
  bootId: z.string().min(1),
  startTime: z.string().min(1),
});

const ownerInfoSchema = z.object({
  token: z.string().min(1),
  host: z.string().min(1),
  pid: z.number().int().positive(),
  url: z.string().min(1).optional(),
  continuity: z.literal('core').optional(),
  identity: ownerIdentitySchema.optional(),
});

const tableNameRowSchema = z.object({ name: z.string() });
const pragmaColumnSchema = z.object({ name: z.string() });
const pragmaAppIdSchema = z.object({ application_id: z.number() });
const ownerValueRowSchema = z.object({ value: z.string() });
const migrationIdRowSchema = z.object({ id: z.union([z.string(), z.number()]) });
const drizzleMigrationRowSchema = z.object({
  hash: z.string().optional(),
  name: z.string().optional(),
  created_at: z.union([z.number(), z.string()]).optional(),
});

// Core OpenCode migration provenance anchors (from packages/core/src/database/migration.gen.ts).
// Every real OpenCode v1->v2 database contains the initial 20260127222353_familiar_lady_ursula
// migration and/or later Core v2 anchor migrations in `migration` or legacy `__drizzle_migrations`.
const KNOWN_OPENCODE_MIGRATION_IDS = new Set([
  '20260127222353_familiar_lady_ursula',
  '20260211171708_add_project_commands',
  '20260604172448_event_sourced_session_input',
  '20260804233008_loose_psylocke',
  '20260805200742_import_legacy_credentials',
  '20260812181746_session_inbox',
  '20261016221426_messaging',
  '20261029002625_session_part',
  '20261116043204_automation',
  '20261203211648_session_parent_time_updated',
]);
const KNOWN_OPENCODE_MIGRATION_TIMESTAMPS = new Set(
  [...KNOWN_OPENCODE_MIGRATION_IDS].map((id) => id.slice(0, 14)),
);

const formatUtcCompactTimestamp = (ms: number): string | null => {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
};

export const assertRegularSingleLinkFile = (filePath: string, label = 'database file'): FileIdentity => {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw Object.assign(new Error(`Refusing symlink ${label}: ${filePath}`), { code: 'DB_SYMLINK' });
  }
  if (!stat.isFile()) {
    throw Object.assign(new Error(`Refusing non-regular ${label}: ${filePath}`), { code: 'DB_NOT_REGULAR' });
  }
  if (stat.nlink > 1) {
    throw Object.assign(new Error(`Refusing multiply-linked ${label} (nlink=${stat.nlink}): ${filePath}`), { code: 'DB_HARDLINKED' });
  }
  return { dev: stat.dev, ino: stat.ino, size: stat.size, nlink: stat.nlink };
};

export const assertDatabaseSiblingsSafe = (dbPath: string): void => {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sibling = `${dbPath}${suffix}`;
    if (!fs.existsSync(sibling)) {
      const lstat = fs.lstatSync(sibling, { throwIfNoEntry: false });
      if (lstat?.isSymbolicLink()) {
        throw Object.assign(new Error(`Refusing dangling symlink database sibling: ${sibling}`), { code: 'DB_SYMLINK' });
      }
      continue;
    }
    assertRegularSingleLinkFile(sibling, `database sibling (${suffix})`);
  }
};

export const readSqliteFileHeader = (dbPath: string): FileIdentity => {
  assertRegularSingleLinkFile(dbPath, 'database file');
  const fd = fs.openSync(dbPath, fs.constants.O_RDONLY | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Refusing non-regular database file: ${dbPath}`), { code: 'DB_NOT_REGULAR' });
    }
    if (stat.nlink > 1) {
      throw Object.assign(new Error(`Refusing multiply-linked database file (nlink=${stat.nlink}): ${dbPath}`), { code: 'DB_HARDLINKED' });
    }
    if (stat.size < SQLITE_HEADER_MAGIC.length) {
      throw Object.assign(new Error(`Refusing empty or truncated non-SQLite database file: ${dbPath}`), { code: 'DB_INVALID_HEADER' });
    }
    const header = Buffer.alloc(SQLITE_HEADER_MAGIC.length);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    if (bytesRead < SQLITE_HEADER_MAGIC.length || !header.equals(SQLITE_HEADER_MAGIC)) {
      throw Object.assign(new Error(`Refusing non-SQLite file (invalid header): ${dbPath}`), { code: 'DB_INVALID_HEADER' });
    }
    return { dev: stat.dev, ino: stat.ino, size: stat.size, nlink: stat.nlink };
  } finally {
    fs.closeSync(fd);
  }
};

export const createFileExclusiveNoClobber = (
  filePath: string,
  content: string | Uint8Array = '',
  options: { allowedRoot?: string; mode?: number } = {},
): string => {
  const mode = options.mode ?? 0o600;
  const resolved = path.resolve(filePath);
  const canonicalParent = canonicalizePath(path.dirname(resolved));
  const canonicalTarget = path.join(canonicalParent, path.basename(resolved));
  if (options.allowedRoot) {
    const canonicalRoot = canonicalizePath(options.allowedRoot);
    if (!isPathWithin(canonicalTarget, canonicalRoot)) {
      throw Object.assign(new Error(`Refusing file creation outside allowed root ${canonicalRoot}: ${canonicalTarget}`), { code: 'DB_ESCAPE' });
    }
  }
  if (process.env.NODE_ENV === 'test') {
    const verdict = checkProtectedMutationTarget(canonicalTarget);
    if (verdict.blocked) {
      throw Object.assign(new Error(`Refusing test file creation on protected path ${canonicalTarget}: ${verdict.reason}`), { code: 'PROTECTED_PATH' });
    }
  }
  fs.mkdirSync(canonicalParent, { recursive: true, mode: 0o700 });
  // Refuse bootstrapping a new DB over pre-existing orphan WAL/SHM/journal/owner artifacts.
  const baseName = path.basename(canonicalTarget);
  for (const suffix of ['-wal', '-shm', '-journal', '.owner.json']) {
    const sibling = `${canonicalTarget}${suffix}`;
    if (fs.lstatSync(sibling, { throwIfNoEntry: false })) {
      throw Object.assign(new Error(`Refusing exclusive DB creation while orphan sibling exists: ${sibling}`), { code: 'EEXIST' });
    }
  }
  try {
    const ownerPrefix = `${baseName}.owner.`;
    for (const name of fs.readdirSync(canonicalParent)) {
      if (name.startsWith(ownerPrefix) && name.endsWith('.json')) {
        throw Object.assign(new Error(`Refusing exclusive DB creation while staged owner artifact exists: ${path.join(canonicalParent, name)}`), { code: 'EEXIST' });
      }
    }
  } catch (error) {
    if (errorCodeOf(error) === 'EEXIST') throw error;
  }
  const fd = fs.openSync(canonicalTarget, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW, mode);
  try {
    if (isString(content)) {
      fs.writeFileSync(fd, content, 'utf8');
    } else {
      fs.writeFileSync(fd, content);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return canonicalTarget;
};

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCodeOf(error) !== 'ESRCH';
  }
};

const readProcessIdentity = (pid: number): { bootId: string; startTime: string } | null => {
  try {
    if (process.platform === 'darwin') {
      const bootId = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const startTime = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return bootId && startTime ? { bootId, startTime } : null;
    }
    if (process.platform === 'linux') {
      const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const afterComm = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      const startTime = afterComm[19] ?? '';
      return bootId && startTime ? { bootId, startTime } : null;
    }
  } catch {
    return null;
  }
  return null;
};

const evaluateOwnerPayload = (raw: string, source: string, hostname = os.hostname()): OwnerInspection => {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return { owned: true, reason: `${source}-unparseable` };
  }
  const parsed = ownerInfoSchema.safeParse(decoded);
  if (!parsed.success) {
    return { owned: true, reason: `${source}-invalid-schema` };
  }
  const info = parsed.data;
  if (info.host !== hostname) {
    return { owned: true, reason: `${source}-foreign-host` };
  }
  if (!isPidAlive(info.pid)) {
    return { owned: false };
  }
  if (info.identity) {
    const live = readProcessIdentity(info.pid);
    if (!live) {
      return { owned: true, reason: `${source}-unreadable-identity` };
    }
    if (live.bootId !== info.identity.bootId || live.startTime !== info.identity.startTime) {
      return { owned: false };
    }
  }
  return { owned: true, reason: `${source}-live-pid-${info.pid}` };
};

export const inspectDatabaseOwnerSidecar = (dbPath: string, hostname = os.hostname()): OwnerInspection => {
  const canonicalDb = canonicalizePath(dbPath);
  const dir = path.dirname(canonicalDb);
  const base = path.basename(canonicalDb);
  const stagingPrefix = `${base}.owner.`;

  // Refuse if any staged `<db>.owner.<token>.json` handover/write file exists.
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(stagingPrefix) && name.endsWith('.json') && name !== `${base}.owner.json`) {
        return { owned: true, reason: 'owner-sidecar-staging-in-progress' };
      }
    }
  } catch {
    // Directory unreadable will fail on DB open below.
  }

  const sidecarPath = `${canonicalDb}.owner.json`;
  const lstat = fs.lstatSync(sidecarPath, { throwIfNoEntry: false });
  if (!lstat) return { owned: false };
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink > 1) {
    return { owned: true, reason: 'owner-sidecar-unsafe-file' };
  }
  try {
    const raw = fs.readFileSync(sidecarPath, 'utf8');
    return evaluateOwnerPayload(raw, 'owner-sidecar', hostname);
  } catch {
    return { owned: true, reason: 'owner-sidecar-unreadable' };
  }
};

export const inspectDatabaseOwnerTable = (db: ReadOnlySqliteLike, hostname = os.hostname()): OwnerInspection => {
  const tableRows = db.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_runtime_database_owner'",
  );
  if (tableRows.length === 0) return { owned: false };
  const rows = db.all("SELECT value FROM _runtime_database_owner WHERE key = 'server'");
  if (rows.length === 0) return { owned: false };
  const parsed = ownerValueRowSchema.safeParse(rows[0]);
  if (!parsed.success) {
    return { owned: true, reason: 'owner-table-invalid-row' };
  }
  return evaluateOwnerPayload(parsed.data.value, 'owner-table', hostname);
};

const readTableColumns = (db: ReadOnlySqliteLike, table: string): Set<string> => {
  const rows = db.all(`PRAGMA table_info("${table}")`);
  const cols = new Set<string>();
  for (const row of rows) {
    const parsed = pragmaColumnSchema.safeParse(row);
    if (parsed.success) cols.add(parsed.data.name);
  }
  return cols;
};

const hasKnownMigrationProvenance = (db: ReadOnlySqliteLike, tables: Set<string>): boolean => {
  if (tables.has('migration')) {
    const cols = readTableColumns(db, 'migration');
    if (cols.has('id') && cols.has('time_completed')) {
      const rows = db.all('SELECT id FROM migration LIMIT 200');
      for (const row of rows) {
        const parsed = migrationIdRowSchema.safeParse(row);
        if (parsed.success && KNOWN_OPENCODE_MIGRATION_IDS.has(String(parsed.data.id).trim())) {
          return true;
        }
      }
    }
  }
  if (tables.has('__drizzle_migrations')) {
    const rows = db.all('SELECT * FROM "__drizzle_migrations" LIMIT 200');
    for (const row of rows) {
      const parsed = drizzleMigrationRowSchema.safeParse(row);
      if (!parsed.success) continue;
      const name = parsed.data.name?.trim() ?? '';
      if (name && KNOWN_OPENCODE_MIGRATION_IDS.has(name)) {
        return true;
      }
      const createdAt = Number(parsed.data.created_at);
      const compact = formatUtcCompactTimestamp(createdAt);
      if (compact && KNOWN_OPENCODE_MIGRATION_TIMESTAMPS.has(compact)) {
        return true;
      }
    }
  }
  return false;
};

export interface ProvenanceVerdict {
  valid: boolean;
  reason?: string;
}

const REQUIRED_PROJECT_COLUMNS = ['id', 'worktree', 'time_created', 'time_updated', 'sandboxes'];
const REQUIRED_SESSION_COLUMNS = ['id', 'project_id', 'slug', 'directory', 'version', 'time_created', 'time_updated'];

export const verifyOpenCodeV2DatabaseProvenance = (db: ReadOnlySqliteLike): ProvenanceVerdict => {
  const appIdRows = db.all('PRAGMA application_id');
  const appId = pragmaAppIdSchema.safeParse(appIdRows[0]);
  if (!appId.success || appId.data.application_id !== 0) {
    return { valid: false, reason: 'foreign-application-id' };
  }

  const rawTables = db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  const tables = new Set<string>();
  for (const row of rawTables) {
    const parsed = tableNameRowSchema.safeParse(row);
    if (parsed.success) tables.add(parsed.data.name);
  }

  const requiredTables = ['session', 'session_v2', 'session_message', 'kv'];
  if (!requiredTables.every((name) => tables.has(name))) {
    return { valid: false, reason: 'no-v1-sessions' };
  }
  if (!tables.has('project')) {
    return { valid: false, reason: 'foreign-database-schema' };
  }

  const projectCols = readTableColumns(db, 'project');
  const sessionCols = readTableColumns(db, 'session');
  const sessionV2Cols = readTableColumns(db, 'session_v2');
  const messageCols = readTableColumns(db, 'session_message');
  const kvCols = readTableColumns(db, 'kv');

  const hasProjectColumns = REQUIRED_PROJECT_COLUMNS.every((col) => projectCols.has(col));
  const hasSessionCoreColumns = REQUIRED_SESSION_COLUMNS.every((col) => sessionCols.has(col))
    || REQUIRED_SESSION_COLUMNS.every((col) => sessionV2Cols.has(col));
  const hasSessionTopUpColumns = ['id', 'time_updated'].every((col) => sessionCols.has(col))
    && ['id', 'time_created', 'time_updated'].every((col) => sessionV2Cols.has(col));
  const hasMessageColumns = ['id', 'session_id', 'type', 'time_created'].every((col) => messageCols.has(col));
  const hasKvColumns = ['key', 'value', 'time_updated'].every((col) => kvCols.has(col));

  if (!hasProjectColumns || !hasSessionCoreColumns || !hasSessionTopUpColumns || !hasMessageColumns || !hasKvColumns) {
    return { valid: false, reason: 'foreign-database-columns' };
  }

  if (!hasKnownMigrationProvenance(db, tables)) {
    return { valid: false, reason: 'missing-migration-provenance' };
  }

  return { valid: true };
};
