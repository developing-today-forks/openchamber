
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { z } from 'zod';

import { checkProtectedMutationTarget } from '../protected-paths.js';
import { errorCodeOf } from '../shared/object-guards.js';
import { resolveOpenCodeDbPath } from './config-files.js';
import {
  assertDatabaseSiblingsSafe,
  assertRegularSingleLinkFile,
  inspectDatabaseOwnerSidecar,
  inspectDatabaseOwnerTable,
  readSqliteFileHeader,
  verifyOpenCodeV2DatabaseProvenance,
} from './db-safety.js';
import type { FileIdentity } from './db-safety.js';
import type { BunSqliteModule } from './dependency-contracts.js';
import { loadLocalSqlite } from './local-sqlite.js';
import { importV1Sessions, runOpenCodeOnCopy } from './v1-migration-import.js';
import type { MigrationDatabase, RunV1Import, V1ImportLaunch } from './v1-migration-import.js';
export interface V1MigrationOptions {
  env?: NodeJS.ProcessEnv;
  dbPath?: string;
  launch: V1ImportLaunch;
  runOpenCode?: RunV1Import;
  logger?: Pick<Console, 'log' | 'warn'>;
}
export interface V1MigrationOutcome {
  status: 'skipped' | 'imported' | 'unsafe' | 'unavailable';
  missing: number;
  imported: number;
  reason?: string;
}

const MIGRATION_STATE_KEY = 'migration.v1-v2';

const kvRowSchema = z.object({ value: z.string(), time_updated: z.number() });
const idRowSchema = z.object({ id: z.string() });
const migrationStateSchema = z.object({ phase: z.string() });

const outcome = (status: V1MigrationOutcome['status'], reason: string | undefined, missing = 0, imported = 0): V1MigrationOutcome =>
  reason === undefined ? { status, missing, imported } : { status, missing, imported, reason };

const firstRow = <Schema extends z.ZodType>(schema: Schema, rows: unknown[]) => {
  const parsed = schema.safeParse(rows[0]);
  return parsed.success ? parsed.data : null;
};

type ReadOnlyOpen = (dbPath: string) => Pick<MigrationDatabase, 'all' | 'close'>;

let readOnlyOpen: ReadOnlyOpen | null | undefined;
// The first look at the live database must not be able to write to it.
const loadReadOnlySqlite = () => {
  if (readOnlyOpen !== undefined) return readOnlyOpen;
  const require = createRequire(import.meta.url);
  try {
    const { DatabaseSync }: typeof import('node:sqlite') = process.getBuiltinModule?.('node:sqlite') ?? require('node:sqlite');
    new DatabaseSync(':memory:').close();
    return readOnlyOpen = (dbPath) => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      return { all: (sql, params = []) => db.prepare(sql).all(...params), close: () => db.close() };
    };
  } catch { void 0; }
  try {
    const { Database }: BunSqliteModule = require('bun:sqlite');
    new Database(':memory:').close();
    return readOnlyOpen = (dbPath) => {
      const db = new Database(dbPath, { readonly: true, create: false });
      return { all: (sql, params = []) => db.query(sql).all(...params), close: () => db.close() };
    };
  } catch { void 0; }
  return readOnlyOpen = null;
};

const readCompletedMigration = (db: Pick<MigrationDatabase, 'all'>) => {
  const row = firstRow(kvRowSchema, db.all('SELECT value, time_updated FROM kv WHERE key = ?', [MIGRATION_STATE_KEY]));
  if (!row) return null;
  let decoded;
  try {
    decoded = JSON.parse(row.value);
  } catch {
    return null;
  }
  const state = migrationStateSchema.safeParse(decoded);
  if (!state.success || state.data.phase !== 'completed') return null;
  return { completedAt: row.time_updated };
};

const findMissingSessions = (db: Pick<MigrationDatabase, 'all'>, completedAt: number) =>
  db
    .all('SELECT id FROM session WHERE id NOT IN (SELECT id FROM session_v2) AND time_updated > ? ORDER BY id', [completedAt])
    .flatMap((row) => {
      const parsed = idRowSchema.safeParse(row);
      return parsed.success ? [parsed.data.id] : [];
    });

type Inspection =
  | { status: 'skipped' | 'unsafe'; reason: string }
  | { status: 'missing'; ids: string[] };

const readMissingSessions = (open: ReadOnlyOpen, dbPath: string): Inspection => {
  const db = open(dbPath);
  try {
    const owner = inspectDatabaseOwnerTable(db);
    if (owner.owned) return { status: 'unsafe', reason: owner.reason ?? 'database-owned' };
    const provenance = verifyOpenCodeV2DatabaseProvenance(db);
    if (!provenance.valid) {
      if (provenance.reason === 'no-v1-sessions') return { status: 'skipped', reason: 'no-v1-sessions' };
      return { status: 'unsafe', reason: provenance.reason ?? 'foreign-database' };
    }
    const migration = readCompletedMigration(db);
    if (!migration) return { status: 'skipped', reason: 'migration-not-completed' };
    const ids = findMissingSessions(db, migration.completedAt);
    return ids.length === 0 ? { status: 'skipped', reason: 'nothing-missing' } : { status: 'missing', ids };
  } finally {
    db.close();
  }
};

