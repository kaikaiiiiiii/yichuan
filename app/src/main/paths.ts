/**
 * Application paths (BUILD.md §1 / IMPLEMENTATION.md §2).
 *
 * D90: persistent data lives in a **portable `data/` directory next to the
 * program**, not under `%APPDATA%`:
 *
 *   data/
 *     yichuan.db      SQLite: tasks, local objects, remote repo cache
 *     config.json     small app settings (no caches)
 *     secrets.json    safeStorage-encrypted credentials
 *     service.json    local HTTP port/token
 *     logs/app.jsonl
 *     packages/<txn>/
 *     runtime/        Chromium profile/cache
 *
 * Dev builds use the app package directory (`app/data`); packaged builds use
 * the executable's directory. A one-time copy from the legacy
 * `%APPDATA%/Yichuan` directory runs before the service starts.
 *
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

/** Program-relative portable data directory. */
export function portableDataDir(app: App): string {
  const override = process.env.YICHUAN_DATA_DIR
  if (override && override.trim().length > 0) return path.resolve(override.trim())
  const base = app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath()
  return path.join(base, 'data')
}

/** Old location used by releases before D90. */
export function legacyDataDir(app: App): string {
  return path.join(app.getPath('appData'), 'Yichuan')
}

/**
 * One-time copy of the legacy `%APPDATA%/Yichuan` data into the portable data
 * directory. Never overwrites a file that already exists in the new location.
 * The Chromium `runtime/` cache is intentionally not copied.
 *
 * Portable-mode selection: if `data/` already existed when the process
 * started (the user created it, even empty), it is used as-is and the legacy
 * directory is ignored. Only a *missing* data directory triggers the legacy
 * import, so an empty `data/` is an explicit "fresh portable install" marker.
 */
export function migrateLegacyDataDir(
  app: App,
  paths: MainAppPaths,
  options: { dataDirExistedAtLaunch?: boolean } = {}
): string[] {
  const legacy = legacyDataDir(app)
  if (path.resolve(legacy) === path.resolve(paths.dataDir)) return []
  if (options.dataDirExistedAtLaunch === true) return []
  if (fs.existsSync(path.join(paths.dataDir, 'config.json'))) return []
  if (!fs.existsSync(legacy)) return []

  const copied: string[] = []
  ensureDir(paths.dataDir)
  for (const entry of fs.readdirSync(legacy, { withFileTypes: true })) {
    if (entry.name === 'runtime') continue
    const source = path.join(legacy, entry.name)
    const target = path.join(paths.dataDir, entry.name)
    if (fs.existsSync(target)) continue
    try {
      fs.cpSync(source, target, { recursive: true, force: false, errorOnExist: false })
      copied.push(entry.name)
    } catch {
      // A failed copy falls back to defaults; the app must still start.
    }
  }
  return copied
}

export function createAppPaths(app: App): MainAppPaths {
  const dataDir = portableDataDir(app)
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
