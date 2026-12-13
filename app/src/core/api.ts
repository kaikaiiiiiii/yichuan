/**
 * The service facade.
 *
 * `YichuanService` is the single state owner (BUILD.md §1): the Electron main
 * process constructs exactly one instance, IPC handlers and the local HTTP
 * API both call it, the renderer only ever sees snapshots + events. Nothing in
 * this interface touches Electron, which keeps it usable from `node --test`.
 */

import type {
  AccountView,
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
  RelayDeployJob,
  RelaySelfCheckJob,
  RelaySummary,
  RemoteView,
  ScanCandidate,
  WorkspaceRefreshResult,
  ServiceEvent,
  SettingsPatch,
  TaskRecord
} from './types'

export type { AccountView } from './types'

/** Full editable settings (no secrets; values only). */
export interface SettingsView {
  github: { apiBase: string; user: string | null; autoRefreshRepos: boolean }
  onedrive: { tenant: string; account: string | null; authorizedAt: number | null }
  /** D109: API proxy setting (git push/pull never uses it). */
  proxy: import('./types').ProxyConfig
  relay: {
    owner: string | null
    repo: string | null
    branch: string
    visibility: 'public' | 'private'
    repoUrl: string | null
  }
  workspace: { roots: string[]; validRoots: string[] }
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

/** Outcome of a multi-path drop (D72): duplicates are skipped, not reported. */
export interface AddDroppedResult {
  added: string[]
  duplicates: string[]
  failed: Array<{ path: string; message: string }>
}

export interface PublishDirectoryRequest {
  /** Remote URL written to `.yic/publish` (preferred form). */
  remote?: string
  owner?: string
  repo?: string
  ref?: string
  mode?: 'mirror' | 'overlay'
  createIfMissing?: boolean
  /** Only used when a new repository is created; defaults to private. */
  visibility?: 'public' | 'private'
  /** D81: account that owns the target repository / supplies credentials. */
  accountId?: string
  /** D81: batch grouping metadata, carried into the snapshot task. */
  batchId?: string
  batchLabel?: string
}

export interface PublishDirectoryResult {
  task: TaskRecord
  object: ObjectRecord
}

/** D81: one item of a multi-select batch operation. */
export interface BatchItemResult {
  /** Stable object id or `owner/repo` key used by the UI. */
  key: string
  name: string
  state: 'queued' | 'skipped' | 'failed'
  taskIds: string[]
  reason?: string
}

export interface BatchOperationResult {
  batchId: string
  items: BatchItemResult[]
}

export interface BatchRepoTarget {
  owner: string
  name: string
  defaultBranch?: string | null
}

export interface BatchPublishRequest {
  accountId: string
  /** Remote branch name (short form). */
  branch: string
}

/** D82: result of checking every registered local path. */
export interface PruneMissingObjectsResult {
  removed: Array<{ id: string; name: string; path: string }>
  /** Existing paths that could not be inspected (permissions, IO errors). */
  failed: Array<{ id: string; name: string; path: string; message: string }>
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
  /** Fetch every remote branch in one task (context menu → 克隆所有分支). */
  allBranches?: boolean
  /** D76: fetch exactly these remote refs (multi-select clone). */
  refs?: string[]
  /** D76: files-only pull into a new publish directory. */
  filesOnly?: boolean
  /** D81: batch metadata / account override. */
  accountId?: string
  batchId?: string
  batchLabel?: string
}

/** One branch of a GitHub repo, for the "查看远程所有分支" panel. */
export type RemoteBranchView = import('./types').GithubBranch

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

export interface YichuanService {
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

  /** Cached avatars as data URLs, keyed by account id (D68). */
  listAvatars(): Promise<Record<string, string>>

  // --- GitHub accounts (D66) ------------------------------------------------
  listAccounts(): Promise<AccountView[]>
  addAccount(label?: string): Promise<AccountView[]>
  renameAccount(id: string, label: string): Promise<AccountView[]>
  switchAccount(id: string): Promise<AccountView[]>
  removeAccount(id: string): Promise<AccountView[]>
  /** F02: OAuth loopback flow; resolves when the browser redirect completes. */
  authorizeOnedrive(): Promise<OnedriveAuthResult>
  signOutOnedrive(): Promise<void>
  getQuota(): Promise<{ used: number; total: number; remaining: number } | null>

