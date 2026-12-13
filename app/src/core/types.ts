/**
 * Domain types shared by every layer.
 *
 * This module is intentionally **pure**: no `node:` imports, no Electron, no
 * runtime side effects. It is imported by the main process, the service core
 * and (type-only) the renderer, so that "what a task is" cannot drift between
 * the three.
 *
 * Vocabulary follows the design documents:
 *  - TASK_STATES  → DESIGN.md §5.1 (状态是派生的)
 *  - SyncBadge    → GUI.md §8 状态词汇表 (six words, no new ones)
 *  - ErrorClass   → OPERATIONS.md §7 + APP-only additions (below)
 */

export const APP_VERSION = '0.1.0'

/** On-disk schemas. Bump + add a migration when a persisted shape changes. */
export const CONFIG_SCHEMA = 1
export const INDEX_SCHEMA = 2
export const TASKS_SCHEMA = 1
export const LOG_SCHEMA = 1
export const SERVICE_SCHEMA = 1

// ---------------------------------------------------------------------------
// Objects (local index) — DESIGN.md §4.5, DECISIONS D27–D29/D34
// ---------------------------------------------------------------------------

export type ObjectKind = 'repo' | 'dir'

export type CredentialMode = 'account' | 'anonymous'

/** `owner/repo` plus the canonical HTTPS url derived from it (D37). */
export interface RemoteInfo {
  owner: string
  repo: string
  url: string
}

/** One row from `git remote -v`; GitHub URLs are resolved for cross-linking. */
export interface RemoteView {
  name: string
  url: string
  githubFullName: string | null
}

/** Publish target for a plain directory object (D18 second usage). */
export interface PublishTarget extends RemoteInfo {
  ref: string
}

/**
 * Result of one "probe" (D41 / D46). Probes never transfer objects; they only
 * read refs and (when local objects allow it) count commits.
 */
export type SyncRelation = 'equal' | 'ahead' | 'behind' | 'diverged' | 'unknown'

/** GUI.md §8 — exactly six badge words. `syncing` is derived from live tasks. */
export type SyncBadge = 'equal' | 'ahead' | 'remote_update' | 'diverged' | 'unknown' | 'syncing'

export interface BranchStatus {
  /** Full ref, e.g. `refs/heads/main`. */
  ref: string
  name: string
  /** Local tip, when the object is a git repo and the branch exists. */
  localSha: string | null
  /** Remote tip, when the probe succeeded. */
  remoteSha: string | null
  relation: SyncRelation
  /** Number of commits the local branch is ahead, when computable. */
  ahead: number | null
  /** True when the remote has commits the local side has never fetched. */
  hasRemoteUpdate: boolean
  isCurrent: boolean
  /** Remote branch exists but no local branch does (probe still reports it). */
  remoteOnly: boolean
  /** Local branch exists but the remote branch does not. */
  localOnly: boolean
  /**
   * Explicit local→remote mapping (branch.<name>.remote + .merge, D70).
   * Remote branch name when the branch is tracked, null when it is not. Only
   * tracked branches take part in a sync.
   */
  upstream: string | null
  /** Name of the git remote the upstream lives on (e.g. origin / github). */
  upstreamRemote?: string | null
}

export interface ProbeResult {
  at: number
  ok: boolean
  error: string | null
  /** Every branch the probe saw; `unknown` when the probe failed. */
  branches: BranchStatus[]
}

/**
 * Runtime view of one managed directory. Most fields are recomputed from the
 * directory itself: `kind` from a direct `.git` marker, `remote`/`remotes`/
 * `currentBranch` from git, `name` from the basename, and `target` from
 * `.yic/publish`. Only `id`, `path`, `transport` (APP behavior setting),
 * `bases`/`lastProbe` (APP cache) and timestamps are owned by the APP.
 */
