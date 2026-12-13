/**
 * Ports (interfaces) for everything outside the pure core.
 *
 * The service core depends only on these interfaces. The Electron main process
 * supplies the real adapters (safeStorage, node:http OAuth loopback, fetch,
 * child_process); the test harness supplies fake HTTP servers / temp dirs.
 * That is what makes the whole task engine testable without Electron and
 * without network access.
 */

import type {
  CreateTaskRequest,
  GithubRepo,
  GithubUser,
  GitRef,
  ObjectRecord,
  PermissionItem,
  ProbeResult,
  RelayKind,
  RelayDeployStage,
  RelaySummary,
  RunConclusion,
  RunStatus,
  TaskRecord,
  WorkflowJob,
  WorkflowRun
} from './types'

/**
 * D109: the fetch surface shared by the API clients (GitHub REST, Graph,
 * OAuth). `main` injects Electron's `net.fetch` so Chromium's session proxy —
 * system/PAC or a manual host:port — applies to API calls only. Tests and the
 * relay keep the global Node fetch.
 */
export type FetchLike = typeof globalThis.fetch

// ---------------------------------------------------------------------------
// Process-wide plumbing
// ---------------------------------------------------------------------------

export interface AppPaths {
  /** Program-relative `data/` (dev: app/data; tests: temp dir). */
  dataDir: string
  configFile: string
  indexFile: string
  tasksFile: string
  /** SQLite database: tasks, local objects, remote repo cache. */
  databaseFile: string
  logDir: string
  /** Scratch directory for package/bundle files. */
  packagesDir: string
  /** Where relays templates are read from (dev: repo `relay/`; prod: resources). */
  relayTemplateDir: string
  /** Persistent service token + port (local HTTP). */
  serviceFile: string
  /** JSONL log file. */
  logFile: string
}

export interface Clock {
  now(): number
  iso(): string
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  at: number
  level: LogLevel
  category: string
  message: string
  data?: Record<string, unknown>
}

export interface Logger {
  debug(category: string, message: string, data?: Record<string, unknown>): void
  info(category: string, message: string, data?: Record<string, unknown>): void
  warn(category: string, message: string, data?: Record<string, unknown>): void
  error(category: string, message: string, data?: Record<string, unknown>): void
  /** Most recent entries, newest last. */
  recent(limit?: number): LogEntry[]
  /** Absolute path of the JSONL log file. */
  readonly file: string
}

/**
 * Encrypt-at-rest backend. In Electron this is `safeStorage` (DPAPI on
 * Windows); in tests it is a deterministic reversible stub. `available=false`
 * means the platform refused to provide a key chain and the app must not
 * pretend credentials are safe.
 */
export interface SecretBackend {
  readonly available: boolean
  /** Returns an opaque string safe to persist in JSON. */
  encrypt(plaintext: string): string
  decrypt(stored: string): string
}

/** Logical credential store keyed by SECRET_KEYS. */
export interface SecretStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
  keys(): Promise<string[]>
}

// ---------------------------------------------------------------------------
// Shell execution (git, tar)
// ---------------------------------------------------------------------------

export interface CommandOptions {
  cwd?: string
  env?: Record<string, string>
  /** Written to stdin then closed. */
  input?: string
  timeoutMs?: number
}

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * Runs one executable. `run` resolves even for non-zero exit codes; callers
 * decide what a failure means. Tests may reuse the real runner (git and tar
 * exist on the dev machine and on the relay host).
 */
export interface CommandRunner {
  run(file: string, args: string[], options?: CommandOptions): Promise<CommandResult>
  /** Absolute path of an executable, or null. */
  which(file: string): Promise<string | null>
}

