/**
 * The service facade.
 *
 * `BighubService` is the single state owner (BUILD.md §1): the Electron main
 * process constructs exactly one instance, IPC handlers and the local HTTP
 * API both call it, the renderer only ever sees snapshots + events. Nothing in
 * this interface touches Electron, which keeps it usable from `node --test`.
 */

import type {
  AppSnapshot,
  BranchStatus,
  CreateTaskRequest,
  DoctorReport,
  GithubRepo,
  GithubRepoCache,
  ObjectRecord,
  PermissionItem,
  PermissionReport,
  ProbeResult,
  RelaySummary,
  RemoteView,
  ScanCandidate,
  SelfCheckResult,
  ServiceEvent,
  SettingsPatch,
  TaskRecord
} from './types'

/** Full editable settings (no secrets; values only). */
export interface SettingsView {
  github: { apiBase: string; user: string | null; autoRefreshRepos: boolean }
  onedrive: { tenant: string; account: string | null; authorizedAt: number | null }
  relay: {
    owner: string | null
    repo: string | null
    branch: string
    visibility: 'public' | 'private'
    repoUrl: string | null
  }
  workspace: { root: string | null }
  notifications: { enabled: boolean }
  advanced: import('./types').AdvancedConfig
  dataDir: string
  appVersion: string
}

export interface AddRepoRequest {
  path: string
}

export interface AddDirectoryRequest {
  path: string
}

export interface PublishDirectoryRequest {
  owner?: string
  repo?: string
  ref?: string
  mode?: 'mirror' | 'overlay'
  createIfMissing?: boolean
  /** Only used when a new repository is created; defaults to private. */
  visibility?: 'public' | 'private'
}

export interface PublishDirectoryResult {
  task: TaskRecord
  object: ObjectRecord
}

export interface AddDirRequest {
  path: string
  contributor?: string
  owner: string
  repo: string
  ref: string
}

export interface CloneRequest {
  /** Canonical https url or `owner/repo` form. */
  url: string
  /** Absolute destination directory. */
  destination: string
  ref?: string
}

export interface ProbeResponse {
  object: ObjectRecord
  probe: ProbeResult
}

export interface CredentialStatusView {
  github: PermissionReport
  onedrive: { authorized: boolean; account: string | null; expiresAt: number | null }
  relayKey: boolean
}

export interface OnedriveAuthResult {
  ok: boolean
  account: { id: string; displayName: string; email: string | null } | null
  error: string | null
  /** Present only when interactive authorization was skipped. */
  authUrl: string | null
}

export interface TaskListFilter {
  state?: 'active' | 'done' | 'failed' | 'all'
  objectId?: string
  kind?: TaskRecord['kind']
  limit?: number
}

export interface ExportLogsResult {
  path: string
  files: number
}

/** Loopback HTTP endpoint owned by the service (DESIGN §2.1 / D20). */
export interface LocalServiceInfo {
  host: '127.0.0.1'
  port: number
  token: string
  url: string
}

export interface BighubService {
  // --- lifecycle ---------------------------------------------------------
  /** Load config/index/tasks, start background reconciliation, run startup
   *  reconciliation (DECISIONS.md §4). Returns the app identity for /api/ping. */
  init(): Promise<{ version: string; startedAt: number; dataDir: string; httpUrl: string | null }>
  dispose(): Promise<void>
  snapshot(): Promise<AppSnapshot>
  subscribe(listener: (event: ServiceEvent) => void): () => void
  /** Names of long-running operations, for the "busy" indicator. */
  busy(): string[]
  /** Present once init() has bound the loopback port (D20/D25). */
  localServiceInfo(): LocalServiceInfo | null