export interface ObjectRecord {
  id: string
  kind: ObjectKind
  /** Display name, always the directory basename (D78). */
  name: string
  /** Absolute local path. */
  path: string
  /** Origin remote of a git repo; derived from git, never persisted. */
  remote: RemoteInfo | null
  /**
   * Number of git remotes seen at the last inspection (repos only).
   * Derived from git, never persisted.
   */
  remoteCount?: number
  /** Cached `git remote -v` rows; refreshed from git, never persisted. */
  remotes?: RemoteView[]
  /** Publish destination + branch, read from/written to `.yic/publish`. */
  target: PublishTarget | null
  /**
   * Last known remote SHA per full ref (`refs/heads/main` → sha).
   * This is the "基点" of DESIGN.md §4.5 and D49: yichuan's own memory of the
   * remote, updated by probe / fetch / successful push. It is NOT the git
   * remote-tracking refs (those are written by `git fetch <bundle>`).
   */
  bases: Record<string, string>
  /** Current branch name at last inspection (git repos only). */
  currentBranch: string | null
  /** D74: inherit (default) follows the global transport setting. */
  transport?: ObjectTransport
  /** D94: explicit relay/credential account for this object; absent = owner default. */
  accountId?: string
  addedAt: number
  lastActivityAt: number
  /** D88: auto-scan added this object and the user has not opened it yet. */
  isNew?: boolean
  lastProbe: ProbeResult | null
  credentialMode: CredentialMode
  /** Dedupe key, e.g. the normalized remote url. */
  remoteKey: string | null
}

export interface ScanCandidate {
  path: string
  name: string
  /** D87: what the first-level directory would be registered as. */
  kind: 'repo' | 'publish' | 'plain'
  currentBranch: string | null
  remote: RemoteInfo | null
  /** True when the path is already registered (by path). */
  alreadyKnown: boolean
  /** Reason the candidate was skipped; currently always null for first-level entries. */
  skippedReason: string | null
}

// ---------------------------------------------------------------------------
// Tasks — DESIGN.md §4.1/§4.3, §5.1; GUI.md §5
// ---------------------------------------------------------------------------

/** Relay kinds (OPERATIONS.md §4) plus `doctor`, the self-check kind. */
export const RELAY_KINDS = ['push', 'fetch', 'snapshot', 'export', 'doctor', 'download'] as const
export type RelayKind = (typeof RELAY_KINDS)[number]

export type TaskDirection = 'uplink' | 'downlink'

/**
 * Derived task state. DESIGN.md §5.1:
 * 草稿 → 打包 → 上传 → 已派发 → 在飞 → 已结束 → 已应用 → 完成
 *                                    ↘ 跑败   ↘ 失效
 * `finished` means the run is over; uplink ends there and is reconciled
 * against the remote ref (D32/D60).
 */
export const TASK_STATES = [
  'draft',
  'packing',
  'uploading',
  'uploaded',
  'dispatching',
  'dispatched',
  'in_flight',
  'finished',
  'applying',
  'done',
  'failed',
  'invalid',
  'skipped',
  'cancelled'
] as const
export type TaskState = (typeof TASK_STATES)[number]

/** Coarse phase shown by every long-running operation (GUI.md §0). */
export const TASK_PHASES = ['prepare', 'upload', 'dispatch', 'queued', 'running', 'download', 'apply', 'cleanup'] as const
export type TaskPhase = (typeof TASK_PHASES)[number]

/**
 * Error taxonomy. The first nine are OPERATIONS.md §7 and may arrive in a result
 * package. The rest are APP-side classes (probe, local git, configuration).
 */
export const ERROR_CLASSES = [
  // relay-reported (OPERATIONS.md §7)
  'auth',
  'target_not_found',
  'non_fast_forward',
  'package_corrupt',
  'od_error',
  'unsupported_schema',
  'unsupported_kind',
  'timeout',
  'internal',
  // app-only
  'network',
  'not_configured',
  'invalid_request',
  'quota_exceeded',
  'ref_not_found',
  'diverged',
  'merge_conflict',
  'local_git',
  'unsupported'
] as const
export type ErrorClass = (typeof ERROR_CLASSES)[number]

/** What the user can do about it (FUNCTIONS.md "失败时" column). */
export const ERROR_ACTIONS = [
  'none',
  'retry',
  'pull_first',
  'reauthorize',
  'check_target',
  'open_settings',
  'deploy_relay',
  'clear_quota',
  'export_logs',
  'fix_workspace',
  'fix_local_repo'
] as const
export type ErrorAction = (typeof ERROR_ACTIONS)[number]

export interface TaskError {
  class: ErrorClass
  message: string
  action: ErrorAction
  /** Extra, non-secret diagnostic text (never credentials). */
  detail?: string
}

