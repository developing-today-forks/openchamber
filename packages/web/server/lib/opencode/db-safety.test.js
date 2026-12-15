import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

import {
  assertRegularSingleLinkFile,
  createFileExclusiveNoClobber,
  inspectDatabaseOwnerSidecar,
  inspectDatabaseOwnerTable,
  readSqliteFileHeader,
  verifyOpenCodeV2DatabaseProvenance,
} from './db-safety.js';

const sqlite = (() => {
  try {
    return createRequire(import.meta.url)('node:sqlite');
  } catch {
    return null;
  }
})();

const SENTINEL = 'PRE-EXISTING-DB-SENTINEL-2026';

const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const wrapSqlite = (db) => ({
  all: (sql, params = []) => db.prepare(sql).all(...params),
});

describe('db-safety exclusive creation and file-identity checks', () => {
  it('creates a new file exclusively once and refuses to clobber an existing sentinel', () => {
    const dir = makeTempDir('oc-db-safety-');
    const target = path.join(dir, 'fresh.db');
    createFileExclusiveNoClobber(target, SENTINEL, { allowedRoot: dir });
    const before = fs.statSync(target);

    expect(() => createFileExclusiveNoClobber(target, '', { allowedRoot: dir })).toThrow(/EEXIST/);
    const after = fs.statSync(target);
    expect(after.ino).toBe(before.ino);
    expect(fs.readFileSync(target, 'utf8')).toBe(SENTINEL);
  });

  it('refuses creating a new DB when an orphan -wal, -shm, -journal, or owner sidecar artifact already exists', () => {
    const dir = makeTempDir('oc-db-orphan-wal-');
    const target = path.join(dir, 'orphan.db');
    const wal = `${target}-wal`;
    fs.writeFileSync(wal, SENTINEL, 'utf8');
    const walBefore = fs.statSync(wal);

    expect(() => createFileExclusiveNoClobber(target, '', { allowedRoot: dir })).toThrow(/EEXIST|orphan sibling/i);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.statSync(wal).ino).toBe(walBefore.ino);
    expect(fs.readFileSync(wal, 'utf8')).toBe(SENTINEL);
  });

  it('rejects symlink and relative parent escapes outside allowedRoot', () => {
    const dir = makeTempDir('oc-db-escape-');
    const outside = makeTempDir('oc-db-outside-');
    const linkDir = path.join(dir, 'linked');
    fs.symlinkSync(outside, linkDir);

    expect(() => createFileExclusiveNoClobber(path.join(linkDir, 'escape.db'), '', { allowedRoot: dir })).toThrow(/outside allowed root/);
    expect(() => createFileExclusiveNoClobber(path.join(dir, '..', path.basename(outside), 'rel.db'), '', { allowedRoot: dir })).toThrow(/outside allowed root/);
  });

  it('rejects symlinks, non-regular files, and multiply-linked hardlinks', () => {
    const dir = makeTempDir('oc-db-links-');
    const realFile = path.join(dir, 'real.db');
    fs.writeFileSync(realFile, SENTINEL);
    const sym = path.join(dir, 'sym.db');
    fs.symlinkSync(realFile, sym);

    expect(() => assertRegularSingleLinkFile(sym)).toThrow(/symlink/i);
    expect(() => assertRegularSingleLinkFile(dir)).toThrow(/non-regular/i);
    expect(() => createFileExclusiveNoClobber(sym, '{}', { allowedRoot: dir })).toThrow(/EEXIST/);

    const hardlink = path.join(dir, 'hard.db');
    fs.linkSync(realFile, hardlink);
    expect(() => assertRegularSingleLinkFile(realFile)).toThrow(/multiply-linked/i);
    expect(() => assertRegularSingleLinkFile(hardlink)).toThrow(/multiply-linked/i);
  });

  it('rejects non-SQLite headers before opening SQLite', () => {
    const dir = makeTempDir('oc-db-header-');
    const fake = path.join(dir, 'not-sqlite.db');
    fs.writeFileSync(fake, 'not a sqlite file at all');
    expect(() => readSqliteFileHeader(fake)).toThrow(/invalid header/i);
  });
});