const unsafeFileReason = (code: ReturnType<typeof errorCodeOf>) => String(code ?? 'invalid-database-file').toLowerCase();

/** Why the live database may no longer be written, or null while it is still the unowned file that was inspected. */
const findWriteHazard = (open: ReadOnlyOpen, dbPath: string, inspected: FileIdentity) => {
  try {
    const current = assertRegularSingleLinkFile(dbPath, 'database file');
    assertDatabaseSiblingsSafe(dbPath);
    if (current.dev !== inspected.dev || current.ino !== inspected.ino) return 'database-identity-changed';
    const sidecar = inspectDatabaseOwnerSidecar(dbPath);
    if (sidecar.owned) return sidecar.reason ?? 'database-owned';
    const db = open(dbPath);
    try {
      const owner = inspectDatabaseOwnerTable(db);
      return owner.owned ? owner.reason ?? 'database-owned' : null;
    } finally {
      db.close();
    }
  } catch (error) {
    return unsafeFileReason(errorCodeOf(error));
  }
};

export const topUpV1Migration = async (options: V1MigrationOptions): Promise<V1MigrationOutcome> => {
  const {
    env = process.env,
    dbPath = resolveOpenCodeDbPath(env),
    launch,
    runOpenCode = runOpenCodeOnCopy(launch, env),
    logger = console,
  } = options;

  const open = loadLocalSqlite();
  const openReadOnly = loadReadOnlySqlite();
  if (!open || !openReadOnly) return outcome('unavailable', 'no-sqlite-runtime');
  if (!fs.existsSync(dbPath)) return outcome('skipped', 'no-database');

  const refuse = (reason: string, missing = 0) => {
    logger.warn(`[OpenCode] Refusing the v1 session migration top-up (${reason}): ${dbPath}`);
    return outcome('unsafe', reason, missing);
  };

  // Under test runs, never touch a real live OpenCode/OpenChamber database path.
  if (process.env.NODE_ENV === 'test') {
    const verdict = checkProtectedMutationTarget(dbPath, { env: {} });
    if (verdict.blocked && !verdict.reason?.includes('multiply-linked')) return refuse('protected-live-path-in-test');
  }

  // Before SQLite opens anything: no symlinks, non-regular or multiply-linked files (siblings
  // included), no non-SQLite header, and no live, foreign, malformed or staged owner sidecar.
  let inspected: FileIdentity;
  try {
    inspected = readSqliteFileHeader(dbPath);
    assertDatabaseSiblingsSafe(dbPath);
  } catch (error) {
    return refuse(unsafeFileReason(errorCodeOf(error)));
  }
  const sidecar = inspectDatabaseOwnerSidecar(dbPath);
  if (sidecar.owned) return refuse(sidecar.reason ?? 'database-owned');

  let missing: string[];
  try {
    const found = readMissingSessions(openReadOnly, dbPath);
    if (found.status === 'unsafe') return refuse(found.reason);
    if (found.status !== 'missing') return outcome('skipped', found.reason);
    missing = found.ids;
  } catch (error) {
    logger.warn('[OpenCode] Could not check the v1 session migration:', error instanceof Error ? error.message : error);
    return outcome('unavailable', 'database-error');
  }

  // OpenCode runs on the copy for up to a minute, so look at the live database again before it is written.
  let hazard: string | null = null;
  const runThenRecheck: RunV1Import = async (copy) => {
    await runOpenCode(copy);
    hazard = findWriteHazard(openReadOnly, dbPath, inspected);
    if (hazard) throw new Error(`Live database is no longer safe to write (${hazard})`);
  };

  try {
    const { imported, stoppedAt } = await importV1Sessions({ open, dbPath, ids: missing, runOpenCode: runThenRecheck, migrationStateKey: MIGRATION_STATE_KEY });
    logger.log(`[OpenCode] Imported ${imported} of ${missing.length} OpenCode 1.x session(s) missing from the v2 database.`);
    if (stoppedAt) logger.warn(`[OpenCode] The 1.x session import stopped at session ${stoppedAt}; the rest are retried on the next start.`);
    return outcome('imported', undefined, missing.length, imported);
  } catch (error) {
    if (hazard) return refuse(hazard, missing.length);
    logger.warn('[OpenCode] Could not import the missing v1 sessions:', error instanceof Error ? error.message : error);
    return outcome('unavailable', 'import-error', missing.length);
  }
};