/** Thin, typed wrapper over the `git` executable (core/util/git.ts). */
export interface GitPort {
  isRepo(path: string): Promise<boolean>
  /** Name of HEAD's branch, or null when detached / not a repo. */
  currentBranch(path: string): Promise<string | null>
  headSha(path: string): Promise<string | null>
  branches(path: string): Promise<Array<{ name: string; sha: string; current: boolean }>>
  /**
   * Explicit local→remote branch mapping (`branch.<name>.remote` + `.merge`).
   * Untracked branches are absent from the result (D70).
   */
  upstreams(path: string): Promise<Array<{ name: string; remote: string; branch: string }>>
  /** Write `branch.<name>.remote` / `.merge` so the branch becomes tracked. */
  setUpstream(path: string, branch: string, remote?: string): Promise<void>
  /** e.g. `[{name:'origin', url:'https://github.com/a/b.git'}]` */
  remotes(path: string): Promise<Array<{ name: string; url: string }>>
  revListCount(path: string, range: string): Promise<number>
  mergeBase(path: string, a: string, b: string): Promise<string | null>
  isAncestor(path: string, ancestor: string, descendant: string): Promise<boolean>
  catFileExists(path: string, rev: string): Promise<boolean>
  /** `git bundle create <out> <range>` */
  bundleCreate(path: string, outFile: string, range: string): Promise<void>
  /** `git fetch <bundle> <refspec...>` */
  fetchBundle(path: string, bundleFile: string, refspecs: string[]): Promise<void>
  /** `git remote get-url` */
  remoteUrl(path: string, remote?: string): Promise<string | null>
  /** `git ls-remote --heads --tags <url>`; null when the remote is unreachable. */
  lsRemote(url: string, cwd?: string): Promise<Array<{ ref: string; sha: string }> | null>
  /** Init a repo (no commit). */
  init(path: string): Promise<void>
  /** Add a remote (replace when it exists). */
  addRemote(path: string, name: string, url: string): Promise<void>
  /** Initialize a repo from a bundle and write remote-tracking refs (D49). */
  fetchBundleIntoNewRepo(path: string, bundleFile: string): Promise<void>
  /** `git merge <rev>`; returns outcome. */
  merge(path: string, rev: string): Promise<{ code: number; stdout: string; stderr: string }>
  /** `git checkout -f <ref>` after clone; throws on failure. */
  checkout(path: string, ref: string): Promise<void>
  /** `git rev-parse <rev>`; null when unknown. */
  revParse(path: string, rev: string): Promise<string | null>
  /** D74: plain `git push` using the configured upstream. */
  pushRemote(path: string): Promise<{ code: number; stdout: string; stderr: string }>
  /** D74: plain `git pull --ff-only` using the configured upstream. */
  pullRemote(path: string): Promise<{ code: number; stdout: string; stderr: string }>
}

/** tar-based package tool (BUILD P1 decision P1 in IMPLEMENTATION.md). */
export interface ArchiveTool {
  /** Pack a directory's contents (`.`-relative paths) into a tar file. */
  pack(dir: string, outFile: string, entries?: string[]): Promise<void>
  extract(archiveFile: string, destDir: string): Promise<void>
  list(archiveFile: string): Promise<string[]>
}

/** External browser opener (OAuth). */
export interface ExternalOpener {
  open(url: string): Promise<void>
}

/** F01/D43 per-item PAT storage + probing. */
export interface PatManager {
  /** Store + probe. When `item` is given the PAT is recorded for that item only. */
  submit(pat: string, item?: PermissionItem): Promise<import('./types').PermissionReport>
  /** PAT to use for a product permission item, or null when not covered. */
  resolve(item: PermissionItem): Promise<string | null>
  /** Last known report (probe again with refresh=true). */
  report(refresh?: boolean): Promise<import('./types').PermissionReport>
  statuses(): Promise<import('./types').PermissionState[]>
  removeAll(): Promise<void>
  /** Drop items whose PAT no longer authenticates. */
  invalidate(item?: PermissionItem): Promise<void>
}

/** Optional progress sink for large file operations. */
export interface ProgressSink {
  (progress: { transferred: number; total: number }): void
}

// ---------------------------------------------------------------------------
// GitHub — D11/D35/D37/D43/D45/D53
// ---------------------------------------------------------------------------

export interface GithubClientOptions {
  token: string
  apiBase: string
  /** Sent as X-GitHub-Api-Version; required by D53. */
  apiVersion?: string
  userAgent?: string
  /** D109: proxy-aware fetch (defaults to the global one). */
  fetch?: FetchLike
}

