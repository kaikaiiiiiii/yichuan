/**
 * Filesystem layout under `%APPDATA%/Yichuan/` (IMPLEMENTATION.md §2,
 * IMPLEMENTATION.md §5 `createPaths`).
 *
 * `main` passes the production data directory (and the packaged relay template
 * location); tests pass a temp directory. Nothing here touches Electron so the
 * whole kernel can run under `node --test`.
 */

import * as os from 'node:os'
import * as path from 'node:path'
import type { AppPaths } from '../ports'

export interface CreatePathsOptions {
  /** Overrides `%APPDATA%/Yichuan` (tests, portable mode). */
  dataDir?: string
  /**
   * Where the relay template is read from. Dev: `<repo>/relay`; packaged:
   * `resources/relay-template` (electron-builder `extraResources`).
   */
  relayTemplateDir?: string
}

/** Default data directory: `%APPDATA%/Yichuan` on Windows, XDG-ish elsewhere. */
export function defaultDataDir(): string {
  const override = process.env.YICHUAN_DATA_DIR
  if (override && override.trim().length > 0) return path.resolve(override.trim())
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA
    if (appData && appData.length > 0) return path.join(appData, 'Yichuan')
    return path.join(os.homedir(), 'AppData', 'Roaming', 'Yichuan')
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Yichuan')
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg && xdg.length > 0) return path.join(xdg, 'Yichuan')
  return path.join(os.homedir(), '.config', 'Yichuan')
}

/** Dev-mode relay template: `<repo>/relay` relative to the app directory. */
export function defaultRelayTemplateDir(): string {
  return path.resolve(process.cwd(), '..', 'relay')
}

export function createPaths(options: CreatePathsOptions = {}): AppPaths {
  const dataDir = path.resolve(options.dataDir ?? defaultDataDir())
  const logDir = path.join(dataDir, 'logs')
  return {
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    indexFile: path.join(dataDir, 'index.json'),
    tasksFile: path.join(dataDir, 'tasks.json'),
    databaseFile: path.join(dataDir, 'yichuan.db'),
    logDir,
    packagesDir: path.join(dataDir, 'packages'),
    relayTemplateDir: path.resolve(options.relayTemplateDir ?? defaultRelayTemplateDir()),
    serviceFile: path.join(dataDir, 'service.json'),
    logFile: path.join(logDir, 'app.jsonl')
  }
}
