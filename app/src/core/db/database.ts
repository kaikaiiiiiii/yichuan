/**
 * SQLite storage (D90).
 *
 * One database file holds the three high-churn / growing datasets:
 *
 *   tasks        one row per task (JSON payload; no whole-file rewrite)
 *   objects      one row per local library object (JSON payload)
 *   remote_*     per-account remote repository cache
 *
 * `config.json` stays a small human-readable app-settings file; credentials
 * stay in the safeStorage-backed secrets file. Uses Node's built-in
 * `node:sqlite` (Electron 45 / Node 24), so there is no npm dependency.
 */

import { mkdirSync } from 'node:fs'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const DB_SCHEMA = 1

export function openAppDatabase(file: string): DatabaseSync {
  mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      state TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tasks_created_at ON tasks(created_at DESC);
    CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state);

    CREATE TABLE IF NOT EXISTS objects (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS objects_path ON objects(path);

    CREATE TABLE IF NOT EXISTS remote_repo_caches (
      account_id TEXT PRIMARY KEY,
      fetched_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS remote_repos (
      account_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY(account_id, full_name)
    );
    CREATE INDEX IF NOT EXISTS remote_repos_account ON remote_repos(account_id);
  `)
  const schema = db.prepare(`SELECT value FROM meta WHERE key = 'schema'`).get() as
    | { value?: string }
    | undefined
  if (schema?.value === undefined) {
    db.prepare(`INSERT INTO meta(key, value) VALUES ('schema', ?)`).run(String(DB_SCHEMA))
  } else if (Number(schema.value) !== DB_SCHEMA) {
    throw new Error(`unsupported SQLite schema ${schema.value} (expected ${DB_SCHEMA})`)
  }
  return db
}

export function withTransaction(db: DatabaseSync, action: () => void): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    action()
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // The original error is the useful one.
    }
    throw error
  }
}