export interface CreateRepoInput {
  name: string
  private: boolean
  description?: string
  /** Create with an initial commit when true (GitHub `auto_init`). */
  autoInit?: boolean
  homepage?: string
}

export interface RepoFile {
  /** Repo-relative path with `/` separators. */
  path: string
  content: string | Buffer
  /** 100644 file (default) or 100755 executable. */
  mode?: '100644' | '100755'
}

export interface DispatchResult {
  /** D53: the workflow_dispatch response may carry the run id directly. */
  runId: number | null
  runUrl: string | null
  /** Raw response body when the API returned one. */
  raw: unknown
}

export interface DispatchOptions {
  /** workflow file name or id, e.g. `yic.yml`. */
  workflowFile: string
  /** The single JSON input (OPERATIONS.md §2). */
  inputs: Record<string, string>
  /** For servers that report run ids out-of-band; nothing to do normally. */
  expectedRef?: string
}

export interface ListRunsOptions {
  event?: string
  perPage?: number
  /** Only runs created at/after this epoch ms (used for run matching). */
  createdAfter?: number
}

export interface TokenScopes {
  /** classic PAT scopes from the x-oauth-scopes header; null for fine-grained. */
  scopes: string[] | null
  /** github.com accepted scopes header, if present. */
  acceptedScopes: string | null
  /** True when the token authenticated at all. */
  authenticated: boolean
}

export interface GithubApi {
  readonly token: string
  getAuthenticatedUser(): Promise<GithubUser>
  getTokenScopes(): Promise<TokenScopes>
  listOwnerRepos(): Promise<GithubRepo[]>
  getRepo(owner: string, repo: string): Promise<GithubRepo>
  createRepo(input: CreateRepoInput): Promise<GithubRepo>
  deleteRepo(owner: string, repo: string): Promise<void>
  /** All branches + tags. */
  listRefs(owner: string, repo: string): Promise<GitRef[]>
  /** Returns the sha or null when the ref does not exist. */
  getRef(owner: string, repo: string, ref: string): Promise<string | null>
  deleteRef(owner: string, repo: string, ref: string): Promise<void>
  /** D53: prefer the run id in the dispatch response when present. */
  dispatchWorkflow(owner: string, repo: string, options: DispatchOptions): Promise<DispatchResult>
  listWorkflowRuns(owner: string, repo: string, options?: ListRunsOptions): Promise<WorkflowRun[]>
  getWorkflowRun(owner: string, repo: string, runId: number): Promise<WorkflowRun>
  getWorkflowRunJobs(owner: string, repo: string, runId: number): Promise<WorkflowJob[]>
  /** Zip of the run logs (diagnostics / F30). */
  downloadWorkflowRunLogs(owner: string, repo: string, runId: number): Promise<Buffer>
  getRepoSecretPublicKey(owner: string, repo: string): Promise<{ keyId: string; key: string }>
  putRepoSecret(owner: string, repo: string, name: string, sealedBase64: string): Promise<void>
  /**
   * Commit files to a branch using the Git Data API (relay injection).
   * With `replace`, the resulting tree contains **exactly** `files` — anything
   * already in the repo that is not in the list is dropped.
   */
  upsertFiles(
    owner: string,
    repo: string,
    branch: string,
    files: RepoFile[],
    message: string,
    options?: { replace?: boolean }
  ): Promise<{ commitSha: string }>
  /** Raw file content at a ref, or null. */
  getFile(owner: string, repo: string, path: string, ref?: string): Promise<{ sha: string; content: Buffer } | null>
}

export type GithubClientFactory = (options: GithubClientOptions) => GithubApi

// ---------------------------------------------------------------------------
// OneDrive OAuth — D15/D16/D17
// ---------------------------------------------------------------------------

export interface ODAccount {
  id: string
  displayName: string
  email: string | null
}

export interface ODTokens {
  accessToken: string
  refreshToken: string | null
  /** Epoch ms. */
  expiresAt: number
  scope: string | null
}

export interface OAuthClientOptions {
  clientId: string
  tenant: string
  /** Defaults to https://login.microsoftonline.com */
  loginBase: string
  /** Defaults to the AppFolder scope (D23). */
  scopes?: string
  /** D109: proxy-aware fetch (defaults to the global one). */
  fetch?: FetchLike
}