export interface TaskTarget extends RemoteInfo {
  /** Full ref, e.g. `refs/heads/main`. */
  ref: string
}

export interface TaskPackageInfo {
  /** Absolute local path of the packed file. */
  path: string
  size: number
  sha256: string
}

export interface TaskOptions {
  force?: boolean
  /** For snapshot tasks. */
  mode?: 'mirror' | 'overlay'
  message?: string
  createdAt?: string
  /** Extra branches for multi-ref orchestration. */
  refs?: string[]
  /** F15/F21: absolute destination directory for fetch/clone/export. */
  destination?: string
  /** F15: true when the engine created the clone placeholder directory. */
  createdPlaceholder?: boolean
  /** D68: absolute https URL for a download task. */
  url?: string
  /** D70: local branch a fetched remote branch should be merged into. */
  mergeInto?: string
  /** D70: local ref to package for a differently-named mapping. */
  localRef?: string
}

export interface TaskProgress {
  uploadedBytes?: number
  totalBytes?: number
  downloadedBytes?: number
  /** e.g. "run #1234 排队中", set by the reconciler for display. */
  note?: string
}

export interface TaskRecord {
  /** Task identity: sortable, human readable, globally unique (D31). */
  id: string
  kind: RelayKind
  /** D74: git means the task ran a local git command, not the relay. */
  transport: TransportMode
  direction: TaskDirection
  objectId: string | null
  objectName: string
  target: TaskTarget | null
  base: string | null
  /** Expected resulting remote SHA for uplink tasks (the locally known HEAD). */
  targetSha: string | null
  state: TaskState
  phase: TaskPhase
  createdAt: number
  updatedAt: number
  dispatchedAt: number | null
  finishedAt: number | null
  /** Only for uplink tasks: everything else is derived from run + remote ref. */
  runId: number | null
  runUrl: string | null
  runStatus: string | null
  runConclusion: string | null
  /** Package written by the APP (uplink only). */
  package: TaskPackageInfo | null
  od: { in: string | null; out: string | null }
  options: TaskOptions
  author: { name: string; email: string } | null
  progress: TaskProgress
  error: TaskError | null
  attempts: number
  lastCheckedAt: number | null
  applied: { branch: string | null; merge: 'fast_forward' | 'merge' | 'none'; conflict: boolean } | null
  /** D81: which account's PAT/relay executes this task. */
  accountId?: string
  /** D81: batch operation grouping, when the task came from multi-select. */
  batchId?: string
  batchLabel?: string
}

/** A task creation request (as sent by GUI / HTTP). */
export interface CreateTaskRequest {
  kind: RelayKind
  objectId?: string
  /** Explicit target instead of an indexed object (e.g. clone / publish). */
  target?: { url: string; ref: string }
  ref?: string
  /** Extra refs for `--all` style orchestration (D40/D47). */
  refs?: string[]
  mode?: 'mirror' | 'overlay'
  message?: string
  force?: boolean
  /** Display name when no object is involved (clone). */
  label?: string
  /** F15: absolute destination directory for a fetch task that creates a repo. */
  destination?: string
  /** D68: absolute https URL for a download task. */
  url?: string
  /** D70: local branch a fetched remote branch should be merged into. */
  mergeInto?: string
  /** D70: local ref to package for a differently-named mapping. */
  localRef?: string
  /** D74: transport chosen for this task. */
  transport?: TransportMode
  /** D81: account whose credentials/relay execute this task. */
  accountId?: string
  /** D81: batch grouping metadata. */
  batchId?: string
  batchLabel?: string
}

// ---------------------------------------------------------------------------
// GitHub — DECISIONS D11/D35/D37/D43/D45/D53
// ---------------------------------------------------------------------------

export interface GithubUser {
  login: string
  id: number
  name: string | null
  avatarUrl: string | null
}

export interface GithubBranch {
  /** Short name, e.g. `main`. */
  name: string
  /** Full ref, e.g. `refs/heads/main`. */
  ref: string
  sha: string
  isDefault: boolean
}

