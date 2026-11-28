import * as path from 'node:path'
/**
 * Internal types of the task engine (not part of the shared contracts).
 *
 * `TaskEngineDeps` is the seam the service uses to build the engine: every
 * external capability is injected, so `node --test` can drive the whole state
 * machine with fakes. Kinds (`tasks/kinds/*`) only see the subset they need.
 */

import type {
  AppConfig,
  CreateTaskRequest,
  ObjectRecord,
  SelfCheckResult,
  ServiceEvent,
  TaskPackageInfo,
  TaskRecord,
  TaskTarget
} from '../types'
import type {
  AppPaths,
  ArchiveTool,
  Clock,
  CommandRunner,
  GitPort,
  GithubApi,
  GraphClient,
  Logger,
  ObjectIndex,
  PatManager,
  ProbeService,
  RelayTemplateLoader,
  SecretStore,
  TaskStore
} from '../ports'
import type { DeepPartial } from '../config/store'

/** Structural view of `createConfigStore()` that the engine relies on. */
export interface ConfigStoreLike {
  get(): AppConfig
  save(next: AppConfig): Promise<void>
  update(patch: DeepPartial<AppConfig>): Promise<AppConfig>
  readonly file?: string
}

export interface RelayPin {
  owner: string | null
  repo: string | null
  branch: string
  version: number | null
  configured: boolean
}

/** Factories the service owns: token refresh, Graph construction, relay pin. */
export interface EngineClients {
  /** GitHub API bound to a PAT; `null` → anonymous (public repos only, D3). */
  github(pat: string | null): GithubApi
  /** Graph client built with a fresh (refreshed) OneDrive access token. */
  graph(): Promise<GraphClient>
  /** Live OneDrive access token; refreshes and persists when needed. */
  odAccessToken(): Promise<string>
  relayPin(): RelayPin
  /** Permanent relay secret (YIC_KEY); generates/stores on first use. */
  yicKey(): Promise<string>
  templateLoader?: RelayTemplateLoader
}

export interface TaskEngineDeps {
  paths: AppPaths
  clock: Clock
  logger: Logger
  runner: CommandRunner
  archive: ArchiveTool
  git: GitPort
  configStore: ConfigStoreLike
  secretStore: SecretStore
  patManager: PatManager
  index: ObjectIndex
  taskStore: TaskStore
  /** Push engine events to the service's event bus. */
  emit(event: ServiceEvent): void
  clients: EngineClients
  /** D81: per-task account resolver; defaults to the active account. */
  clientsFor?(accountId: string | undefined): EngineClients
  /** D81: per-task PAT manager; defaults to the active account. */
  patManagerForAccount?(accountId: string | undefined): PatManager
  /** Non-terminal task ids of one object (for the `syncing` badge). */
  getActiveTaskIds?(objectId: string): string[]
  /** Called once per task when it reaches a terminal state. */
  onTaskSettled?(task: TaskRecord): void | Promise<void>
  /** F23 probe service used for the D46 "task completion = one refresh". */
  probes?: ProbeService
  /** F29 self-check result sink (doctor task); accountId = task owner. */
  selfcheckSink?(result: SelfCheckResult, accountId?: string): void | Promise<void>
  /** D59: current completed-task retention (defaults to the store constant). */
  taskHistoryLimit?(): number
  /** D93: prefer the account owning the task target when retrying. */
  accountIdForTarget?(task: TaskRecord): string | undefined
  /** D93: resolve the account owning an object's remote for probe. */
  probeAccountId?(object: ObjectRecord): string | undefined
  /** Defaults to `APP_VERSION`; injectable for tests. */
  appVersion?: string
}

/**
 * Extra, non-contract task options the engine persists for itself. The shared
 * `TaskOptions` type has no slot for a clone/export destination, so the engine
 * stores it under a widened structural type (JSON-compatible, ignored by other
 * layers).
 */
export interface EngineTaskOptions {
  force?: boolean
  mode?: 'mirror' | 'overlay'
  message?: string
  createdAt?: string
  refs?: string[]
  /** F15/F21: absolute destination directory for a fetch/clone/export task. */
  destination?: string
  /** F15: true when the engine created the clone placeholder directory. */
  createdPlaceholder?: boolean
  /** D68: absolute https URL for a download task. */
  url?: string
  /** D70: local branch a fetched remote branch should be merged into. */
  mergeInto?: string
  /** D70: local ref to package when a branch maps to a differently-named remote branch. */
  localRef?: string
}

/** Context handed to kind implementations. */
export interface KindContext {
  deps: TaskEngineDeps
  clock: Clock
  logger: Logger
  appVersion: string
  /** Resolved for the task's account; falls back to the active account. */
  clients?: EngineClients
  patManager?: PatManager
  accountId?: string
}

/** An outcome that ends a task without ever dispatching a run (D55 precheck). */
export interface ImmediateOutcome {
  state: 'done' | 'failed' | 'invalid'
  error?: TaskRecord['error']
  note?: string | null
  bases?: Record<string, string>
  applied?: TaskRecord['applied']
  objectPatch?: Partial<ObjectRecord>
}

/** Everything a kind produces before upload/dispatch. */
export interface TaskPlan {
  /** Null only when `outcome` short-circuits before dispatch (D55). */
  manifest: import('../protocol').TaskManifest | null
  /** Uplink only: absolute path of the packed tar. */
  packagePath: string | null
  /** Uplink only: size + fingerprint of the packed tar. */
  packageInfo?: TaskPackageInfo | null
  odIn: string | null
  odOut: string | null
  base: string | null
  targetSha: string | null
  patch?: Partial<TaskRecord>
  outcome?: ImmediateOutcome
}

/** A downloaded + extracted downlink result package. */
export interface ResultPackage {
  outPath: string
  packageDir: string
  resultDir: string
  status: import('../protocol').RelayStatus | null
}

/** Result of applying a downlink result to the local world. */
export interface ApplyOutcome {
  state: 'done' | 'failed' | 'invalid'
  error?: TaskRecord['error']
  bases?: Record<string, string>
  applied?: TaskRecord['applied']
  objectPatch?: Partial<ObjectRecord>
  /** Clone: the object record to register after a successful checkout (D27). */
  newObject?: ObjectRecord
  note?: string | null
  targetSha?: string | null
}

/** Extract the target the request asks for; kinds use it to build manifests. */
export type CreateRequest = CreateTaskRequest
export type { TaskTarget }

/** Package dir of one task: `paths.packagesDir/<txn>/` (IMPLEMENTATION.md §2). */
export function packageDirOf(deps: TaskEngineDeps, txn: string): string {
  return path.join(deps.paths.packagesDir, txn)
}

/** Local tar file for an uplink package: `paths.packagesDir/<txn>.tar`. */
export function packageFileOf(deps: TaskEngineDeps, txn: string): string {
  return path.join(deps.paths.packagesDir, `${txn}.tar`)
}