describe.skipIf(!sqlite)('db-safety Core PR #3198 owner and provenance checks', () => {
  it('refuses live, foreign-host, malformed, symlinked, or staged owner sidecars and accepts dead local PIDs', () => {
    const dir = makeTempDir('oc-db-owner-');
    const dbPath = path.join(dir, 'opencode.db');
    new sqlite.DatabaseSync(dbPath).close();
    const sidecar = `${dbPath}.owner.json`;

    // Live current process PID
    fs.writeFileSync(sidecar, JSON.stringify({ token: 'tok-1', host: os.hostname(), pid: process.pid, continuity: 'core' }));
    expect(inspectDatabaseOwnerSidecar(dbPath).owned).toBe(true);

    // Cross-host owner
    fs.writeFileSync(sidecar, JSON.stringify({ token: 'tok-2', host: 'other-host.invalid', pid: 99999999 }));
    expect(inspectDatabaseOwnerSidecar(dbPath)).toMatchObject({ owned: true, reason: 'owner-sidecar-foreign-host' });

    // Malformed JSON
    fs.writeFileSync(sidecar, '{broken');
    expect(inspectDatabaseOwnerSidecar(dbPath)).toMatchObject({ owned: true, reason: 'owner-sidecar-unparseable' });

    // Dead local PID is not owned
    fs.writeFileSync(sidecar, JSON.stringify({ token: 'tok-3', host: os.hostname(), pid: 2_000_000_000 }));
    expect(inspectDatabaseOwnerSidecar(dbPath).owned).toBe(false);

    // Staging `<db>.owner.<token>.json` present refuses
    fs.rmSync(sidecar);
    fs.writeFileSync(`${dbPath}.owner.abc123.json`, '{}');
    expect(inspectDatabaseOwnerSidecar(dbPath)).toMatchObject({ owned: true, reason: 'owner-sidecar-staging-in-progress' });
  });

  it('refuses when _runtime_database_owner table holds a live server row', () => {
    const dir = makeTempDir('oc-db-owner-table-');
    const dbPath = path.join(dir, 'opencode.db');
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec('CREATE TABLE _runtime_database_owner (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
    db.prepare('INSERT INTO _runtime_database_owner (key, value) VALUES (?, ?)').run(
      'server',
      JSON.stringify({ token: 'tok-live', host: os.hostname(), pid: process.pid, continuity: 'core' }),
    );
    expect(inspectDatabaseOwnerTable(wrapSqlite(db)).owned).toBe(true);
    db.close();
  });

  it('rejects foreign SQLite DBs with generic session tables or non-zero application_id and accepts valid OpenCode v2 DBs', () => {
    const dir = makeTempDir('oc-db-provenance-');

    // Foreign DB with generic session(id) table only
    const genericPath = path.join(dir, 'generic.db');
    const genericDb = new sqlite.DatabaseSync(genericPath);
    genericDb.exec('CREATE TABLE session (id TEXT PRIMARY KEY)');
    expect(verifyOpenCodeV2DatabaseProvenance(wrapSqlite(genericDb)).valid).toBe(false);
    genericDb.close();

    // Foreign DB with non-zero application_id (e.g. RepoSearchStore 0x4f435253)
    const createOpenCodeTables = (db, { withMigration = true } = {}) => {
      db.exec('CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, time_created INTEGER, time_updated INTEGER, sandboxes TEXT)');
      db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, slug TEXT, directory TEXT, version TEXT, time_created INTEGER, time_updated INTEGER)');
      db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, slug TEXT, directory TEXT, version TEXT, time_created INTEGER, time_updated INTEGER)');
      db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER)');
      db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT, time_updated INTEGER)');
      db.exec('CREATE TABLE event (id TEXT PRIMARY KEY)');
      if (withMigration) {
        db.exec("CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER); INSERT INTO migration VALUES ('20260127222353_familiar_lady_ursula', 1)");
      }
    };

    const foreignAppPath = path.join(dir, 'reposearch.db');
    const foreignAppDb = new sqlite.DatabaseSync(foreignAppPath);
    foreignAppDb.exec('PRAGMA application_id = 0x4f435253');
    createOpenCodeTables(foreignAppDb);
    expect(verifyOpenCodeV2DatabaseProvenance(wrapSqlite(foreignAppDb))).toEqual({ valid: false, reason: 'foreign-application-id' });
    foreignAppDb.close();

    // Missing migration provenance table
    const noMigPath = path.join(dir, 'no-mig.db');
    const noMigDb = new sqlite.DatabaseSync(noMigPath);
    createOpenCodeTables(noMigDb, { withMigration: false });
    expect(verifyOpenCodeV2DatabaseProvenance(wrapSqlite(noMigDb))).toEqual({ valid: false, reason: 'missing-migration-provenance' });
    noMigDb.close();

    // Unknown/fabricated migration id is rejected
    const fakeMigPath = path.join(dir, 'fake-mig.db');
    const fakeMigDb = new sqlite.DatabaseSync(fakeMigPath);
    createOpenCodeTables(fakeMigDb, { withMigration: false });
    fakeMigDb.exec("CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER); INSERT INTO migration VALUES ('not_an_opencode_migration', 1)");
    expect(verifyOpenCodeV2DatabaseProvenance(wrapSqlite(fakeMigDb))).toEqual({ valid: false, reason: 'missing-migration-provenance' });
    fakeMigDb.close();

    // Valid OpenCode v2 DB with known migration provenance
    const validPath = path.join(dir, 'valid.db');
    const validDb = new sqlite.DatabaseSync(validPath);
    createOpenCodeTables(validDb);
    expect(verifyOpenCodeV2DatabaseProvenance(wrapSqlite(validDb))).toEqual({ valid: true });
    validDb.close();
  });
});