export interface GithubRepo {
  owner: string
  name: string
  fullName: string
  private: boolean
  defaultBranch: string | null
  htmlUrl: string
  cloneUrl: string
  /** Present when the API returns `permissions`. */
  permissions: { push: boolean; pull: boolean; admin: boolean } | null
  // Optional display metadata from `GET /user/repos`; older cached entries may
  // not have these fields yet.
  description?: string | null
  homepage?: string | null
  language?: string | null
  stars?: number
  forks?: number
  openIssues?: number
  /** Repository size in KiB, as returned by GitHub. */
  sizeKb?: number
  createdAt?: number | null
  updatedAt?: number | null
  pushedAt?: number | null
  topics?: string[]
  license?: string | null
  archived?: boolean
  fork?: boolean
  /** Last explicitly fetched branch list (D84); absent until expanded/refreshed. */
  branches?: GithubBranch[]
  branchesFetchedAt?: number | null
}

/** Locally cached `GET /user/repos` result; rendered without hitting GitHub. */
export interface GithubRepoCache {
  fetchedAt: number
  repos: GithubRepo[]
}

export interface GitRef {
  ref: string
  sha: string
  type: 'branch' | 'tag'
}

export type RunStatus = 'queued' | 'in_progress' | 'completed' | 'requested' | 'waiting' | 'pending' | 'unknown'
export type RunConclusion = 'success' | 'failure' | 'cancelled' | 'timed_out' | 'skipped' | 'action_required' | 'neutral' | 'startup_failure' | null

export interface WorkflowRun {
  id: number
  status: RunStatus
  conclusion: RunConclusion
  htmlUrl: string
  createdAt: number
  updatedAt: number | null
  runStartedAt: number | null
  event: string | null
  name: string | null
  displayTitle: string | null
}

export interface WorkflowJob {
  id: number
  name: string
  status: RunStatus
  conclusion: RunConclusion
  steps: Array<{ name: string; status: string; conclusion: string | null }>
}

/** Product-level permission items (D43). Stored per item, may share one PAT. */
export const PERMISSION_ITEMS = [
  'github.read',
  'repo.push',
  'repo.pull',
  'repo.create',
  'repo.delete',
  'branch.delete',
  'repo.dispatch',
  'relay.secret',
  'relay.manage'
] as const
export type PermissionItem = (typeof PERMISSION_ITEMS)[number]

export interface PermissionMeta {
  item: PermissionItem
  /** Human label shown in settings. */
  label: string
  /** What this item is needed for. */
  purpose: string
  /** GitHub fine-grained / classic permission hint. */
  githubHint: string
  /** True when yichuan can work without it (public pull only). */
  optional: boolean
}

/**
 * Every product action maps to one GitHub permission probe (D43). The GUI shows
 * these rows in 设置 → 账号, and F01 reports a per-row 已覆盖/缺失/失效 state.
 */
export const PERMISSION_META: readonly PermissionMeta[] = [
  {
    item: 'github.read',
    label: '读取仓库与分支',
    purpose: '列出账号仓库、读取远端 ref、探测与对账',
    githubHint: 'Metadata: read；Private repositories 需选中目标仓库',
    optional: false
  },
  {
    item: 'repo.push',
    label: '推送到目标仓库',
    purpose: 'push 任务的目标仓库写凭据（也是私有库拉取的读凭据）',
    githubHint: 'Contents: write；目标仓库的读权限同样需要',
    optional: false
  },
  {
    item: 'repo.pull',
    label: '拉取私有仓库',
    purpose: '仅私有库拉取/克隆时需要；公开库匿名访问（D3）',
    githubHint: 'Contents: read',
    optional: true
  },
  {
    item: 'repo.create',
    label: '创建仓库',
    purpose: '替身部署、发布任务新建远端库',
    githubHint: 'Administration: write（或 classic PAT 的 repo scope）',
    optional: false
  },
  {
    item: 'repo.delete',
    label: '删除仓库',
    purpose: 'F31 删除远端仓库（危险区域）',
    githubHint: 'Administration: write（或 classic PAT 的 delete_repo scope）',
    optional: true
  },
  {
    item: 'branch.delete',
    label: '删除远端分支',
    purpose: 'F32 删除远端分支',
    githubHint: 'Contents: write',
    optional: true
  },
  {
    item: 'repo.dispatch',
    label: '派发任务',
    purpose: 'workflow_dispatch 与 run 状态查询',
    githubHint: 'Actions: write；run 日志需要 Actions: read',
    optional: false
  },
  {
    item: 'relay.secret',
    label: '写入替身密钥',
    purpose: '部署/升级替身时写 YIC_KEY secret',
    githubHint: 'Secrets: write（Actions secrets）',
    optional: false
  },
  {
    item: 'relay.manage',
    label: '管理替身仓库',
    purpose: '部署替身时推入 workflow 与 runner 代码',
    githubHint: 'Contents: write（替身仓库）',
    optional: false
  }
] as const

