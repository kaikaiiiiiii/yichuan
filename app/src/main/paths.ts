/**
 * Application paths (BUILD.md §1 / IMPLEMENTATION.md §2).
 *
 * D90: SQLite holds tasks/objects/remote-cache; JSON only small app metadata.
 *
 * Data directory selection (no automatic migration between the two):
 *
 *   - default: `%APPDATA%/Yichuan` (non-portable, survives app reinstalls)
 *   - portable: `<program>/data`, used only when that directory already exists
 *     (the user creates it manually); the app never copies appdata into it
 *
 * Both layouts contain:
 *
 *   yichuan.db      SQLite: tasks, local objects, remote repo cache
 *   config.json     small app settings (no caches)
 *   secrets.json    safeStorage-encrypted credentials
 *   service.json    local HTTP port/token
 *   logs/app.jsonl
 *   packages/<txn>/
 *   runtime/        Chromium profile/cache
 *
 * Dev builds look for `app/data`; packaged builds look next to the executable.
 * The relay template is read from the repository's `relay/` directory in dev
 * and from `resources/relay-template` after packaging (electron-builder
 * `extraResources`, see app/package.json).
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { App } from 'electron'
import type { AppPaths } from '../core/ports'

/**
 * `AppPaths` from the shared port plus the credential file, which is a main
 * concern (safeStorage) and therefore not part of the core contract.
 */
export interface MainAppPaths extends AppPaths {
  secretsFile: string
}

/** `mkdir -p` synchronously; startup needs the dirs before the service starts. */
export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
}

function programDir(app: App): string {
  return app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath()
}

/** Explicit portable data directory: `<program>/data`. */
export function portableDataDir(app: App): string {
  return path.join(programDir(app), 'data')
}

/** Default data directory: `%APPDATA%/Yichuan` (platform equivalent). */
export function defaultDataDir(app: App): string {
  return path.join(app.getPath('appData'), 'Yichuan')
}

/**
 * Pick the active data directory. Portable mode is **opt-in by directory
 * existence**: if the user created `<program>/data`, it is used as-is.
 * Otherwise the app data directory is used. There is deliberately no import
 * or copy between the two locations.
 */
export function resolveDataDir(app: App): string {
  const override = process.env.YICHUAN_DATA_DIR
  if (override && override.trim().length > 0) return path.resolve(override.trim())
  const portable = portableDataDir(app)
  try {
    if (fs.statSync(portable).isDirectory()) return portable
  } catch {
    // Missing or not a directory: fall through to appdata.
  }
  return defaultDataDir(app)
}

export function createAppPaths(app: App): MainAppPaths {
  const dataDir = resolveDataDir(app)
  const logDir = path.join(dataDir, 'logs')
  const packagesDir = path.join(dataDir, 'packages')
  return {
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    indexFile: path.join(dataDir, 'index.json'),
    tasksFile: path.join(dataDir, 'tasks.json'),
    databaseFile: path.join(dataDir, 'yichuan.db'),
    secretsFile: path.join(dataDir, 'secrets.json'),
    serviceFile: path.join(dataDir, 'service.json'),
    logDir,
    logFile: path.join(logDir, 'app.jsonl'),
    packagesDir,
    // Dev: <repo>/relay ; packaged: <resources>/relay-template (extraResources).
    relayTemplateDir: app.isPackaged
      ? path.join(process.resourcesPath, 'relay-template')
      : path.resolve(app.getAppPath(), '..', 'relay')
  }
}

/** Create every directory the app writes into. Safe to call more than once. */
export function ensureAppDirs(paths: MainAppPaths): void {
  ensureDir(paths.dataDir)
  ensureDir(paths.logDir)
  ensureDir(paths.packagesDir)
}