export interface AuthorizationRequest {
  url: string
  state: string
  codeVerifier: string
  redirectUri: string
}

export interface OAuthClient {
  createAuthorizationRequest(redirectUri: string): AuthorizationRequest
  exchangeCode(request: AuthorizationRequest, code: string): Promise<ODTokens>
  refresh(refreshToken: string): Promise<ODTokens>
}

export type OAuthClientFactory = (options: OAuthClientOptions) => OAuthClient

// ---------------------------------------------------------------------------
// OneDrive Graph — D12/D23/D36
// ---------------------------------------------------------------------------

export interface ODFolder {
  driveId: string
  /** Item id of the AppFolder root. */
  folderId: string
  name: string
  webUrl: string | null
}

export interface ODItem {
  name: string
  /** AppFolder-relative path with `/` separators. */
  path: string
  size: number
  lastModifiedAt: number
  isFolder: boolean
  id: string
}

export interface ODQuota {
  used: number
  total: number
  remaining: number
}

export interface UploadResult {
  size: number
  /** sha256 of the uploaded bytes (computed locally while streaming). */
  sha256: string
}

export interface DownloadResult {
  size: number
  sha256: string
}

export interface GraphClientOptions {
  accessToken: string
  graphBase: string
  /** Upload session chunk size; 320 KiB multiples are required by Graph. */
  chunkSize?: number
  downloadChunkSize?: number
  userAgent?: string
  /** D109: proxy-aware fetch (defaults to the global one). */
  fetch?: FetchLike
}

export interface GraphClient {
  /** /me — used to show the authorized account. */
  getAccount(): Promise<ODAccount>
  getQuota(): Promise<ODQuota>
  ensureAppFolder(): Promise<ODFolder>
  /** Creates a folder path inside the AppFolder if missing (e.g. `in`). */
  ensureFolder(path: string): Promise<void>
  /** Lists direct children of a folder path (`''` = AppFolder root). */
  list(folderPath: string): Promise<ODItem[]>
  /** Returns null when the item does not exist. */
  stat(path: string): Promise<ODItem | null>
  uploadFile(path: string, sourcePath: string, onProgress?: ProgressSink): Promise<UploadResult>
  /** Range-resumable download; retries individual chunks on transient errors. */
  downloadToFile(path: string, destPath: string, onProgress?: ProgressSink): Promise<DownloadResult>
  delete(path: string): Promise<boolean>
  /** Space reclaim (F28/D56): unconditional delete of every item in the AppFolder. */
  deleteAll(): Promise<number>
}

export type GraphClientFactory = (options: GraphClientOptions) => GraphClient

// ---------------------------------------------------------------------------
// Relay template + deployment — D35 / OPERATIONS.md §11
// ---------------------------------------------------------------------------

export interface TemplateFile {
  /** Repo-relative path (POSIX separators). */
  path: string
  content: Buffer
  /** True for files under `.github/workflows` (executable handled by GitHub). */
  executable?: boolean
}

export interface RelayTemplate {
  version: number
  schema: number
  files: TemplateFile[]
}

export interface RelayTemplateLoader {
  load(): Promise<RelayTemplate>
}

export interface RelayDeployResult {
  owner: string
  repo: string
  branch: string
  commitSha: string
  repoUrl: string
  createdAt: number
}

/** Self-check request/response exchanged with the deployed relay (M2). */
export interface SelfCheckSubmission {
  txn: string
  runId: number | null
  runUrl: string | null
}

// ---------------------------------------------------------------------------
// Task dispatch primitives the engine needs beyond the raw clients
// ---------------------------------------------------------------------------

export interface CredentialResolver {
  /**
   * PAT for a product permission item, or null when not covered.
   * Multiple items may be backed by the same PAT (D43).
   */
  resolvePat(item: PermissionItem): Promise<string | null>
}

export interface OdTokenProvider {
  /** Returns a live (possibly refreshed) access token, persisting any rotation. */
  getAccessToken(): Promise<string>
}