export function permissionMeta(item: PermissionItem): PermissionMeta {
  const found = PERMISSION_META.find((entry) => entry.item === item)
  if (!found) throw new Error(`unknown permission item: ${item}`)
  return found
}

export interface PermissionState {
  item: PermissionItem
  covered: boolean
  checkedAt: number | null
  detail: string | null
}

/**
 * Detail marker for rows the probe cannot verify without side effects
 * (fine-grained write scopes). The row is still backed by the default PAT; the
 * settings UI shows it as 未验证 instead of 缺失.
 */
export const PERMISSION_UNVERIFIED_DETAIL = '无法在不产生副作用的情况下验证，使用时确认权限'

/** Detail marker for a stored PAT that no longer authenticates. */
export const PERMISSION_INVALID_DETAIL = 'PAT 无效或已过期，请重新生成并录入。'

export interface PermissionReport {
  checkedAt: number
  states: PermissionState[]
  user: GithubUser | null
}

// ---------------------------------------------------------------------------
// Config — persisted at <program>/data/config.json (D90; BUILD.md §1/M1)
// ---------------------------------------------------------------------------

/**
 * One GitHub identity the user manages (F01/D66). Accounts exist so a single
 * human can hold several GitHub logins: each carries its own PATs, its own
 * `<login>/yichuan-relay` and its own remote-repo cache. Local libraries are
 * **not** scoped to an account.
 */
export interface GithubAccount {
  /** Stable local id. Never derived from the login: logins can be renamed. */
  id: string
  /** User-editable display name (sidebar row / settings tab). */
  label: string
  user: GithubUser | null
  /** Last permission probe result (D43) for this account's PATs. */
  permissions: PermissionState[]
  /** Refresh this account's cached repository list at most once per day. */
  autoRefreshRepos: boolean
  /** Last `GET /user/repos` snapshot for this account; never holds credentials. */
  repoCache: GithubRepoCache | null
  /** Relay state for this account: always `<login>/yichuan-relay` (D64). */
  relay: RelayConfig
  /** When the PATs were last probed, for the "上次检查" line. */
  lastCheckedAt: number | null
}

export interface GithubConfig {
  /** Override only for tests / GitHub Enterprise style proxies. */
  apiBase: string
  accounts: GithubAccount[]
  /** Which account the GitHub screens and remote lookups currently use. */
  activeAccountId: string | null
}

export interface OnedriveConfig {
  /**
   * Internal copy of the shared Azure app id (D15). Not user-editable: the
   * build's `BUILTIN_OD_CLIENT_ID` is always in effect, and the config store
   * overwrites this field on load so an edited config cannot change the app.
   */
  clientId: string
  tenant: string
  graphBase: string
  loginBase: string
  account: { id: string; displayName: string; email: string | null } | null
  authorizedAt: number | null
  scope: string | null
  /** Cached quota, refreshed opportunistically. */
  quota: { used: number; total: number; remaining: number; at: number } | null
}

export interface SelfCheckResult {
  at: number
  ok: boolean
  version: string | null
  schema: number | null
  message: string | null
  durationMs: number
}

export interface RelayConfig {
  branch: string
  visibility: 'public' | 'private'
  /** Injected template version (RELAY version, an integer). */
  version: number | null
  /** Highest manifest schema the deployed relay reports. */
  schema: number | null
  deployedAt: number | null
  deployedCommit: string | null
  lastSelfCheck: SelfCheckResult | null
}

export interface WorkspaceConfig {
  /** D99: absolute workspace directories; each maps to one workspace filter. */
  roots: string[]
}

export interface NotificationConfig {
  enabled: boolean
}

