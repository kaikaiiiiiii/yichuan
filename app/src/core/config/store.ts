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
import type { AppConfig, PermissionItem, PermissionState } from '../types'
import { BighubError } from '../errors'
import type { Clock } from '../ports'
import { readJsonStrict, writeJsonAtomic } from '../util/json'
import { defaultConfig } from './defaults'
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
 * Schema migration hook. Only schema 1 is supported today; when the shape
 * changes, add `if (schema === 1) { ...; schema = 2 }` steps here instead of
 * scattering version checks through the loaders.
 */
function migrate(raw: unknown): AppConfig {
  if (!isPlainObject(raw)) {
    throw new BighubError('invalid_request', '配置文件格式不正确，无法读取。', {
      detail: 'config.json is not an object'
    })
  }
  const schema = raw.schema
  if (schema !== undefined && typeof schema !== 'number') {
    throw new BighubError('invalid_request', '配置文件版本字段不正确。', { detail: `schema: ${String(schema)}` })
  }
  if (typeof schema === 'number' && schema !== CONFIG_SCHEMA) {
    throw new BighubError('unsupported', `配置文件版本 ${schema} 不受支持。`, {
      action: 'none',
      detail: `expected schema ${CONFIG_SCHEMA}; refusing to rewrite a newer config`
    })
  }
  const merged = mergeConfig(defaultConfig(), raw)
  merged.schema = CONFIG_SCHEMA
  merged.github.permissions = normalizePermissions(merged.github.permissions)
  // D15: an empty client id means "use the shared app shipped with this build".
  // Files written by an earlier build had no built-in default, so upgrade them
  // in place instead of asking the user to register an Azure app.
  if (typeof merged.onedrive.clientId !== 'string' || merged.onedrive.clientId.trim().length === 0) {
    merged.onedrive.clientId = BUILTIN_OD_CLIENT_ID
  }
  return merged
}

/** Validate the values the kernel relies on; throws `invalid_request`. */
export function validateConfig(config: AppConfig): void {
  const fail = (detail: string): never => {
    throw new BighubError('invalid_request', '配置项不合法，请检查设置。', { detail })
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
  const relay = config.relay
  if (typeof relay.branch !== 'string' || relay.branch.trim().length === 0) fail('relay.branch 不能为空')
  if (relay.visibility !== 'public' && relay.visibility !== 'private') fail('relay.visibility 只能是 public 或 private')
  const advanced = config.advanced
  for (const key of [
    'pollIntervalMs',
    'uploadChunkSize',
    'downloadChunkSize',
    'maxPackageBytes',
    'uploadVisibilityTimeoutMs',
    'runLookupGraceMs'
  ] as const) {
    if (!isPositiveInteger(advanced[key])) fail(`advanced.${key} 必须是正整数`)
  }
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
    await writeJsonAtomic(file, next)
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