export interface RelayConfigView {
  owner: string | null
  repo: string | null
  branch: string
  configured: boolean
}

export interface DispatchTarget {
  owner: string
  repo: string
  workflowFile: string
}

/** Local index of managed objects (DESIGN §4.5). */
export interface ObjectIndex {
  load(): Promise<void>
  list(): ObjectRecord[]
  get(id: string): ObjectRecord | undefined
  findByPath(path: string): ObjectRecord | undefined
  findByRemote(owner: string, repo: string): ObjectRecord | undefined
  add(record: ObjectRecord): Promise<ObjectRecord>
  update(id: string, patch: Partial<ObjectRecord>): Promise<ObjectRecord>
  remove(id: string): Promise<void>
  touch(id: string, at?: number): Promise<void>
  save(): Promise<void>
  /** Close a privately-opened SQLite connection (no-op when shared). */
  close(): void
}

/** Persistent task records (inputs + last derived state). */
export interface TaskStore {
  load(): Promise<void>
  list(): TaskRecord[]
  get(id: string): TaskRecord | undefined
  add(task: TaskRecord): Promise<void>
  update(id: string, patch: Partial<TaskRecord>): Promise<TaskRecord>
  /** Keep only the newest `limit` completed tasks (D59). */
  trim(limit?: number): Promise<void>
  /** D59: delete completed (done) history; returns the number removed. */
  clearCompleted(): Promise<number>
  save(): Promise<void>
  /** Close a privately-opened SQLite connection (no-op when shared). */
  close(): void
}

/** F23 probe. Reads remote refs only; never transfers objects. */
export interface ProbeService {
  /** D93: `accountId` selects the PAT of the account owning the remote. */
  probe(object: ObjectRecord, accountId?: string): Promise<ProbeResult>
}

/** F05–F07 relay lifecycle (see relaydeploy/). */
export interface RelayDeployer {
  /**
   * Deploy **or** re-deploy the relay. The path is never configured: it is
   * always `<login>/yichuan-relay`, derived from the PAT that manages the relay.
   * The template tree is force-replaced, so whatever was there before is gone.
   * `onProgress` (D85) reports the coarse stage so the GUI can show a segmented
   * background progress bar.
   */
  deploy(onProgress?: (stage: RelayDeployStage, note?: string) => void): Promise<RelayDeployResult>
  /** Live status read from GitHub (deployed commit, template version). */
  status(): Promise<RelaySummary>
  /** The permanent YIC_KEY, generating and storing it on first use. */
  relayKey(): Promise<string>
}

/** Task engine: serial queue in v1 (D19), multi-record data model. */
export interface TaskEngine {
  enqueue(request: CreateTaskRequest): Promise<TaskRecord>
  retry(id: string): Promise<TaskRecord>
  /** D89: cancel a queued draft that has not started/dispatched. */
  cancel(id: string): Promise<TaskRecord>
  /** D89: cancel every queued draft; returns the tasks actually cancelled. */
  cancelDrafts(): Promise<TaskRecord[]>
  tick(): Promise<void>
  refreshAll(): Promise<void>
  /** Wait until a task reaches a terminal state (used for self-check/clone). */
  waitFor(id: string, timeoutMs?: number): Promise<TaskRecord>
  get(id: string): TaskRecord | null
  list(): TaskRecord[]
  dispose(): Promise<void>
}

// ---------------------------------------------------------------------------
// Notification (GUI.md §9)
// ---------------------------------------------------------------------------

export interface Notifier {
  notify(title: string, body: string, options?: { urgency?: 'low' | 'normal' | 'critical' }): void
}

// ---------------------------------------------------------------------------
// Convenience aggregate for constructors
// ---------------------------------------------------------------------------

export interface CoreDeps {
  paths: AppPaths
  clock: Clock
  logger: Logger
  runner: CommandRunner
  secrets: SecretStore
  githubFactory: GithubClientFactory
  oauthFactory: OAuthClientFactory
  graphFactory: GraphClientFactory
  templateLoader: RelayTemplateLoader
  config: import('./types').AppConfig
  /** Task kinds that the deployed relay supports. */
  supportedKinds?: RelayKind[]
}