export interface AdvancedConfig {
  /** Reconciliation tick, ms. */
  pollIntervalMs: number
  /** Graph upload session chunk size, bytes. */
  uploadChunkSize: number
  /** Download chunk size, bytes. */
  downloadChunkSize: number
  /** Refuse to send packages above this size (GitHub 100MB file limit, OD 5GB). */
  maxPackageBytes: number
  /** How long to wait for an uploaded item to become visible before dispatch. */
  uploadVisibilityTimeoutMs: number
  /** Grace period before declaring "no run found" (D32). */
  runLookupGraceMs: number
  /** Maximum number of tasks the engine may drive at the same time (D83). */
  maxConcurrentTasks: number
  /** D59: how many completed tasks the task centre keeps; user-configurable. */
  completedTaskRetention: number
  /** Local HTTP service port; 0 = pick a free one. */
  httpPort: number
}

export interface AppConfig {
  schema: number
  github: GithubConfig
  onedrive: OnedriveConfig
  /** D109: proxy for API traffic only (git push/pull never uses it). */
  proxy: ProxyConfig
  workspace: WorkspaceConfig
  notifications: NotificationConfig
  advanced: AdvancedConfig
}

/** D109: how API requests pick a proxy. `system` follows Windows/PAC. */
export type ProxyMode = 'system' | 'manual' | 'direct'

export interface ProxyConfig {
  mode: ProxyMode
  /** Manual mode only: host or IP (no scheme). */
  host: string
  /** Manual mode only: 1–65535; 0 means "not configured". */
  port: number
}

// ---------------------------------------------------------------------------
// Credentials (D15–D17/D37/D43) — never serialized into config
// ---------------------------------------------------------------------------

export interface CredentialStatusReport {
  github: PermissionState[]
  onedrive: { authorized: boolean; account: string | null; expiresAt: number | null }
  relayKey: boolean
}

/**
 * One GitHub account as the UI sees it (D66): a sidebar row and a settings tab.
 * `label` is editable; `login` comes from the PAT probe, never from the label.
 */
export interface AccountView {
  id: string
  /** What the user typed; empty means "fall back to the login". */
  label: string
  /** Resolved display name: label → login → placeholder. */
  displayName: string
  login: string | null
  avatarUrl: string | null
  /** Cache key for the avatar; null when the account has no avatar URL. */
  avatarKey: string | null
  /** True when the relay already downloaded the avatar into the local cache. */
  avatarCached: boolean
  active: boolean
  /** At least one PAT item is stored for this account. */
  hasPat: boolean
  /** Per-item probe result, shown under the tab's title line. */
  permissions: PermissionState[]
  lastCheckedAt: number | null
  relay: RelaySummary
}

/** Keys used in the secret store. Everything GitHub is scoped by account id. */
export const SECRET_KEYS = {
  /** Legacy (single-account) prefix, read once by the migration in D66. */
  legacyPatPrefix: 'github.pat.',
  legacyRelayKey: 'relay.yicKey',
  patPrefixFor: (accountId: string): string => `github.${accountId}.pat.`,
  patFor: (accountId: string, item: PermissionItem): string => `github.${accountId}.pat.${item}`,
  relayKeyFor: (accountId: string): string => `relay.${accountId}.yicKey`,
  onedriveTokens: 'onedrive.tokens'
} as const

// ---------------------------------------------------------------------------
// Relay status (F06) & diagnostics (F29)
// ---------------------------------------------------------------------------

export interface RelaySummary {
  configured: boolean
  owner: string | null
  repo: string | null
  visibility: 'public' | 'private' | null
  version: number | null
  schema: number | null
  deployedAt: number | null
  deployedCommit: string | null
  lastSelfCheck: SelfCheckResult | null
  repoUrl: string | null
}

/** D85: progress stages for the background relay deployment. */
export const RELAY_DEPLOY_STAGES = ['prepare', 'repo', 'template', 'secret', 'selfcheck'] as const
export type RelayDeployStage = (typeof RELAY_DEPLOY_STAGES)[number]
export type RelayDeployState = 'running' | 'done' | 'failed'

/** D85: a deployment runs in the background, independent of the active account. */
export interface RelayDeployJob {
  accountId: string
  state: RelayDeployState
  stage: RelayDeployStage
  note: string
  startedAt: number
  finishedAt: number | null
  error: TaskError | null
  summary: RelaySummary | null
}

/** D91: a standalone self-check also runs in the background per account. */
export type RelaySelfCheckState = 'running' | 'done' | 'failed'