  // --- relay (F05–F07) ---------------------------------------------------
  /** D85: start a background deployment; returns immediately with the job. */
  startRelayDeploy(): Promise<RelayDeployJob>
  relayStatus(refresh?: boolean): Promise<RelaySummary>
  /** D91: start a background self-check for an account (default: active). */
  runSelfCheck(accountId?: string): Promise<RelaySelfCheckJob>

  // --- objects / index (F09–F14) ----------------------------------------
  listObjects(): Promise<ObjectRecord[]>
  addRepo(request: AddRepoRequest): Promise<ObjectRecord>
  /** Add a path: `.git` present → repo object, otherwise a plain directory. */
  addDirectory(request: AddDirectoryRequest): Promise<ObjectRecord>
  /** D88: clear the persisted 「新增」 badge after the user opens the card. */
  markObjectSeen(id: string): Promise<ObjectRecord>
  /** Register several dropped paths at once; already-known ones are skipped. */
  addDropped(paths: string[]): Promise<AddDroppedResult>
  /** D74: inherit follows the global transport. */
  setObjectAccount(id: string, accountId: string): Promise<ObjectRecord>
  setObjectTransport(id: string, transport: import('./types').ObjectTransport): Promise<ObjectRecord>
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
  /** D82: remove index entries whose local path no longer exists. */
  pruneMissingObjects(): Promise<PruneMissingObjectsResult>
  scanWorkspace(): Promise<ScanCandidate[]>
  /** D104: the automatic light scan (readdir only; new dirs get a deep scan). */
  scanWorkspaceLightly(): Promise<{ added: number; missing: number }>
  /** D104: manual refresh = deep scan of one workspace (or 其他 existence check). */
  refreshWorkspace(root: string | null): Promise<WorkspaceRefreshResult>
  /** D99: replace the workspace directory list (missing paths are tolerated). */
  setWorkspace(roots: string[]): Promise<void>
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
  /** D76: pull one branch's files into a new publish directory. */
  pullFilesToLocal(request: {
    owner: string
    repo: string
    ref: string
    destination: string
    accountId?: string
    batchId?: string
    batchLabel?: string
  }): Promise<ObjectRecord>
  /** Branches of a GitHub repo (read through the active account's PAT). */
  listRemoteBranches(owner: string, repo: string): Promise<RemoteBranchView[]>
  /** D84: force-refresh remote branches and persist them into the account cache. */
  refreshRemoteBranches(owner: string, repo: string): Promise<RemoteBranchView[]>
  retryTask(id: string): Promise<TaskRecord>
  /** D89: cancel a queued draft task (only before the engine starts it). */
  cancelTask(id: string): Promise<TaskRecord>
  /** D89: cancel every queued draft task. */
  cancelDraftTasks(): Promise<TaskRecord[]>
  /** D59: delete completed task history; returns the number removed. */
  clearCompletedTasks(): Promise<number>
  getTask(id: string): Promise<TaskRecord | null>
  listTasks(filter?: TaskListFilter): Promise<TaskRecord[]>
  /** Reconcile every unfinished task now (startup / manual refresh). */
  refresh(): Promise<void>
  /** F22: probe, then fetch+pull, then push, ref by ref (D40/D47/D55). */
  syncObject(id: string, options?: { all?: boolean; refs?: string[]; batchId?: string; batchLabel?: string }): Promise<TaskRecord[]>
  /** D81: batch sync selected local repos (current or all mapped branches). */
  batchSyncObjects(ids: string[], all: boolean): Promise<BatchOperationResult>
  /** D81: batch publish selected local dirs to `<account>/<dirname>/<branch>`. */
  batchPublishObjects(ids: string[], request: BatchPublishRequest): Promise<BatchOperationResult>
  /** D81: batch git clone selected remote repos under a destination root. */
  batchCloneRepos(repos: BatchRepoTarget[], destinationRoot: string): Promise<BatchOperationResult>
  /** D81: batch export selected remote branch files as publish directories. */
  batchDownloadRepos(
    repos: BatchRepoTarget[],
    destinationRoot: string,
    branch?: string
  ): Promise<BatchOperationResult>

  // --- remote management (F31/F32) --------------------------------------
  deleteRemoteRepo(owner: string, repo: string): Promise<void>
  deleteRemoteBranch(objectId: string, ref: string): Promise<void>

  // --- diagnostics (F28–F30) --------------------------------------------
  runDoctor(): Promise<DoctorReport>
  exportLogs(): Promise<ExportLogsResult>
  /** F28: space reclaim — unconditional AppFolder wipe (D56). */
  clearAppFolder(): Promise<{ removed: number }>
}
