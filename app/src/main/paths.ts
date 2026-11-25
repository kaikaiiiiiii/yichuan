/**
 * Application paths (BUILD.md §1 / IMPLEMENTATION.md §2).
 *
 * Everything persistent lives under `%APPDATA%/Yichuan`:
 *
 *   config.json  index.json  tasks.json  secrets.json  service.json
 *   logs/app.jsonl
 *   packages/<txn>/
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

export function createAppPaths(app: App): MainAppPaths {
  const dataDir = path.join(app.getPath('appData'), 'Yichuan')
  const logDir = path.join(dataDir, 'logs')
  const packagesDir = path.join(dataDir, 'packages')
  return {
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    indexFile: path.join(dataDir, 'index.json'),
    tasksFile: path.join(dataDir, 'tasks.json'),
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