export interface RelaySelfCheckJob {
  accountId: string
  state: RelaySelfCheckState
  startedAt: number
  finishedAt: number | null
  result: SelfCheckResult | null
  error: TaskError | null
}

export interface DoctorSection {
  name: string
  ok: boolean
  detail: string
  action: ErrorAction
}

export interface DoctorReport {
  at: number
  ok: boolean
  sections: DoctorSection[]
}

// ---------------------------------------------------------------------------
// Snapshot handed to the renderer (read-only, no secret material)
// ---------------------------------------------------------------------------

export interface AppIdentity {
  version: string
  startedAt: number
  dataDir: string
  httpUrl: string | null
}

export interface ObjectView extends ObjectRecord {
  badge: SyncBadge
  activeTaskIds: string[]
  /**
   * D104: the library's directory is gone right now. Marked instead of removed
   * (D48); a light scan recomputes it.
   */
  missing: boolean
}

/** D104: outcome of a manual deep refresh (or the 其他-scope existence check). */
export interface WorkspaceRefreshResult {
  added: number
  updated: number
  missing: number
  /** D110: repositories whose local↔remote relation was probed. */
  probed: number
  /** D110: probes that failed (badge becomes 未知; the card still updates). */
  failed: number
}

export interface AppSnapshot {
  app: AppIdentity
  configured: {
    github: boolean
    onedrive: boolean
    relay: boolean
    workspace: boolean
  }
  github: {
    /** Every account, for the sidebar tree and the settings tabs (D66). */
    accounts: AccountView[]
    activeAccountId: string | null
    user: GithubUser | null
    autoRefreshRepos: boolean
    remoteRepos: GithubRepoCache | null
  }
  onedrive: { account: { id: string; displayName: string; email: string | null } | null; authorizedAt: number | null }
  relay: RelaySummary
  /** D85: all accounts' latest background deployment jobs. */
  relayDeployments: RelayDeployJob[]
  /** D91: all accounts' latest background self-check jobs. */
  relaySelfChecks: RelaySelfCheckJob[]
  /** D109: the API proxy setting (settings screen reads it from here). */
  proxy: ProxyConfig
  /**
   * D99: `roots` is what the user typed (kept even when a drive is missing so
   * a typo can be fixed); `validRoots` are the ones that exist right now and
   * drive scanning / the library workspace dropdown.
   */
  workspace: { roots: string[]; validRoots: string[] }
  notifications: { enabled: boolean }
  /** D83: max tasks the engine may drive concurrently (same object is serialized). */
  taskConcurrency: number
  /** D59: how many completed tasks the task centre keeps. */
  taskHistoryLimit: number
  objects: ObjectView[]
  tasks: TaskRecord[]
  quota: { used: number; total: number; remaining: number } | null
  credentials: CredentialStatusReport
  /** Last successful global refresh (any kind), for "上次检查 X 前" (GUI.md §0). */
  lastRefreshAt: number | null
  /** Labels of operations in flight ("发布", "探测…"). */
  busy: string[]
}

// ---------------------------------------------------------------------------
// Service events pushed to the renderer / HTTP subscribers
// ---------------------------------------------------------------------------

export type ServiceEvent =
  | { type: 'snapshot-changed'; reason: string }
  /**
   * D110: `badge` lets a card update as soon as its probe lands, without
   * rebuilding the whole snapshot. Other producers may omit it.
   */
  | { type: 'object-updated'; object: ObjectRecord; badge?: SyncBadge }
  | { type: 'task-updated'; task: TaskRecord }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string; taskId?: string }

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

export interface ODQuotaView {
  used: number
  total: number
  remaining: number
}

/** Settings that are safe to edit from the GUI (no secret material). */
export type TransportMode = 'relay' | 'git'
/** Per-repo override: inherit follows the global setting. */
export type ObjectTransport = 'inherit' | TransportMode

export interface SettingsPatch {
  workspace?: { roots: string[] }
  notifications?: { enabled: boolean }
  advanced?: Partial<AdvancedConfig>
  /** D109: API proxy; `manual` requires a host and a port. */
  proxy?: Partial<ProxyConfig>
  /** Per-account switches; applied to the active account when present. */
  github?: { apiBase?: string; autoRefreshRepos?: boolean }
}