  // --- settings & credentials (F01–F04) ---------------------------------
  settings(): Promise<SettingsView>
  updateSettings(patch: SettingsPatch): Promise<SettingsView>
  /** F01: store a PAT for the permission items it covers and probe them.
   *  When `item` is given, the PAT is recorded for that item only (D43). */
  submitPat(pat: string, item?: PermissionItem): Promise<PermissionReport>
  removePat(): Promise<void>
  credentialStatus(): Promise<CredentialStatusView>
  /** F02: OAuth loopback flow; resolves when the browser redirect completes. */
  authorizeOnedrive(): Promise<OnedriveAuthResult>
  signOutOnedrive(): Promise<void>
  getQuota(): Promise<{ used: number; total: number; remaining: number } | null>

  // --- relay (F05–F07) ---------------------------------------------------
  deployRelay(options?: { owner?: string; repo?: string; visibility?: 'public' | 'private' }): Promise<RelaySummary>
  upgradeRelay(): Promise<RelaySummary>
  relayStatus(refresh?: boolean): Promise<RelaySummary>
  runSelfCheck(): Promise<SelfCheckResult>

  // --- objects / index (F09–F14) ----------------------------------------
  listObjects(): Promise<ObjectRecord[]>
  addRepo(request: AddRepoRequest): Promise<ObjectRecord>
  /** Add a path: `.git` present → repo object, otherwise a plain directory. */
  addDirectory(request: AddDirectoryRequest): Promise<ObjectRecord>
  addDir(request: AddDirRequest): Promise<ObjectRecord>
  /** Turn a plain directory into a local git repository (git init). */
  initLocalGit(id: string): Promise<ObjectRecord>
  /** Configure a publish target (creating the GitHub repo if allowed) and enqueue snapshot. */
  publishDirectory(id: string, request: PublishDirectoryRequest): Promise<PublishDirectoryResult>
  /** List `owner/repo` candidates from the account (D27). */
  listRemoteRepos(): Promise<GithubRepo[]>
  /** Fetch `GET /user/repos` and persist the local cache used by the UI. */
  refreshRemoteRepos(): Promise<GithubRepoCache>
  /** Register a remote repository without cloning (index source D27). */
  addRemoteRepo(owner: string, repo: string, localPath?: string): Promise<ObjectRecord>
  removeObject(id: string): Promise<void>
  renameObject(id: string, name: string): Promise<ObjectRecord>
  scanWorkspace(): Promise<ScanCandidate[]>
  setWorkspace(root: string | null): Promise<void>
  /** F23: manual probe (D46); also refreshes the object's cached bases. */
  probeObject(id: string): Promise<ProbeResponse>
  /** Local-only branch view (no network); for the object detail screen. */
  inspectBranches(id: string): Promise<BranchStatus[]>
  /** Every configured git remote (for the property drawer and cross-links). */
  listObjectRemotes(id: string): Promise<RemoteView[]>

  // --- tasks (F16–F26) ---------------------------------------------------
  createTask(request: CreateTaskRequest): Promise<TaskRecord>
  /** F15: create the placeholder dir, run a full fetch task, then check out. */
  cloneRemote(request: CloneRequest): Promise<TaskRecord>
  retryTask(id: string): Promise<TaskRecord>
  getTask(id: string): Promise<TaskRecord | null>
  listTasks(filter?: TaskListFilter): Promise<TaskRecord[]>
  /** Reconcile every unfinished task now (startup / manual refresh). */
  refresh(): Promise<void>
  /** F22: probe, then fetch+pull, then push, ref by ref (D40/D47/D55). */
  syncObject(id: string, options?: { all?: boolean; refs?: string[] }): Promise<TaskRecord[]>

  // --- remote management (F31/F32) --------------------------------------
  deleteRemoteRepo(owner: string, repo: string): Promise<void>
  deleteRemoteBranch(objectId: string, ref: string): Promise<void>

  // --- diagnostics (F28–F30) --------------------------------------------
  runDoctor(): Promise<DoctorReport>
  exportLogs(): Promise<ExportLogsResult>
  /** F28: space reclaim — unconditional AppFolder wipe (D56). */
  clearAppFolder(): Promise<{ removed: number }>
}
