/**
 * Temporary data directory + full `AppPaths` (ports.ts) for tests.
 *
 * Every e2e test owns an isolated `%APPDATA%/Yichuan`-shaped tree under the OS
 * temp directory, so parallel `node --test` files never share config, index,
 * tasks, logs or package scratch space. `cleanup()` removes it recursively.
 */

import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AppPaths } from '../ports'

export interface TempPathsOptions {
  /** Defaults to `yichuan-test-`. */
  prefix?: string
  /** Repo root override (used to locate the relay template when not `app/`). */
  workspaceRoot?: string
  /** Explicit relay template directory (wins over workspaceRoot). */
  relayTemplateDir?: string
}

export interface TempPaths {
  paths: AppPaths
  root: string
  cleanup(): Promise<void>
}

/**
 * Locate the repository checkout: compiled tests live in
 * `<repo>/app/out-test/testing/`, so three levels up is `<repo>`.
 */
export function findWorkspaceRoot(): string {
  const fromEnv = process.env.YICHUAN_WORKSPACE_ROOT
  if (fromEnv && fromEnv.trim().length > 0) return path.resolve(fromEnv.trim())
  // __dirname: <repo>/app/out-test/testing
  const candidate = path.resolve(__dirname, '..', '..', '..')
  return candidate
}

/** Resolve the relay template directory (dev checkout: `<repo>/relay`). */
export function findRelayTemplateDir(workspaceRoot?: string): string {
  const fromEnv = process.env.YICHUAN_RELAY_TEMPLATE_DIR
  if (fromEnv && fromEnv.trim().length > 0) return path.resolve(fromEnv.trim())
  const root = workspaceRoot ?? findWorkspaceRoot()
  return path.join(root, 'relay')
}

export function buildPaths(dataDir: string, relayTemplateDir: string): AppPaths {
  const logDir = path.join(dataDir, 'logs')
  return {
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    indexFile: path.join(dataDir, 'index.json'),
    tasksFile: path.join(dataDir, 'tasks.json'),
    databaseFile: path.join(dataDir, 'yichuan.db'),
    logDir,
    packagesDir: path.join(dataDir, 'packages'),
    relayTemplateDir,
    serviceFile: path.join(dataDir, 'service.json'),
    logFile: path.join(logDir, 'app.jsonl')
  }
}

/**
 * Create an isolated data dir (plus `logs/` and `packages/`) and return the
 * full `AppPaths`. Caller must always `await cleanup()` in a `finally`.
 *
 * Accepts either a plain prefix string (`createTempPaths('yichuan-push-')`) or
 * an options object (prefix + workspace/relay-template overrides).
 */
export async function createTempPaths(prefixOrOptions: string | TempPathsOptions = {}): Promise<TempPaths> {
  const options: TempPathsOptions = typeof prefixOrOptions === 'string' ? { prefix: prefixOrOptions } : prefixOrOptions
  const prefix = options.prefix ?? 'yichuan-test-'
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const relayTemplateDir = options.relayTemplateDir ?? findRelayTemplateDir(options.workspaceRoot)
  const paths = buildPaths(root, relayTemplateDir)
  await fs.mkdir(paths.logDir, { recursive: true })
  await fs.mkdir(paths.packagesDir, { recursive: true })
  let cleaned = false
  return {
    paths,
    root,
    async cleanup(): Promise<void> {
      if (cleaned) return
      cleaned = true
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }
}
