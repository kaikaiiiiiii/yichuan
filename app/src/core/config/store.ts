/**
 * `config.json` persistence (IMPLEMENTATION.md §2; BUILD.md M1).
 *
 * Responsibilities:
 *  - load the file (missing → write defaults, corrupt → defaults + `*.bad`),
 *  - merge unknown/older fields onto current defaults so an upgrade does not
 *    lose settings and a downgrade does not crash,
 *  - run the schema check (only schema 1 exists today; a future migration hook
 *    belongs in `migrate` below),
 *  - validate the few values the rest of the app divides/indexes by, and
 *  - save atomically.
 */

import { CONFIG_SCHEMA, PERMISSION_ITEMS } from '../types'
import type { AppConfig, GithubAccount, PermissionItem, PermissionState, RelayConfig } from '../types'
import { YichuanError } from '../errors'
import type { Clock } from '../ports'
import { readJsonStrict, writeJsonAtomic } from '../util/json'
import { defaultConfig } from './defaults'
import { createAccountId, LEGACY_ACCOUNT_ID } from '../credentials/accountId'
import { BUILTIN_OD_CLIENT_ID } from './builtin'

/** Deep partial where arrays are replaced wholesale (not merged by index). */
export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T

export interface ConfigStore {
  /** Read (or create) the config file and return it. */
  load(): Promise<AppConfig>
  /** Last loaded/current value (defaults before `load()` finishes). */
  get(): AppConfig
  /** Validate + persist + make current. */
  save(next: AppConfig): Promise<void>
  /** Deep-merge a patch (arrays replaced), validate, persist, return the new config. */
  update(patch: DeepPartial<AppConfig>): Promise<AppConfig>
  /** Absolute path of `config.json`. */
  readonly file: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Merge a persisted value onto defaults: objects recurse, arrays replace. */
function mergeConfig<T>(base: T, incoming: unknown): T {
  if (incoming === undefined || incoming === null) return base
  if (Array.isArray(base)) return Array.isArray(incoming) ? (incoming as unknown as T) : base
  if (isPlainObject(base) && isPlainObject(incoming)) {
    const merged: Record<string, unknown> = { ...base }
    for (const [key, value] of Object.entries(incoming)) {
      if (value === undefined) continue
      const current = (base as Record<string, unknown>)[key]
      merged[key] = isPlainObject(current) || Array.isArray(current) ? mergeConfig(current, value) : value
    }
    return merged as T
  }
  return incoming as T
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/** Normalise the persisted permission rows (old files may be missing items). */
function normalizePermissions(value: unknown): PermissionState[] {
  const byItem = new Map<PermissionItem, PermissionState>()
  if (Array.isArray(value)) {
    for (const raw of value) {
      if (!isPlainObject(raw)) continue
      const item = raw.item
      if (typeof item !== 'string' || !(PERMISSION_ITEMS as readonly string[]).includes(item)) continue
      byItem.set(item as PermissionItem, {
        item: item as PermissionItem,
        covered: raw.covered === true,
        checkedAt: typeof raw.checkedAt === 'number' ? raw.checkedAt : null,
        detail: typeof raw.detail === 'string' ? raw.detail : null
      })
    }
  }
  return PERMISSION_ITEMS.map(
    (item): PermissionState => byItem.get(item) ?? { item, covered: false, checkedAt: null, detail: null }
  )
}

/**
 * D99: the workspace used to be a single `root`. Normalise both shapes to
 * `roots: string[]`; an old `root` becomes the first entry. Paths are kept
 * verbatim (validated later, since a missing drive must not be an error).
 */
function migrateWorkspace(raw: Record<string, unknown>): unknown {
  const workspace = isPlainObject(raw.workspace) ? raw.workspace : null
  if (workspace === null || Array.isArray(workspace.roots)) return raw
  const roots: string[] = []
  const legacyRoot = workspace.root
  if (typeof legacyRoot === 'string' && legacyRoot.trim().length > 0) roots.push(legacyRoot)
  return { ...raw, workspace: { roots } }
}

/**
 * Schema migration hook. Only schema 1 is supported today; when the shape
 * changes, add `if (schema === 1) { ...; schema = 2 }` steps here instead of
 * scattering version checks through the loaders.
 */
function migrate(raw: unknown): AppConfig {
  if (!isPlainObject(raw)) {
    throw new YichuanError('invalid_request', '配置文件格式不正确，无法读取。', {
      detail: 'config.json is not an object'
    })
  }
  const schema = raw.schema
  if (schema !== undefined && typeof schema !== 'number') {
    throw new YichuanError('invalid_request', '配置文件版本字段不正确。', { detail: `schema: ${String(schema)}` })
  }
  if (typeof schema === 'number' && schema !== CONFIG_SCHEMA) {
    throw new YichuanError('unsupported', `配置文件版本 ${schema} 不受支持。`, {
      action: 'none',
      detail: `expected schema ${CONFIG_SCHEMA}; refusing to rewrite a newer config`
    })
  }
  const legacy = migrateSingleAccountToAccounts(raw)
  const normalised = migrateWorkspace(legacy as Record<string, unknown>)
  const merged = mergeConfig(defaultConfig(), normalised)
  merged.schema = CONFIG_SCHEMA
  // D74: the app-level transport setting was removed; always start from relay
  // (with automatic git fallback) and keep only per-object choices.
  delete (merged as unknown as Record<string, unknown>).transport
  merged.github.accounts = merged.github.accounts.map((account) => normalizeAccount(account))
  if (merged.github.accounts.length === 0) merged.github.activeAccountId = null
  else if (!merged.github.accounts.some((account) => account.id === merged.github.activeAccountId)) {
    merged.github.activeAccountId = merged.github.accounts[0]?.id ?? null
  }
  // D15/P16: the shared app id is hard-coded in the build, not a user setting.
  // Always overwrite whatever an older config or a hand edit put here.
  merged.onedrive.clientId = BUILTIN_OD_CLIENT_ID
  return merged
}

/**
 * v1 (single account) → v2 (accounts, D66). The old file kept `github.user`,
 * `github.permissions`, `github.repoCache` and a top-level `relay`; they become
 * account #1. Kept pure so the loader and the tests share one path.
 */
function migrateSingleAccountToAccounts(raw: Record<string, unknown>): unknown {
  const github = isPlainObject(raw.github) ? raw.github : null
  if (github === null || Array.isArray(github.accounts)) return raw
  const hadUser = isPlainObject(github.user) || isPlainObject(raw.relay)
  if (!hadUser) return raw
  const account = {
    id: LEGACY_ACCOUNT_ID,
    label: '',
    user: github.user ?? null,
    permissions: github.permissions ?? [],
    autoRefreshRepos: github.autoRefreshRepos ?? false,
    repoCache: github.repoCache ?? null,
    relay: raw.relay ?? {},
    lastCheckedAt: null
  }
  const next: Record<string, unknown> = { ...raw, github: { ...github, accounts: [account], activeAccountId: LEGACY_ACCOUNT_ID } }
  delete next.relay
  delete (next.github as Record<string, unknown>).user
  delete (next.github as Record<string, unknown>).permissions
  delete (next.github as Record<string, unknown>).repoCache
  delete (next.github as Record<string, unknown>).autoRefreshRepos
  return next
}

function normalizeAccount(value: unknown): GithubAccount {
  const account = isPlainObject(value) ? value : {}
  const raw = account as Record<string, unknown>
  const relay = isPlainObject(raw.relay) ? (raw.relay as Record<string, unknown>) : {}
  return {
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : createAccountId(),
    label: typeof raw.label === 'string' ? raw.label : '',
    user: (raw.user as GithubAccount['user']) ?? null,
    permissions: normalizePermissions(raw.permissions),
    autoRefreshRepos: raw.autoRefreshRepos === true,
    repoCache: (raw.repoCache as GithubAccount['repoCache']) ?? null,
    relay: {
      branch: typeof relay.branch === 'string' && relay.branch.trim().length > 0 ? relay.branch : 'main',
      visibility: relay.visibility === 'private' ? 'private' : 'public',
      version: typeof relay.version === 'number' ? relay.version : null,
      schema: typeof relay.schema === 'number' ? relay.schema : null,
      deployedAt: typeof relay.deployedAt === 'number' ? relay.deployedAt : null,
      deployedCommit: typeof relay.deployedCommit === 'string' ? relay.deployedCommit : null,
      lastSelfCheck: (relay.lastSelfCheck as RelayConfig['lastSelfCheck']) ?? null
    },
    lastCheckedAt: typeof raw.lastCheckedAt === 'number' ? raw.lastCheckedAt : null
  }
}

/** Validate the values the kernel relies on; throws `invalid_request`. */
export function validateConfig(config: AppConfig): void {
  const fail = (detail: string): never => {
    throw new YichuanError('invalid_request', '配置项不合法，请检查设置。', { detail })
  }
  if (config.schema !== CONFIG_SCHEMA) fail(`schema must be ${CONFIG_SCHEMA}`)
  if (typeof config.github.apiBase !== 'string' || config.github.apiBase.trim().length === 0) {
    fail('github.apiBase 不能为空')
  }
  if (typeof config.onedrive.tenant !== 'string' || config.onedrive.tenant.trim().length === 0) {
    fail('onedrive.tenant 不能为空')
  }
  if (typeof config.onedrive.graphBase !== 'string' || config.onedrive.graphBase.trim().length === 0) {
    fail('onedrive.graphBase 不能为空')
  }
  if (typeof config.onedrive.loginBase !== 'string' || config.onedrive.loginBase.trim().length === 0) {
    fail('onedrive.loginBase 不能为空')
  }
  // D66: relay state (and PATs) live per account, so validate every account.
  const seen = new Set<string>()
  for (const account of config.github.accounts) {
    if (typeof account.id !== 'string' || account.id.length === 0) fail('账号 id 不能为空')
    if (seen.has(account.id)) fail(`账号 id 重复：${account.id}`)
    seen.add(account.id)
    if (typeof account.label !== 'string') fail('账号名称必须是字符串')
    if (typeof account.relay.branch !== 'string' || account.relay.branch.trim().length === 0) {
      fail('relay.branch 不能为空')
    }
    if (account.relay.visibility !== 'public' && account.relay.visibility !== 'private') {
      fail('relay.visibility 只能是 public 或 private')
    }
  }
  if (config.github.activeAccountId !== null && !seen.has(config.github.activeAccountId)) {
    fail('activeAccountId 指向不存在的账号')
  }
  if (!Array.isArray(config.workspace.roots)) fail('workspace.roots 必须是数组')
  for (const root of config.workspace.roots) {
    if (typeof root !== 'string' || root.trim().length === 0) fail('workspace.roots 只能包含非空字符串')
  }
  if (config.proxy === null || typeof config.proxy !== 'object') fail('proxy 缺失')
  if (config.proxy.mode !== 'system' && config.proxy.mode !== 'manual' && config.proxy.mode !== 'direct') {
    fail('proxy.mode 不合法')
  }
  if (typeof config.proxy.host !== 'string') fail('proxy.host 必须是字符串')
  if (!Number.isInteger(config.proxy.port) || config.proxy.port < 0 || config.proxy.port > 65535) {
    fail('proxy.port 必须是 0–65535 的整数')
  }
  const advanced = config.advanced
  for (const key of [
    'pollIntervalMs',
    'uploadChunkSize',
    'downloadChunkSize',
    'maxPackageBytes',
    'uploadVisibilityTimeoutMs',
    'runLookupGraceMs',
    'maxConcurrentTasks',
    'completedTaskRetention'
  ] as const) {
    if (!isPositiveInteger(advanced[key])) fail(`advanced.${key} 必须是正整数`)
  }
  if (advanced.maxConcurrentTasks > 100) fail('advanced.maxConcurrentTasks 不能超过 100')
  if (advanced.completedTaskRetention > 10000) fail('advanced.completedTaskRetention 不能超过 10000')
  if (typeof advanced.httpPort !== 'number' || !Number.isInteger(advanced.httpPort) || advanced.httpPort < 0 || advanced.httpPort > 65535) {
    fail('advanced.httpPort 必须是 0–65535 的整数')
  }
  if (advanced.uploadChunkSize % (320 * 1024) !== 0) fail('advanced.uploadChunkSize 必须是 320KiB 的整数倍')
}

export function createConfigStore(paths: { configFile: string }, clock: Clock): ConfigStore {
  const file = paths.configFile
  let current: AppConfig = defaultConfig()
  let loaded = false
  void clock

  /**
   * Serialise load/save/update. Without this, two concurrent `update()` calls
   * both merge from the same `current` and the later write wins ("lost
   * update"); `writeJsonAtomic` already serialises the file write itself, but
   * the read-merge-write cycle must be atomic too. `task` is always run through
   * this queue, and the queue swallows rejections so one failed mutation does
   * not wedge the next one (the caller still gets the original error).
   */
  let mutation: Promise<void> = Promise.resolve()
  const enqueueMutation = <T>(task: () => Promise<T>): Promise<T> => {
    const run = mutation.then(task, task)
    mutation = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  const loadUnlocked = async (): Promise<AppConfig> => {
    const raw = await readJsonStrict<unknown>(file)
    if (raw === null) {
      const fresh = defaultConfig()
      await writeJsonAtomic(file, fresh)
      current = fresh
      loaded = true
      return current
    }
    const migrated = migrate(raw)
    validateConfig(migrated)
    current = migrated
    loaded = true
    return current
  }

  const saveUnlocked = async (next: AppConfig): Promise<void> => {
    validateConfig(next)
    // D90: the remote repository cache lives in SQLite, never in config.json.
    const diskAccounts = next.github.accounts.map((account) => {
      const copy: Record<string, unknown> = { ...account }
      delete copy['repoCache']
      return copy as unknown as GithubAccount
    })
    const disk: AppConfig = {
      ...next,
      github: {
        ...next.github,
        accounts: diskAccounts
      }
    }
    await writeJsonAtomic(file, disk)
    current = next
    loaded = true
  }

  const get = (): AppConfig => current

  const load = (): Promise<AppConfig> => enqueueMutation(loadUnlocked)

  const save = (next: AppConfig): Promise<void> => enqueueMutation(() => saveUnlocked(next))

  const update = (patch: DeepPartial<AppConfig>): Promise<AppConfig> =>
    enqueueMutation(async () => {
      if (!loaded) await loadUnlocked()
      const merged = mergeConfig(current, patch)
      merged.schema = CONFIG_SCHEMA
      await saveUnlocked(merged)
      return current
    })

  return { load, get, save, update, file }
}
