/**
 * `YichuanService` implementation — the single state owner (BUILD.md §1).
 *
 * It wires the platform adapters and the task engine together, owns the event
 * bus, the AppSnapshot projection and the loopback HTTP server. Everything in
 * here is Electron-free: `main/` constructs one instance, `node --test` can
 * construct another over temp dirs and fakes.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import type {
  AddDroppedResult,
  AddDirRequest,
  AddDirectoryRequest,
  AddRepoRequest,
  BatchItemResult,
  BatchOperationResult,
  BatchPublishRequest,
  BatchRepoTarget,
  YichuanService,
  CloneRequest,
  CredentialStatusView,
  ExportLogsResult,
  LocalServiceInfo,
  OnedriveAuthResult,
  ProbeResponse,
  PruneMissingObjectsResult,
  PublishDirectoryRequest,
  PublishDirectoryResult,
  RemoteBranchView,
  SettingsView,
  TaskListFilter,
} from '../api'
import type {
  AppPaths,
  ArchiveTool,
  Clock,
  CommandRunner,
  ExternalOpener,
  FetchLike,
  GitPort,
  GithubApi,
  GithubClientFactory,
  GraphClient,
  Logger,
  ObjectIndex,
  OAuthClient,
  ODTokens,
  PatManager,
  RelayDeployer,
  SecretBackend,
  SecretStore,
  TaskStore
} from '../ports'
import type {
  AccountView,
  AppConfig,
  AppSnapshot,
  BranchStatus,
  CreateTaskRequest,
  DoctorReport,
  DoctorSection,
  GithubAccount,
  GithubRepo,
  GithubRepoCache,
  ObjectRecord,
  PermissionItem,
  PermissionReport,
  ProbeResult,
  ProxyConfig,
  PublishTarget,
  RelayDeployJob,
  RelaySummary,
  RemoteView,
  ScanCandidate,
  SelfCheckResult,
  ServiceEvent,
  SettingsPatch,
  TaskRecord,
  RelaySelfCheckJob,
  WorkspaceRefreshResult
} from '../types'
import {
  APP_VERSION,
  PERMISSION_ITEMS,
  PERMISSION_META,
  SECRET_KEYS,
  SERVICE_SCHEMA
} from '../types'
import type { RelayStatus } from '../protocol'
import { isUplink } from '../protocol'
import type { ObjectTransport, TransportMode } from '../types'
import { YichuanError, describeErrorForLog, isYichuanError, notConfigured, toYichuanError } from '../errors'
import { ensureDir, readJsonStrict, writeJsonAtomic } from '../util/json'
import { createGit } from '../util/git'
import { createArchiveTool } from '../util/archive'
import { newObjectId, newTxnId } from '../util/ids'
import { createConfigStore } from '../config/store'
import { BUILTIN_OD_CLIENT_ID } from '../config/builtin'
import { createSecretStore } from '../credentials/secretStore'
import { createPatManager } from '../credentials/patManager'
import { createAccountId, LEGACY_ACCOUNT_ID } from '../credentials/accountId'
import { migrateLegacySecrets } from '../credentials/legacyMigration'
import { createGithubClient } from '../github/client'
import { canonicalGitUrl, parseGithubRemote } from '../github/url'
import { createOAuthClient } from '../onedrive/oauth'
import { createLoopbackAuthFlow } from '../onedrive/loopback'
import { createGraphClient } from '../onedrive/graph'
import { createTemplateLoader } from '../relaydeploy/template'
import { createRelayDeployer, RELAY_REPO_NAME } from '../relaydeploy/deployer'
import { defaultAccount } from '../config/defaults'
import { createObjectIndex } from '../objects/store'
import { openAppDatabase, withTransaction } from '../db/database'
import { discoverWorkspaceEntries, scanWorkspace } from '../objects/scanner'
import { computeBranchStatuses, deriveBadge, inspectRepo, refShortName, sanitizeRemoteUrl } from '../objects/inspector'
import { readPublishFile, writePublishFile } from '../objects/publishFile'
import { createProbeService } from '../objects/probe'
import { createTaskEngine } from '../tasks/engine'
import { createTaskStore } from '../tasks/store'
import type {
  EngineClients, TaskEngineDeps } from '../tasks/types'
import { fullRef } from '../tasks/kinds/common'
import { isTerminalState } from '../tasks/reconcile'
import { createLocalHttpServer } from './httpServer'
import type {
  LocalHttpServer } from './httpServer'

export interface ServiceDeps {
  paths: AppPaths
  clock: Clock
  logger: Logger
  runner: CommandRunner
  secretBackend: SecretBackend
  openExternal: ExternalOpener
  appVersion: string
  /**
   * D109: fetch used by every API client. `main` passes Electron's `net.fetch`
   * so Chromium's session proxy (system/PAC or manual) applies to API traffic
   * only; git push/pull never goes through it.
   */
  fetch?: FetchLike
  /** D109: apply the proxy setting to the browser session (main-process side). */
  applyProxy?: (proxy: ProxyConfig) => void | Promise<void>
  /** Overrides `paths.relayTemplateDir` (dev repo `relay/`). */
  relayTemplateDir?: string
}

interface ServiceFile {
  schema: number
  port: number
  token: string
}

const OD_ONEDRIVE_ITEM = 'onedrive.tokens'
const TOKEN_REFRESH_SKEW_MS = 60_000
const DAY_MS = 24 * 60 * 60 * 1000
/** D88: automatic first-level workspace scan cadence while the app is running. */
const WORKSPACE_SCAN_INTERVAL_MS = 30_000

export async function createYichuanService(deps: ServiceDeps): Promise<YichuanService> {
  const { paths, clock, logger, runner, secretBackend } = deps

  const configStore = createConfigStore(paths, clock)
  const secretStore = createSecretStore({ paths: { dataDir: paths.dataDir }, backend: secretBackend, clock })
  const database = openAppDatabase(paths.databaseFile)
  const index = createObjectIndex(paths, clock, { database })
  const taskStore = createTaskStore(paths, clock, { database })
  const git: GitPort = createGit(runner)
  const archive: ArchiveTool = createArchiveTool(runner)

  const githubClientFactory: GithubClientFactory = (options) =>
    createGithubClient({ ...options, ...(deps.fetch ? { fetch: deps.fetch } : {}) })
  const apiBase = (): string => configStore.get().github.apiBase

  /** Fine-grained probes need a real repo; use the first object with a remote. */
  const probeRepos = async (): Promise<Array<{ owner: string; repo: string }>> =>
    index
      .list()
      .filter((object) => object.remote !== null)
      .slice(0, 1)
      .map((object) => ({ owner: object.remote?.owner ?? '', repo: object.remote?.repo ?? '' }))
      .filter((entry) => entry.owner.length > 0)

  /**
   * PAT managers are **per account** (D66): each owns its own secret namespace
   * (`github.<id>.pat.*`), probe cache and login. Created lazily.
   */
  const patManagers = new Map<string, PatManager>()
  function patManagerFor(accountId: string): PatManager {
    let manager = patManagers.get(accountId)
    if (!manager) {
      manager = createPatManager({
        accountId,
        secrets: secretStore,
        githubFactory: githubClientFactory,
        clock,
        getApiBase: apiBase,
        getProbeRepos: probeRepos
      })
      patManagers.set(accountId, manager)
    }
    return manager
  }

  /**
   * Everything that used to take "the" PAT manager now takes the manager of the
   * **active** account (or, when there is none, behaves like "no credentials").
   */
  const patManager: PatManager = {
    submit: async (pat, item) => (await requireActiveAccountPatManager()).submit(pat, item),
    resolve: async (item) => {
      const manager = currentPatManager()
      return manager ? manager.resolve(item) : null
    },
    report: async (refresh) => {
      const manager = currentPatManager()
      return manager ? manager.report(refresh) : { checkedAt: clock.now(), states: [], user: null }
    },
    statuses: async () => {
      const manager = currentPatManager()
      return manager ? manager.statuses() : []
    },
    removeAll: async () => {
      const manager = currentPatManager()
      if (manager) await manager.removeAll()
    },
    invalidate: async (item) => {
      const manager = currentPatManager()
      if (manager) await manager.invalidate(item)
    }
  }

  const githubAnonymous = (pat: string | null): GithubApi =>
    createGithubClient({
      token: pat ?? '',
      apiBase: apiBase(),
      ...(deps.fetch ? { fetch: deps.fetch } : {})
    })

  const probes = createProbeService({
    githubFactory: githubAnonymous,
    patManager,
    patManagerForAccount: (accountId) => (accountId ? patManagerFor(accountId) : patManager),
    git,
    index,
    logger,
    clock
  })

  const listeners = new Set<(event: ServiceEvent) => void>()
  const busyOps = new Set<string>()
  const startedAt = clock.now()
  let lastRefreshAt: number | null = null
  let localInfo: LocalServiceInfo | null = null
  let engine: ReturnType<typeof createTaskEngine> | null = null
  /** D108: the task list and engine are created after the window exists. */
  let enginePromise: Promise<ReturnType<typeof createTaskEngine>> | null = null
  let httpServer: LocalHttpServer | null = null
  let autoRepoRefreshTimer: NodeJS.Timeout | null = null
  let workspaceScanTimer: NodeJS.Timeout | null = null
  let lightScanPromise: Promise<{ added: number; missing: number }> | null = null
  /** D104: last light-scan result, so building a snapshot never stats a root. */
  let workspaceRootsCache: { roots: string[]; valid: string[] } | null = null
  /** D104: libraries whose directory is gone. Marked in the UI, never auto-removed (D48). */
  const missingObjects = new Set<string>()
  /** D106: accounts whose PAT probe has already been scheduled this session. */
  const permissionProbes = new Set<string>()
  let lastAutoRepoAttemptAt = 0
  let serviceFile: ServiceFile | null = null
  let deployerInstance: RelayDeployer | null = null
  let disposed = false

  const templateLoader = createTemplateLoader({
    devDir: deps.relayTemplateDir ?? paths.relayTemplateDir,
    resourcesDir: path.dirname(deps.relayTemplateDir ?? paths.relayTemplateDir),
    logger
  })

  function emit(event: ServiceEvent): void {
    for (const listener of listeners) {
      try {
        listener(event)
      } catch (error) {
        logger.warn('service', '事件监听器异常', { error: describeErrorForLog(error) })
      }
    }
  }

  function config(): AppConfig {
    return configStore.get()
  }

  // --- GitHub accounts (D66) -----------------------------------------------

  function accounts(): GithubAccount[] {
    return config().github.accounts
  }

  function accountById(id: string): GithubAccount | null {
    return accounts().find((account) => account.id === id) ?? null
  }

  /** The account the GitHub screens currently operate on. */
  function activeAccount(): GithubAccount | null {
    const github = config().github
    return github.accounts.find((account) => account.id === github.activeAccountId) ?? github.accounts[0] ?? null
  }

  /** D93: the account whose login owns a GitHub target, if configured. */
  function accountForOwner(owner: string): GithubAccount | null {
    const wanted = owner.trim().toLowerCase()
    if (wanted.length === 0) return null
    return (
      accounts().find((account) => (account.user?.login ?? '').toLowerCase() === wanted) ?? null
    )
  }

  /** D93/D94: explicit per-object account wins, then the remote owner's account. */
  function accountForObject(object: ObjectRecord): GithubAccount | null {
    if (object.accountId) {
      const explicit = accountById(object.accountId)
      if (explicit) return explicit
    }
    const owners = [
      object.remote?.owner,
      object.target?.owner,
      ...(object.remotes ?? []).map((remote) => remote.githubFullName?.split('/')[0])
    ]
    for (const owner of owners) {
      if (owner) {
        const account = accountForOwner(owner)
        if (account) return account
      }
    }
    return null
  }

  function currentPatManager(): PatManager | null {
    const account = activeAccount()
    return account ? patManagerFor(account.id) : null
  }

  async function requireActiveAccountPatManager(): Promise<PatManager> {
    const account = await ensureActiveAccount()
    return patManagerFor(account.id)
  }

  /** Create a blank account when there is none, so the UI always has a target. */
  async function ensureActiveAccount(): Promise<GithubAccount> {
    const existing = activeAccount()
    if (existing) return existing
    const account = defaultAccount(createAccountId())
    await configStore.update({ github: { accounts: [account], activeAccountId: account.id } })
    emit({ type: 'snapshot-changed', reason: 'account-added' })
    return account
  }

  /** Patch one account inside the accounts array (arrays are replaced wholesale). */
  async function updateAccount(accountId: string, patch: Partial<GithubAccount>): Promise<GithubAccount | null> {
    const current = accounts()
    const index = current.findIndex((account) => account.id === accountId)
    if (index < 0) return null
    const next = current.map((account) => (account.id === accountId ? { ...account, ...patch } : account))
    await configStore.update({ github: { accounts: next } })
    emit({ type: 'snapshot-changed', reason: 'account-updated' })
    return next[index] ?? null
  }

  /** Label shown in the UI: the user's name, else the login, else a placeholder. */
  function accountLabel(account: GithubAccount): string {
    const custom = account.label.trim()
    if (custom.length > 0) return custom
    return account.user?.login ?? '未登录账号'
  }

  // --- OneDrive tokens / clients -------------------------------------------

  async function readOdTokens(): Promise<ODTokens | null> {
    const raw = await secretStore.get(OD_ONEDRIVE_ITEM)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as ODTokens
      if (parsed && typeof parsed.accessToken === 'string' && parsed.accessToken.length > 0) return parsed
    } catch {
      // fall through
    }
    return null
  }

  async function writeOdTokens(tokens: ODTokens): Promise<void> {
    await secretStore.set(OD_ONEDRIVE_ITEM, JSON.stringify(tokens))
  }

  function oauthClient(): OAuthClient {
    const od = config().onedrive
    return createOAuthClient({
      clientId: BUILTIN_OD_CLIENT_ID,
      tenant: od.tenant,
      loginBase: od.loginBase,
      scopes: od.scope ?? undefined,
      ...(deps.fetch ? { fetch: deps.fetch } : {})
    })
  }

  let tokenRefreshInFlight: Promise<string> | null = null

  async function getAccessToken(): Promise<string> {
    const tokens = await readOdTokens()
    if (!tokens) {
      throw new YichuanError('not_configured', '尚未授权 OneDrive。请到 设置 → OneDrive 完成授权。', {
        action: 'open_settings',
        detail: 'missing: onedrive token'
      })
    }
    if (tokens.expiresAt > clock.now() + TOKEN_REFRESH_SKEW_MS) return tokens.accessToken
    if (!tokens.refreshToken) {
      throw new YichuanError('auth', 'OneDrive 授权已过期，请重新授权。', { action: 'reauthorize' })
    }
    // C4: MS public-client refresh tokens rotate and may be replay-detected.
    // Concurrent tasks must share one refresh, not stampede the endpoint.
    if (tokenRefreshInFlight) return tokenRefreshInFlight
    const pending = (async (): Promise<string> => {
      const current = await readOdTokens()
      if (!current?.refreshToken) {
        throw new YichuanError('auth', 'OneDrive 授权已过期，请重新授权。', { action: 'reauthorize' })
      }
      if (current.expiresAt > clock.now() + TOKEN_REFRESH_SKEW_MS) return current.accessToken
      const refreshed = await oauthClient().refresh(current.refreshToken)
      const merged: ODTokens = {
        ...refreshed,
        refreshToken: refreshed.refreshToken ?? current.refreshToken,
        scope: refreshed.scope ?? current.scope
      }
      await writeOdTokens(merged)
      await configStore
        .update({ onedrive: { scope: merged.scope ?? undefined } })
        .catch(() => undefined)
      return merged.accessToken
    })()
    tokenRefreshInFlight = pending
    try {
      return await pending
    } finally {
      if (tokenRefreshInFlight === pending) tokenRefreshInFlight = null
    }
  }

  async function graphClient(): Promise<GraphClient> {
    const accessToken = await getAccessToken()
    const od = config().onedrive
    return createGraphClient({
      accessToken,
      graphBase: od.graphBase,
      chunkSize: config().advanced.uploadChunkSize,
      downloadChunkSize: config().advanced.downloadChunkSize,
      ...(deps.fetch ? { fetch: deps.fetch } : {})
    })
  }

  async function graphClientWithToken(accessToken: string): Promise<GraphClient> {
    const od = config().onedrive
    return createGraphClient({
      accessToken,
      graphBase: od.graphBase,
      chunkSize: config().advanced.uploadChunkSize,
      downloadChunkSize: config().advanced.downloadChunkSize,
      ...(deps.fetch ? { fetch: deps.fetch } : {})
    })
  }

  async function hasOdTokens(): Promise<boolean> {
    return (await readOdTokens()) !== null
  }

  async function relayKey(accountId?: string): Promise<string> {
    const account = accountId !== undefined ? accountById(accountId) : activeAccount()
    if (!account) {
      throw new YichuanError('not_configured', '尚未添加 GitHub 账号。请到 设置 → 账号 添加。', {
        action: 'open_settings',
        detail: 'no github account'
      })
    }
    const key = await secretStore.get(SECRET_KEYS.relayKeyFor(account.id))
    if (!key) {
      throw new YichuanError('not_configured', '尚未生成替身密钥，请先部署替身。', {
        action: 'open_settings',
        detail: 'missing: relayKey'
      })
    }
    return key
  }

  async function hasPat(item: PermissionItem): Promise<boolean> {
    try {
      return (await patManager.resolve(item)) !== null
    } catch {
      return false
    }
  }

  /** D85: permission checks for a specific (possibly non-active) account. */
  async function hasPatFor(accountId: string, item: PermissionItem): Promise<boolean> {
    try {
      return (await patManagerFor(accountId).resolve(item)) !== null
    } catch {
      return false
    }
  }

  async function requirePat(item: PermissionItem, label: string): Promise<string> {
    const pat = await patManager.resolve(item)
    if (!pat) {
      throw new YichuanError('not_configured', `尚未配置${label}。请到 设置 → 账号 完成配置。`, {
        action: 'open_settings',
        detail: `missing: ${item}`
      })
    }
    return pat
  }

  async function requirePatFor(accountId: string | undefined, item: PermissionItem, label: string): Promise<string> {
    const manager = accountId ? patManagerFor(accountId) : patManager
    const pat = await manager.resolve(item)
    if (!pat) {
      throw new YichuanError('not_configured', `尚未配置${label}。请到 设置 → 账号 完成配置。`, {
        action: 'open_settings',
        detail: `missing: ${item}`
      })
    }
    return pat
  }

  async function currentGithubUser(): Promise<{ login: string } | null> {
    const account = activeAccount()
    if (account?.user) return { login: account.user.login }
    try {
      const pat = await patManager.resolve('github.read')
      const api = githubAnonymous(pat)
      const user = await api.getAuthenticatedUser()
      return { login: user.login }
    } catch {
      return null
    }
  }

  // --- Relay ---------------------------------------------------------------

  /** One deployer per account: each has its own PATs, relay repo and YIC_KEY. */
  const deployers = new Map<string, RelayDeployer>()
  /** D85: latest background deployment per account; never blocks account switch. */
  const relayDeployJobs = new Map<string, RelayDeployJob>()
  /** D91: latest background self-check per account; also independent of the active account. */
  const relaySelfCheckJobs = new Map<string, RelaySelfCheckJob>()
  function relayDeployer(accountId?: string): RelayDeployer {
    const account = accountId !== undefined ? accountById(accountId) : activeAccount()
    if (!account) {
      throw new YichuanError('not_configured', '尚未添加 GitHub 账号。请到 设置 → 账号 添加。', {
        action: 'open_settings'
      })
    }
    const id = account.id
    const existing = deployers.get(id)
    if (existing) return existing
    const deployer = createRelayDeployer({
      accountId: id,
      templateLoader,
      githubFactory: githubClientFactory,
      patManager: patManagerFor(id),
      secrets: secretStore,
      getApiBase: apiBase,
      getPin: () => {
        const relay = accountById(id)?.relay
        return { branch: relay?.branch ?? 'main', visibility: relay?.visibility ?? 'public' }
      },
      savePin: async (pin) => {
        const current = accountById(id)
        if (!current) return
        await updateAccount(id, {
          relay: {
            ...current.relay,
            branch: pin.branch,
            visibility: pin.visibility,
            version: pin.version,
            schema: pin.schema,
            deployedCommit: pin.commit,
            deployedAt: pin.deployedAt
          }
        })
        emit({ type: 'snapshot-changed', reason: 'relay-deployed' })
      },
      getRelayOwnerDefault: async () => {
        const owner = accountById(id)?.user?.login
        if (!owner || owner.length === 0) {
          throw new YichuanError('not_configured', '该账号尚未验证 PAT，无法确定 GitHub 用户名。请先录入 PAT。', {
            action: 'open_settings'
          })
        }
        return owner
      },
      clock,
      logger
    })
    deployers.set(id, deployer)
    return deployer
  }

  function relaySummaryFor(account: GithubAccount | null): RelaySummary {
    const relay = account?.relay ?? null
    // The address is derived from the managing account, never stored (D64).
    const owner = account?.user?.login ?? null
    const repo = owner !== null ? RELAY_REPO_NAME : null
    const configured = owner !== null && relay !== null && relay.version !== null && relay.deployedAt !== null
    return {
      configured,
      owner,
      repo,
      visibility: relay && owner !== null ? relay.visibility : null,
      version: relay?.version ?? null,
      schema: relay?.schema ?? null,
      deployedAt: relay?.deployedAt ?? null,
      deployedCommit: relay?.deployedCommit ?? null,
      lastSelfCheck: relay?.lastSelfCheck ?? null,
      repoUrl: owner !== null ? `https://github.com/${owner}/${RELAY_REPO_NAME}` : null
    }
  }

  function relaySummary(): RelaySummary {
    return relaySummaryFor(activeAccount())
  }

  /** D90: remote repository cache lives in SQLite, one row per repo. */
  function readRepoCache(accountId: string): GithubRepoCache | null {
    const head = database
      .prepare('SELECT fetched_at FROM remote_repo_caches WHERE account_id = ?')
      .get(accountId) as { fetched_at?: number } | undefined
    if (!head) return null
    const rows = database
      .prepare('SELECT data FROM remote_repos WHERE account_id = ? ORDER BY full_name ASC')
      .all(accountId) as Array<{ data: string }>
    const repos: GithubRepo[] = []
    for (const row of rows) {
      try {
        repos.push(JSON.parse(row.data) as GithubRepo)
      } catch {
        // Skip a single corrupt cache row.
      }
    }
    return { fetchedAt: Number(head.fetched_at) || 0, repos }
  }

  function writeRepoCache(accountId: string, cache: GithubRepoCache): void {
    const clear = database.prepare('DELETE FROM remote_repos WHERE account_id = ?')
    const insert = database.prepare(
      'INSERT OR REPLACE INTO remote_repos(account_id, full_name, data) VALUES (?, ?, ?)'
    )
    withTransaction(database, () => {
      clear.run(accountId)
      for (const repo of cache.repos) {
        insert.run(accountId, repo.fullName.toLowerCase(), JSON.stringify(repo))
      }
      database
        .prepare(
          'INSERT INTO remote_repo_caches(account_id, fetched_at) VALUES (?, ?) ' +
            'ON CONFLICT(account_id) DO UPDATE SET fetched_at = excluded.fetched_at'
        )
        .run(accountId, cache.fetchedAt)
    })
  }

  function deleteRepoCache(accountId: string): void {
    withTransaction(database, () => {
      database.prepare('DELETE FROM remote_repos WHERE account_id = ?').run(accountId)
      database.prepare('DELETE FROM remote_repo_caches WHERE account_id = ?').run(accountId)
    })
  }

  /** One-time import of pre-D90 `repoCache` fields from config.json. */
  async function migrateRepoCacheFromConfig(): Promise<void> {
    for (const account of accounts()) {
      if (!account.repoCache) continue
      if (readRepoCache(account.id) === null) writeRepoCache(account.id, account.repoCache)
      await updateAccount(account.id, { repoCache: null })
    }
  }

  async function pathExists(target: string): Promise<boolean> {
    try {
      await fs.access(target)
      return true
    } catch {
      return false
    }
  }

  // --- Avatar cache (D68) --------------------------------------------------

  /** `<dataDir>/cache/avatars/<key>.img`; the relay fills it, the app only reads. */
  function avatarCachePath(key: string): string {
    return path.join(paths.dataDir, 'cache', 'avatars', `${key}.img`)
  }

  function avatarKeyOf(url: string): string {
    return createHash('sha256').update(url).digest('hex').slice(0, 24)
  }

  /** Keys already queued, so a snapshot rebuild cannot enqueue duplicates. */
  const avatarRequests = new Set<string>()

  /**
   * Ask the relay to fetch avatars the local network cannot reach (D68).
   * Failures are silent: an avatar is cosmetic, never a reason to surface an error.
   */
  async function ensureAvatars(): Promise<void> {
    const address = relaySummary()
    if (!address.configured || !engine) return
    const busy = new Set(
      engine
        .list()
        .filter((task) => task.kind === 'download' && !isTerminalState(task.state))
        .map((task) => (task.options as { url?: string }).url ?? '')
    )
    for (const account of accounts()) {
      const url = account.user?.avatarUrl
      if (!url) continue
      const key = avatarKeyOf(url)
      if (avatarRequests.has(key) || busy.has(url)) continue
      if (await pathExists(avatarCachePath(key))) continue
      avatarRequests.add(key)
      try {
        await (await requireEngine()).enqueue({
          kind: 'download',
          url,
          destination: avatarCachePath(key),
          label: `头像 ${account.user?.login ?? ''}`.trim()
        })
        emit({ type: 'snapshot-changed', reason: 'avatar-task' })
      } catch (error) {
        logger.debug('service', '头像下载任务创建失败', { error: describeErrorForLog(error) })
      } finally {
        // Dedupe only while the enqueue is in flight; a failed task must be
        // retryable on the next refresh.
        avatarRequests.delete(key)
      }
    }
  }

  /** accountId → data URL, for the renderer (only cached ones). */
  async function avatarDataUrls(): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const account of accounts()) {
      const url = account.user?.avatarUrl
      if (!url) continue
      const key = avatarKeyOf(url)
      try {
        const bytes = await fs.readFile(avatarCachePath(key))
        const mime = bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png' : 'image/jpeg'
        out[account.id] = `data:${mime};base64,${bytes.toString('base64')}`
      } catch {
        // not cached yet
      }
    }
    return out
  }
  async function hasAnyPat(accountId: string): Promise<boolean> {
    const prefix = SECRET_KEYS.patPrefixFor(accountId)
    return (await secretStore.keys()).some((key) => key.startsWith(prefix))
  }

  /**
   * One row per account for the sidebar tree and the settings tabs (D66).
   * The active account shows the **live** probe (the same rows the 账号 section
   * renders); the others show whatever was stored the last time they were active.
   */
  async function buildAccountViews(): Promise<AccountView[]> {
    const activeId = config().github.activeAccountId
    return await Promise.all(
      accounts().map(async (account) => {
        const isActive = account.id === activeId
        const permissions = account.permissions
        const lastCheckedAt =
          account.lastCheckedAt ??
          account.permissions.reduce<number | null>(
            (latest, state) =>
              state.checkedAt === null ? latest : Math.max(latest ?? 0, state.checkedAt),
            null
          )
        return {
          id: account.id,
          label: account.label,
          displayName: accountLabel(account),
          login: account.user?.login ?? null,
          avatarUrl: account.user?.avatarUrl ?? null,
          avatarKey: account.user?.avatarUrl ? avatarKeyOf(account.user.avatarUrl) : null,
          avatarCached: account.user?.avatarUrl
            ? await pathExists(avatarCachePath(avatarKeyOf(account.user.avatarUrl)))
            : false,
          active: isActive,
          hasPat: await hasAnyPat(account.id),
          permissions,
          // "上次检查" means the last PAT probe, which is recorded per item.
          lastCheckedAt,
          relay: relaySummaryFor(account)
        }
      })
    )
  }

  // --- Engine --------------------------------------------------------------

  /**
   * D108: tasks are not read before the UI exists. The first caller loads the
   * task table, trims history and creates the engine; everybody else awaits the
   * same promise. Snapshots do **not** await this — the task centre fills in
   * when `tasks-loaded` arrives.
   */
  function requireEngine(): Promise<ReturnType<typeof createTaskEngine>> {
    if (enginePromise === null) {
      enginePromise = (async () => {
        await taskStore.load().catch((error) => {
          logger.warn('service', '加载任务记录失败', { error: describeErrorForLog(error) })
        })
        if (disposed) throw new YichuanError('internal', '服务正在关闭。', { action: 'none' })
        await taskStore.trim(config().advanced.completedTaskRetention).catch(() => undefined)
        if (engine === null) engine = createTaskEngine(engineDeps())
        emit({ type: 'snapshot-changed', reason: 'tasks-loaded' })
        return engine
      })()
    }
    return enginePromise
  }

  /**
   * The relay address is derived, never stored (D64): `<login>/yichuan-relay`,
   * where `login` is the managing account. Tasks use this to dispatch.
   */
  function relayPin(accountId?: string): { owner: string | null; repo: string | null; branch: string; version: number | null; configured: boolean } {
    const account = (accountId ? accountById(accountId) : null) ?? activeAccount()
    const owner = account?.user?.login ?? null
    return {
      owner,
      repo: owner !== null ? RELAY_REPO_NAME : null,
      branch: account?.relay.branch ?? 'main',
      version: account?.relay.version ?? null,
      configured: owner !== null && (account?.relay.deployedAt ?? null) !== null
    }
  }

  function clientsForAccount(accountId?: string): EngineClients {
    return {
      github: (pat) => githubAnonymous(pat),
      graph: () => graphClient(),
      odAccessToken: () => getAccessToken(),
      relayPin: () => relayPin(accountId),
      yicKey: () => relayKey(accountId),
      templateLoader
    }
  }

  function engineDeps(): TaskEngineDeps {
    const clients = clientsForAccount(activeAccount()?.id)
    return {
      paths,
      clock,
      logger,
      runner,
      archive,
      git,
      configStore,
      secretStore,
      patManager,
      clients,
      clientsFor: (accountId?: string) => clientsForAccount(accountId ?? activeAccount()?.id),
      patManagerForAccount: (accountId?: string) =>
        accountId ? patManagerFor(accountId) : patManager,
      taskHistoryLimit: () => config().advanced.completedTaskRetention,
      accountIdForTarget: (task) => {
        const object = task.objectId ? index.get(task.objectId) : null
        const objectAccountId = object ? accountForObject(object)?.id : undefined
        if (objectAccountId) return objectAccountId
        const owner = task.target ? parseGithubRemote(task.target.url)?.owner : null
        return owner ? accountForOwner(owner)?.id : undefined
      },
      probeAccountId: (object) => accountForObject(object)?.id,
      index,
      taskStore,
      emit,
      getActiveTaskIds: (objectId: string) =>
        (engine ? engine.list() : taskStore.list())
          .filter((task) => task.objectId === objectId && !isTerminalState(task.state))
          .map((task) => task.id),
      onTaskSettled: () => {
        void configStore.save(configStore.get()).catch(() => undefined)
      },
      probes,
      selfcheckSink: async (result: SelfCheckResult, accountId?: string) => {
        const account = accountId ? accountById(accountId) : activeAccount()
        if (account) await updateAccount(account.id, { relay: { ...account.relay, lastSelfCheck: result } })
      },
      appVersion: deps.appVersion
    }
  }

  // --- Service file / HTTP -------------------------------------------------

  async function loadServiceFile(): Promise<ServiceFile> {
    const existing = await readJsonStrict<ServiceFile>(paths.serviceFile)
    const token =
      existing && typeof existing.token === 'string' && /^[0-9a-f]{32}$/u.test(existing.token)
        ? existing.token
        : randomBytes(16).toString('hex')
    return {
      schema: SERVICE_SCHEMA,
      port: existing && typeof existing.port === 'number' ? existing.port : 0,
      token
    }
  }

  async function saveServiceFile(file: ServiceFile): Promise<void> {
    await ensureDir(path.dirname(paths.serviceFile))
    await writeJsonAtomic(paths.serviceFile, file)
    try {
      await fs.chmod(paths.serviceFile, 0o600)
    } catch {
      // Best effort (Windows ACLs are not POSIX modes).
    }
  }

  // --- Snapshot / settings -------------------------------------------------

  /**
   * Live PAT probe for one **explicit** account.
   *
   * The caller resolves the account before any await: probing through the
   * implicit "active account" let a concurrent switch/add file the result under
   * whatever account was active when the probe returned.
   */
  async function permissionStatesFor(accountId: string | null): Promise<PermissionReport> {
    if (!accountId || accountById(accountId) === null) {
      return { checkedAt: clock.now(), states: [], user: null }
    }
    try {
      return await patManagerFor(accountId).report(false)
    } catch {
      return { checkedAt: clock.now(), states: [], user: null }
    }
  }

  /**
   * D106: the persisted PAT report of one account. The first snapshot renders
   * this instead of waiting for a live probe; the probe then lands in the
   * background and emits `snapshot-changed`.
   */
  function persistedPermissionReport(accountId: string | null): PermissionReport {
    const account = accountId ? accountById(accountId) : null
    return {
      checkedAt: account?.lastCheckedAt ?? clock.now(),
      states: account?.permissions ?? [],
      user: account?.user ?? null
    }
  }

  async function onedriveCredentialStatus(): Promise<{
    authorized: boolean
    account: string | null
    expiresAt: number | null
  }> {
    const tokens = await readOdTokens()
    const account = config().onedrive.account
    return {
      authorized: tokens !== null && config().onedrive.authorizedAt !== null,
      account: account ? account.email ?? account.displayName : null,
      expiresAt: tokens?.expiresAt ?? null
    }
  }

  /**
   * Persist the live PAT probe against the account that was probed. Without
   * this the account tab only showed "now" while active and then fell back to
   * the old stored timestamp after switching away.
   */
  async function persistLivePermissionReport(report: PermissionReport, accountId?: string): Promise<void> {
    const account = accountId ? accountById(accountId) : activeAccount()
    if (!account) return
    const hasProbe = report.states.some((state) => state.checkedAt !== null) || report.user !== null
    if (!hasProbe) return
    const sameStates = JSON.stringify(account.permissions) === JSON.stringify(report.states)
    const sameUser =
      report.user === null
        ? true
        : account.user?.id === report.user.id && account.user?.login === report.user.login
    if (account.lastCheckedAt === report.checkedAt && sameStates && sameUser) return
    await updateAccount(account.id, {
      permissions: report.states,
      lastCheckedAt: report.checkedAt,
      ...(report.user !== null ? { user: report.user } : {})
    })
  }

  async function buildSnapshot(): Promise<AppSnapshot> {
    const cfg = config()
    // D108: the first snapshot (which only happens once the window exists)
    // starts loading the task table in the background; this snapshot keeps the
    // tasks it has and `tasks-loaded` refreshes the UI afterwards.
    if (enginePromise === null) {
      setImmediate(() => {
        if (disposed) return
        void requireEngine().catch((error) =>
          logger.warn('service', '后台加载任务记录失败', { error: describeErrorForLog(error) })
        )
      })
    }
    const tasks = taskStore.list()
    const objects = index.list()
    // D106: the first snapshot returns the **persisted** PAT report and probes
    // in the background. Waiting here meant every cold start stalled on two to
    // four GitHub requests (30s timeout each) before the UI could paint. The
    // probe is pinned to this account id (D102) and starts at most once per
    // account per session.
    const probedAccountId = activeAccount()?.id ?? null
    const report = persistedPermissionReport(probedAccountId)
    if (probedAccountId !== null && !permissionProbes.has(probedAccountId)) {
      permissionProbes.add(probedAccountId)
      void permissionStatesFor(probedAccountId)
        .then((live) => persistLivePermissionReport(live, probedAccountId))
        .then(() => emit({ type: 'snapshot-changed', reason: 'permissions' }))
        .catch((error) => {
          permissionProbes.delete(probedAccountId)
          logger.warn('service', '后台 PAT 检查失败', { error: describeErrorForLog(error) })
        })
    }
    const odStatus = await onedriveCredentialStatus()
    const active = activeAccount()
    const key = active ? await secretStore.get(SECRET_KEYS.relayKeyFor(active.id)).catch(() => null) : null
    const validRoots = await validWorkspaceRoots()
    const accountViews = await buildAccountViews()

    const objectViews = objects
      .slice()
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .map((object) => {
        const activeTaskIds = tasks
          .filter((task) => task.objectId === object.id && !isTerminalState(task.state))
          .map((task) => task.id)
        return {
          ...object,
          badge: deriveBadge(object, undefined, activeTaskIds),
          activeTaskIds,
          missing: missingObjects.has(object.id)
        }
      })

    return {
      app: {
        version: deps.appVersion,
        startedAt,
        dataDir: paths.dataDir,
        httpUrl: localInfo?.url ?? null
      },
      configured: {
        github: active !== null && active.user !== null,
        onedrive: odStatus.authorized,
        relay: active !== null && active.relay.deployedAt !== null && active.user !== null,
        workspace: validRoots.length > 0
      },
      github: {
        accounts: accountViews,
        activeAccountId: active?.id ?? null,
        user: active?.user ?? null,
        autoRefreshRepos: active?.autoRefreshRepos ?? false,
        remoteRepos: active ? readRepoCache(active.id) : null
      },
      onedrive: { account: cfg.onedrive.account, authorizedAt: cfg.onedrive.authorizedAt },
      relay: relaySummary(),
      relayDeployments: [...relayDeployJobs.values()].map((job) => ({ ...job })),
      relaySelfChecks: [...relaySelfCheckJobs.values()].map((job) => ({ ...job })),
      proxy: { ...cfg.proxy },
      workspace: { roots: cfg.workspace.roots, validRoots },
      notifications: { enabled: cfg.notifications.enabled },
      taskConcurrency: cfg.advanced.maxConcurrentTasks,
      taskHistoryLimit: cfg.advanced.completedTaskRetention,
      objects: objectViews,
      tasks,
      quota: cfg.onedrive.quota
        ? {
            used: cfg.onedrive.quota.used,
            total: cfg.onedrive.quota.total,
            remaining: cfg.onedrive.quota.remaining
          }
        : null,
      credentials: {
        github: report.states,
        onedrive: odStatus,
        relayKey: key !== null && key.length > 0
      },
      lastRefreshAt,
      busy: busyLabels()
    }
  }

  function busyLabels(): string[] {
    const labels = new Set<string>(busyOps)
    const tasks = taskStore.list().filter((task) => !isTerminalState(task.state))
    for (const task of tasks) labels.add(KIND_LABELS[task.kind] ?? '任务')
    return [...labels]
  }

  async function buildSettings(): Promise<SettingsView> {
    const cfg = config()
    const account = activeAccount()
    return {
      github: {
        apiBase: cfg.github.apiBase,
        user: account?.user?.login ?? null,
        autoRefreshRepos: account?.autoRefreshRepos ?? false
      },
      onedrive: {
        tenant: cfg.onedrive.tenant,
        account: cfg.onedrive.account?.email ?? cfg.onedrive.account?.displayName ?? null,
        authorizedAt: cfg.onedrive.authorizedAt
      },
      relay: {
        owner: relaySummary().owner,
        repo: relaySummary().repo,
        branch: account?.relay.branch ?? 'main',
        visibility: account?.relay.visibility ?? 'public',
        repoUrl: relaySummary().repoUrl
      },
      workspace: { roots: cfg.workspace.roots, validRoots: await validWorkspaceRoots() },
      proxy: { ...cfg.proxy },
      notifications: { enabled: cfg.notifications.enabled },
      advanced: cfg.advanced,
      dataDir: paths.dataDir,
      appVersion: deps.appVersion
    }
  }

  /** D109: push the proxy setting to the browser session (main-process side). */
  async function applyProxySetting(): Promise<void> {
    if (!deps.applyProxy) return
    try {
      await deps.applyProxy(config().proxy)
    } catch (error) {
      logger.warn('service', '应用代理设置失败', { error: describeErrorForLog(error) })
    }
  }

  /** D109: validate/normalize a proxy patch before persisting it. */
  function normalizeProxyPatch(current: ProxyConfig, patch: Partial<ProxyConfig>): ProxyConfig {
    const mode = patch.mode ?? current.mode
    if (mode !== 'system' && mode !== 'manual' && mode !== 'direct') {
      throw new YichuanError('invalid_request', '代理模式不合法。', { action: 'none' })
    }
    const host = (patch.host ?? current.host).trim()
    const port = patch.port ?? current.port
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new YichuanError('invalid_request', '代理端口必须是 0–65535 的整数。', { action: 'none' })
    }
    if (mode === 'manual') {
      if (host.length === 0) {
        throw new YichuanError('invalid_request', '手动代理需要填写地址。', { action: 'none' })
      }
      if (port <= 0) {
        throw new YichuanError('invalid_request', '手动代理需要填写端口。', { action: 'none' })
      }
    }
    return { mode, host, port }
  }

  async function withBusy<T>(label: string, action: () => Promise<T>): Promise<T> {
    busyOps.add(label)
    emit({ type: 'snapshot-changed', reason: 'busy' })
    try {
      return await action()
    } finally {
      busyOps.delete(label)
      emit({ type: 'snapshot-changed', reason: 'idle' })
    }
  }

  // --- Relay flows ---------------------------------------------------------

  /**
   * The relay creates `out/` on demand, but folder-create + upload-session can
   * race on a brand-new AppFolder (the first self-check then fails with
   * `od_error`). Create both transfer folders from the APP before dispatch;
   * this is idempotent and also makes the first self-check deterministic.
   */
  async function ensureTransferFolders(): Promise<void> {
    let step = 'appfolder'
    try {
      const graph = await graphClientWithToken(await getAccessToken())
      await graph.ensureAppFolder()
      step = 'in'
      await graph.ensureFolder('in')
      step = 'out'
      await graph.ensureFolder('out')
    } catch (error) {
      logger.warn('service', '准备 OneDrive 传输目录失败', {
        step,
        error: describeErrorForLog(error),
        detail: isYichuanError(error) ? error.detail ?? null : null
      })
    }
  }

  async function runPostDeploySelfCheck(accountId: string): Promise<RelaySummary> {
    const account = accountById(accountId)
    const relay = account?.relay ?? null
    const odOk = await hasOdTokens()
    const dispatchOk = await hasPatFor(accountId, 'repo.dispatch')
    if (!odOk || !dispatchOk) {
      const skipped: SelfCheckResult = {
        at: clock.now(),
        ok: false,
        version: relay?.version != null ? String(relay.version) : null,
        schema: relay?.schema ?? null,
        message: odOk ? '缺少派发凭据，已跳过自检。' : '尚未授权 OneDrive，已跳过自检。',
        durationMs: 0
      }
      if (account && relay) {
        await updateAccount(account.id, { relay: { ...relay, lastSelfCheck: skipped } })
      }
      emit({ type: 'snapshot-changed', reason: 'relay-selfcheck-skipped' })
      return relaySummaryFor(accountById(accountId))
    }
    const address = relaySummaryFor(accountById(accountId))
    if (!engine || address.owner === null || address.repo === null) {
      return relaySummaryFor(accountById(accountId))
    }
    try {
      await ensureTransferFolders()
      logger.info('service', '替身自检：派发 doctor 任务', { owner: address.owner, repo: address.repo })
      const task = await (await requireEngine()).enqueue({ kind: 'doctor', label: '自检', accountId })
      const settled = await (await requireEngine()).waitFor(task.id, 180_000)
      logger.info('service', '替身自检：结束', { state: settled.state, ok: settled.error === null })
    } catch (error) {
      logger.warn('service', '部署后自检任务失败', { error: describeErrorForLog(error) })
    }
    void ensureAvatars()
    emit({ type: 'snapshot-changed', reason: 'relay-selfcheck' })
    return relaySummaryFor(accountById(accountId))
  }

  function updateRelayDeployJob(accountId: string, patch: Partial<RelayDeployJob>): void {
    const job = relayDeployJobs.get(accountId)
    if (!job) return
    Object.assign(job, patch)
    emit({ type: 'snapshot-changed', reason: 'relay-deploy-progress' })
  }

  function updateRelaySelfCheckJob(accountId: string, patch: Partial<RelaySelfCheckJob>): void {
    const job = relaySelfCheckJobs.get(accountId)
    if (!job) return
    Object.assign(job, patch)
    emit({ type: 'snapshot-changed', reason: 'relay-selfcheck-progress' })
  }

  /**
   * D91: standalone self-check runs in the background with its own accountId.
   * The active account can switch immediately; each account has its own job.
   */
  async function runRelaySelfCheckJob(accountId: string): Promise<void> {
    try {
      logger.info('service', '替身自检：开始', { accountId })
      await ensureTransferFolders()
      const task = await (await requireEngine()).enqueue({ kind: 'doctor', label: '自检', accountId })
      const settled = await (await requireEngine()).waitFor(task.id, 180_000)
      const account = accountById(accountId)
      const stored = account?.relay.lastSelfCheck ?? null
      if (settled.state === 'done' && stored) {
        updateRelaySelfCheckJob(accountId, {
          state: 'done',
          finishedAt: clock.now(),
          result: stored,
          error: null
        })
        logger.info('service', '替身自检：结束', { state: settled.state, ok: stored.ok })
        return
      }
      const failed: SelfCheckResult = {
        at: clock.now(),
        ok: false,
        version: account?.relay.version != null ? String(account.relay.version) : null,
        schema: account?.relay.schema ?? null,
        message: settled.error?.message ?? (settled.state === 'done' ? '自检完成但未收到结果。' : '自检未完成。'),
        durationMs: stotedDuration(settled)
      }
      updateRelaySelfCheckJob(accountId, {
        state: 'failed',
        finishedAt: clock.now(),
        result: failed,
        error:
          settled.error ??
          new YichuanError('internal', failed.message ?? '自检未完成。', { action: 'deploy_relay' }).toTaskError()
      })
      logger.warn('service', '替身自检：未通过', { state: settled.state, error: failed.message })
    } catch (error) {
      const normalized = isYichuanError(error) ? error : toYichuanError(error)
      logger.warn('service', '替身自检失败', { error: describeErrorForLog(error) })
      updateRelaySelfCheckJob(accountId, {
        state: 'failed',
        finishedAt: clock.now(),
        error: normalized.toTaskError()
      })
    }
  }

  /** D85: the deployment survives an active-account switch; accountId is captured. */
  async function runRelayDeployJob(accountId: string): Promise<void> {
    try {
      logger.info('service', '部署替身：开始', { accountId })
      updateRelayDeployJob(accountId, { stage: 'prepare', note: '准备替身部署' })
      await relayDeployer(accountId).deploy((stage, note) => {
        updateRelayDeployJob(accountId, { stage, note: note ?? '' })
      })
      logger.info('service', '部署替身：仓库与 secret 就绪，开始自检', { accountId })
      updateRelayDeployJob(accountId, { stage: 'selfcheck', note: '部署后自检' })
      const summary = await runPostDeploySelfCheck(accountId)
      updateRelayDeployJob(accountId, {
        state: 'done',
        finishedAt: clock.now(),
        summary,
        note: '替身部署完成'
      })
      logger.info('service', '部署替身：完成', {
        configured: summary.configured,
        selfCheck: summary.lastSelfCheck?.ok ?? null
      })
    } catch (error) {
      const normalized = isYichuanError(error) ? error : toYichuanError(error)
      logger.warn('service', '部署替身失败', { error: describeErrorForLog(error) })
      updateRelayDeployJob(accountId, {
        state: 'failed',
        finishedAt: clock.now(),
        error: normalized.toTaskError(),
        note: normalized.message
      })
    }
  }

  // --- Doctor --------------------------------------------------------------

  async function checkSection(
    name: string,
    fallbackAction: DoctorSection['action'],
    probe: () => Promise<string>
  ): Promise<DoctorSection> {
    try {
      const detail = await probe()
      return { name, ok: true, detail, action: 'none' }
    } catch (error) {
      const normalized = isYichuanError(error) ? error : toYichuanError(error)
      return {
        name,
        ok: false,
        detail: normalized.detail ? `${normalized.message}（${normalized.detail}）` : normalized.message,
        action: normalized.action ?? fallbackAction
      }
    }
  }

  // --- Object building -----------------------------------------------------

  function toRemoteViews(remotes: Array<{ name: string; url: string }>): RemoteView[] {
    return remotes.map((remote) => {
      const parsed = parseGithubRemote(remote.url)
      return {
        name: remote.name,
        url: sanitizeRemoteUrl(remote.url),
        githubFullName: parsed ? `${parsed.owner}/${parsed.repo}` : null
      }
    })
  }

  /**
   * A remote URL may contain credentials; strip them from anything already on
   * disk so they never reach the UI or later backups.
   */
  /** D74: repos whose remote is not GitHub default to the git transport. */
  async function migrateTransports(): Promise<void> {
    for (const object of index.list()) {
      if (object.kind !== 'repo' || object.transport !== undefined) continue
      // D79: a repo with *any* GitHub remote can use relay; only a repo with
      // no GitHub route at all defaults to git.
      const hasGithub = object.remote !== null || (object.remotes ?? []).some((remote) => remote.githubFullName !== null)
      if (hasGithub || (object.remotes?.length ?? 0) === 0) continue
      try {
        await index.update(object.id, { transport: 'git' })
      } catch (error) {
        logger.warn('service', '设置默认传输路径失败', { objectId: object.id, error: describeErrorForLog(error) })
      }
    }
  }

  async function migrateRemoteCredentials(): Promise<void> {
    for (const object of index.list()) {
      const remotes = object.remotes ?? []
      const dirty = remotes.some((remote) => sanitizeRemoteUrl(remote.url) !== remote.url)
      const remoteDirty = object.remote !== null && sanitizeRemoteUrl(object.remote.url) !== object.remote.url
      if (!dirty && !remoteDirty) continue
      try {
        await index.update(object.id, {
          remotes: remotes.map((remote) => ({ ...remote, url: sanitizeRemoteUrl(remote.url) })),
          ...(remoteDirty && object.remote
            ? { remote: { ...object.remote, url: sanitizeRemoteUrl(object.remote.url) } }
            : {})
        })
      } catch (error) {
        logger.warn('service', '清洗远端 URL 失败', { objectId: object.id, error: describeErrorForLog(error) })
      }
    }
  }
  /** D74/D79: per-repo override wins; otherwise the global setting decides. */
  function effectiveTransport(object: ObjectRecord | undefined, targetUrl?: string | null): TransportMode {
    // D75/D79: relay is GitHub-only. A non-GitHub target always falls back to
    // git, regardless of the stored/global preference.
    if (targetUrl && !parseGithubRemote(targetUrl)) return 'git'
    const own = object?.transport
    if (own === 'relay' || own === 'git') return own
    return 'relay'
  }

  interface BranchRoute {
    branch: string
    remoteName: string | null
    remoteUrl: string | null
    remoteBranch: string
    github: { owner: string; repo: string; url: string } | null
  }

  /**
   * D79: the target of a branch operation is the remote its upstream lives on,
   * not necessarily `object.remote` (which is the primary/default remote).
   */
  async function resolveBranchRoute(object: ObjectRecord, localBranch: string): Promise<BranchRoute> {
    const upstreams = object.kind === 'repo' ? await git.upstreams(object.path).catch(() => []) : []
    const mapping = upstreams.find((entry) => entry.name === localBranch) ?? null
    const remoteView = mapping
      ? object.remotes?.find((entry) => entry.name === mapping.remote) ?? null
      : null
    const fallbackUrl = object.remote?.url ?? object.remotes?.[0]?.url ?? null
    const remoteUrl = remoteView?.url ?? fallbackUrl
    const cleaned = remoteUrl ? sanitizeRemoteUrl(remoteUrl) : null
    const parsed = cleaned ? parseGithubRemote(cleaned) : null
    return {
      branch: localBranch,
      remoteName: remoteView?.name ?? mapping?.remote ?? object.remotes?.[0]?.name ?? null,
      remoteUrl: cleaned,
      remoteBranch: mapping?.branch ?? localBranch,
      github: parsed
        ? { owner: parsed.owner, repo: parsed.repo, url: canonicalGitUrl(parsed.owner, parsed.repo) }
        : null
    }
  }
  async function buildRepoRecord(inputPath: string): Promise<ObjectRecord> {
    const resolved = path.resolve(inputPath)
    const stat = await fs.stat(resolved).catch(() => null)
    if (!stat || !stat.isDirectory()) {
      throw new YichuanError('invalid_request', '目录不存在，请检查路径。', { action: 'check_target' })
    }
    const inspected = await inspectRepo({ path: resolved, git, clock })
    if (!inspected.isRepo) {
      throw new YichuanError('invalid_request', '该目录不是 git 仓库。', { action: 'check_target' })
    }
    const now = clock.now()
    const remote = inspected.remote
    return {
      id: newObjectId(now),
      kind: 'repo',
      name: path.basename(resolved),
      path: resolved,
      remote,
      remoteCount: inspected.remotes.length,
      remotes: toRemoteViews(inspected.remotes),
      target: null,
      bases: {},
      currentBranch: inspected.currentBranch,
      addedAt: now,
      lastActivityAt: now,
      lastProbe: null,
      credentialMode: 'account',
      remoteKey: remote ? `${remote.owner}/${remote.repo}`.toLowerCase() : null
    }
  }

  async function readPublishTarget(directory: string): Promise<PublishTarget | null> {
    const file = await readPublishFile(directory)
    if (!file) return null
    const parsed = parseGithubRemote(file.remote)
    if (!parsed) {
      throw new YichuanError('invalid_request', '.yic/publish 的 remote 不是 GitHub 地址。', {
        action: 'fix_workspace',
        detail: file.remote
      })
    }
    const ref = fullRef(file.branch)
    if (!ref) {
      throw new YichuanError('invalid_request', '.yic/publish 的 branch 无效。', {
        action: 'fix_workspace',
        detail: file.branch
      })
    }
    return {
      owner: parsed.owner,
      repo: parsed.repo,
      url: canonicalGitUrl(parsed.owner, parsed.repo),
      ref
    }
  }

  /**
   * Re-read everything that belongs to the directory itself:
   * - `kind` from a direct `.git` marker,
   * - remotes/current branch from git,
   * - publish target from `.yic/publish`,
   * - display name from the directory basename.
   *
   * APP-owned fields (id/path/transport/bases/lastProbe/timestamps) are kept.
   */
  async function refreshObjectMetadata(record: ObjectRecord): Promise<ObjectRecord> {
    const resolved = path.resolve(record.path)
    const name = path.basename(resolved)
    let kind: ObjectRecord['kind'] = 'dir'
    let remote: ObjectRecord['remote'] = null
    let remotes: RemoteView[] = []
    let currentBranch: string | null = null
    let target: PublishTarget | null = null

    if (record.path.startsWith('remote://')) {
      const fullName = record.path.slice('remote://'.length)
      const [owner, repo] = fullName.split('/')
      if (owner && repo) {
        kind = 'repo'
        remote = { owner, repo, url: canonicalGitUrl(owner, repo) }
        remotes = toRemoteViews([{ name: 'origin', url: remote.url }])
      }
    } else {
      const stat = await fs.stat(resolved).catch(() => null)
      if (stat?.isDirectory()) {
        const gitMarker = await fs.stat(path.join(resolved, '.git')).catch(() => null)
        if (gitMarker) {
          try {
            const inspected = await inspectRepo({ path: resolved, git, clock })
            if (inspected.isRepo) {
              kind = 'repo'
              remote = inspected.remote
              remotes = toRemoteViews(inspected.remotes)
              currentBranch = inspected.currentBranch
            }
          } catch (error) {
            logger.warn('service', '读取本地 git 信息失败', {
              objectId: record.id,
              error: describeErrorForLog(error)
            })
          }
        }
        try {
          target = await readPublishTarget(resolved)
        } catch (error) {
          logger.warn('service', '读取 .yic/publish 失败', {
            objectId: record.id,
            error: describeErrorForLog(error)
          })
        }
      }
    }

    const kindChanged = kind !== record.kind
    return {
      ...record,
      kind,
      name,
      remote,
      ...(kind === 'repo'
        ? { remoteCount: remotes.length, remotes, currentBranch }
        : { remoteCount: 0, remotes: [], currentBranch: null }),
      target,
      ...(kindChanged ? { lastProbe: null } : {}),
      credentialMode: 'account',
      remoteKey: remote ? `${remote.owner}/${remote.repo}`.toLowerCase() : null
    }
  }

  /**
   * D88: register one local directory. Manual adds and drag/drop pass
   * `markNew=false`; the automatic workspace scan passes `true` so the card can
   * show a persisted 「新增」 badge until the user opens it.
   */
  async function addLocalObjectAt(resolved: string, markNew: boolean): Promise<ObjectRecord> {
    const stat = await fs.stat(resolved).catch(() => null)
    if (!stat || !stat.isDirectory()) {
      throw new YichuanError('invalid_request', '目录不存在，请检查路径。', { action: 'check_target' })
    }
    const now = clock.now()
    const record = await refreshObjectMetadata({
      id: newObjectId(now),
      kind: 'dir',
      name: path.basename(resolved),
      path: resolved,
      remote: null,
      remoteCount: 0,
      remotes: [],
      target: null,
      bases: {},
      currentBranch: null,
      addedAt: now,
      lastActivityAt: now,
      ...(markNew ? { isNew: true } : {}),
      lastProbe: null,
      credentialMode: 'account',
      remoteKey: null
    })
    const added = await index.add(record)
    emit({ type: 'object-updated', object: added })
    emit({ type: 'snapshot-changed', reason: 'object-added' })
    return added
  }

  /**
   * D99: workspace roots are a list. Trim, resolve and dedupe (case-insensitive
   * on Windows); the result is what gets persisted, so a temporarily missing
   * drive keeps its entry instead of silently dropping out of the config.
   */
  function normalizeWorkspaceRoots(values: readonly string[]): string[] {
    const seen = new Set<string>()
    const roots: string[] = []
    for (const value of values) {
      if (typeof value !== 'string') continue
      const trimmed = value.trim()
      if (trimmed.length === 0) continue
      const resolved = path.resolve(trimmed)
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
      if (seen.has(key)) continue
      seen.add(key)
      roots.push(resolved)
    }
    return roots
  }

  /** Case-insensitive identity on Windows, verbatim elsewhere. */
  function localPathKey(target: string): string {
    return process.platform === 'win32' ? target.toLowerCase() : target
  }

  /**
   * Roots to show in the sidebar. Answers come from the last verification scan.
   *
   * D104/D107: snapshot building runs on every service event, so it must not
   * touch the filesystem (a sleeping network share would stall the whole
   * window). Before the first scan the configured roots are shown optimistically;
   * the verification that runs when the library page opens replaces this list
   * (and drops a root whose drive is gone).
   */
  async function validWorkspaceRoots(): Promise<string[]> {
    const roots = config().workspace.roots
    if (workspaceRootsCache && sameStringList(workspaceRootsCache.roots, roots)) {
      return workspaceRootsCache.valid
    }
    return roots
  }

  function sameStringList(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index])
  }

  /**
   * D104: **light scan** — `readdir` each workspace root, register genuinely new
   * first-level directories (deep scan on those only), and mark libraries whose
   * directory disappeared. Existing libraries are never re-inspected here:
   * their kind/remote/branch changes through Yichuan or through the manual
   * refresh (which is a deep scan).
   *
   * D106: concurrent callers join the in-flight scan instead of returning an
   * empty result, so `scanWorkspaceLightly()` is deterministic.
   */
  async function lightScanWorkspace(): Promise<{ added: number; missing: number }> {
    if (disposed) return { added: 0, missing: missingObjects.size }
    if (lightScanPromise !== null) return lightScanPromise
    lightScanPromise = runLightScan().finally(() => {
      lightScanPromise = null
    })
    return lightScanPromise
  }

  async function runLightScan(): Promise<{ added: number; missing: number }> {
    try {
      const roots = config().workspace.roots
      const discovered = await discoverWorkspaceEntries(roots)
      workspaceRootsCache = { roots: [...roots], valid: discovered.roots }
      const present = new Set(discovered.entries.map((entry) => localPathKey(entry.path)))

      let added = 0
      for (const entry of discovered.entries) {
        if (index.findByPath(entry.path)) continue
        try {
          await addLocalObjectAt(entry.path, true)
          added += 1
        } catch (error) {
          if (isYichuanError(error) && /已登记/u.test(error.message)) continue
          logger.warn('service', '自动扫描登记目录失败', {
            path: entry.path,
            error: describeErrorForLog(error)
          })
        }
      }

      // A scanned entry is present by construction; everything else (manual
      // adds deep inside a workspace, libraries outside every workspace) needs
      // exactly one existence check.
      const nextMissing = new Set<string>()
      for (const record of index.list()) {
        if (record.path.startsWith('remote://')) continue
        if (present.has(localPathKey(record.path))) continue
        const stat = await fs.stat(record.path).catch(() => null)
        if (!stat?.isDirectory()) nextMissing.add(record.id)
      }
      const missingChanged =
        nextMissing.size !== missingObjects.size || [...nextMissing].some((id) => !missingObjects.has(id))
      missingObjects.clear()
      for (const id of nextMissing) missingObjects.add(id)

      if (added > 0) {
        logger.info('service', '自动扫描新增本地库', { count: added, roots: roots.length })
      }
      if (added > 0 || missingChanged) {
        emit({ type: 'snapshot-changed', reason: 'workspace-scan' })
      }
      return { added, missing: nextMissing.size }
    } catch (error) {
      logger.warn('service', '轻度扫描工作区失败', { error: describeErrorForLog(error) })
      return { added: 0, missing: missingObjects.size }
    }
  }

  /** Is `target` inside `root` (inclusive of the root itself)? */
  function isUnderPath(target: string, root: string): boolean {
    const child = localPathKey(path.resolve(target))
    const parent = localPathKey(path.resolve(root)).replace(/[\\/]+$/u, '')
    return child === parent || child.startsWith(`${parent}${path.sep}`) || child.startsWith(`${parent}/`)
  }

  /** D110: run at most `limit` workers; used for per-repo remote probes. */
  async function mapLimit<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
    let cursor = 0
    const runners = new Array(Math.min(Math.max(1, limit), Math.max(1, items.length))).fill(null).map(async () => {
      for (;;) {
        const position = cursor
        cursor += 1
        if (position >= items.length) return
        await worker(items[position] as T)
      }
    })
    await Promise.all(runners)
  }

  /** D105: true when at least one stored object predates the metadata cache. */
  function objectRowsLackMetadata(): boolean {
    try {
      const rows = database.prepare('SELECT data FROM objects').all() as Array<{ data: string }>
      return rows.some((row) => {
        try {
          return typeof (JSON.parse(row.data) as { kind?: unknown }).kind !== 'string'
        } catch {
          return false
        }
      })
    } catch {
      return false
    }
  }

  async function refreshObjectById(id: string): Promise<ObjectRecord> {
    const record = index.get(id)
    if (!record) throw new YichuanError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
    const next = await refreshObjectMetadata(record)
    const unchanged =
      next.kind === record.kind &&
      next.name === record.name &&
      next.currentBranch === record.currentBranch &&
      next.remoteKey === record.remoteKey &&
      JSON.stringify(next.remote) === JSON.stringify(record.remote) &&
      JSON.stringify(next.remotes) === JSON.stringify(record.remotes) &&
      JSON.stringify(next.target) === JSON.stringify(record.target) &&
      next.lastProbe === record.lastProbe
    return unchanged ? record : index.update(record.id, next)
  }

  async function refreshAllObjectMetadata(): Promise<boolean> {    let changed = false
    for (const record of index.list().slice()) {
      try {
        const next = await refreshObjectMetadata(record)
        const derivedChanged =
          next.kind !== record.kind ||
          next.name !== record.name ||
          next.currentBranch !== record.currentBranch ||
          next.remoteKey !== record.remoteKey ||
          JSON.stringify(next.remote) !== JSON.stringify(record.remote) ||
          JSON.stringify(next.remotes) !== JSON.stringify(record.remotes) ||
          JSON.stringify(next.target) !== JSON.stringify(record.target) ||
          next.lastProbe !== record.lastProbe
        if (derivedChanged) {
          await index.update(record.id, next)
          changed = true
        }
      } catch (error) {
        logger.warn('service', '刷新对象元数据失败', {
          objectId: record.id,
          error: describeErrorForLog(error)
        })
      }
    }
    return changed
  }

  /**
   * One-way migration from index schema 1: a publish target that used to live
   * only in `index.json` is written to `.yic/publish`. The file wins if it
   * already exists; the index copy is then discarded by the next refresh.
   */
  async function migratePublishTargets(): Promise<void> {
    for (const record of index.list()) {
      if (!record.target || record.path.startsWith('remote://')) continue
      const resolved = path.resolve(record.path)
      try {
        const existing = await readPublishFile(resolved)
        if (existing) continue
        await writePublishFile(resolved, {
          remote: record.target.url,
          branch: record.target.ref.replace(/^refs\/heads\//u, '')
        })
      } catch (error) {
        logger.warn('service', '迁移发布目标到 .yic 失败', {
          objectId: record.id,
          error: describeErrorForLog(error)
        })
      }
    }
  }

  async function fetchRemoteReposCache(): Promise<GithubRepoCache> {
    const account = activeAccount()
    if (!account) {
      throw new YichuanError('not_configured', '尚未添加 GitHub 账号。请到 设置 → 账号 添加。', {
        action: 'open_settings'
      })
    }
    const pat = await requirePat('github.read', '读取 GitHub 仓库列表所需 PAT')
    const repos = await githubAnonymous(pat).listOwnerRepos()
    // D84: refreshing the repo list must not discard already-fetched branch
    // lists; keep the per-repo branch cache for repos that still exist.
    const previous = new Map(
      (readRepoCache(account.id)?.repos ?? []).map((repo) => [
        `${repo.owner}/${repo.name}`.toLowerCase(),
        repo
      ])
    )
    const merged = repos.map((repo) => {
      const old = previous.get(`${repo.owner}/${repo.name}`.toLowerCase())
      return old?.branches
        ? { ...repo, branches: old.branches, branchesFetchedAt: old.branchesFetchedAt }
        : repo
    })
    const cache: GithubRepoCache = { fetchedAt: clock.now(), repos: merged }
    writeRepoCache(account.id, cache)
    return cache
  }

  /**
   * Daily cache refresh for the GitHub library, **per account** (D66). The UI
   * always paints the cache first; this only runs when the account has the
   * setting on and its cache is older than a day (or missing).
   */
  async function maybeAutoRefreshRemoteRepos(): Promise<void> {
    const account = activeAccount()
    if (!account || !account.autoRefreshRepos) return
    const now = clock.now()
    const cache = readRepoCache(account.id)
    if (cache && now - cache.fetchedAt < DAY_MS) return
    if (now - lastAutoRepoAttemptAt < DAY_MS) return
    lastAutoRepoAttemptAt = now
    try {
      await fetchRemoteReposCache()
      emit({ type: 'snapshot-changed', reason: 'github-repos-auto-refreshed' })
    } catch (error) {
      logger.warn('service', '自动更新 GitHub 仓库列表失败', { error: describeErrorForLog(error) })
    }
  }

  // --- Task filtering ------------------------------------------------------

  function filterTasks(filter?: TaskListFilter): TaskRecord[] {
    let tasks = taskStore.list()
    if (filter?.objectId) tasks = tasks.filter((task) => task.objectId === filter.objectId)
    if (filter?.kind) tasks = tasks.filter((task) => task.kind === filter.kind)
    if (filter?.state === 'active') tasks = tasks.filter((task) => !isTerminalState(task.state))
    else if (filter?.state === 'done') tasks = tasks.filter((task) => task.state === 'done')
    else if (filter?.state === 'failed') {
      tasks = tasks.filter((task) => task.state === 'failed' || task.state === 'invalid')
    }
    if (filter?.limit && filter.limit > 0) tasks = tasks.slice(0, filter.limit)
    return tasks
  }

  /**
   * D66: v1 kept one flat PAT namespace (`github.pat.<item>`) and one relay key
   * (`relay.yicKey`). Move them under the first account and delete the old keys,
   * so an upgrade keeps the user's PATs instead of silently losing them.
   */
  async function runLegacySecretMigration(): Promise<void> {
    try {
      const keys = await secretStore.keys()
      const hasLegacy =
        keys.includes(SECRET_KEYS.legacyRelayKey) || keys.some((key) => key.startsWith(SECRET_KEYS.legacyPatPrefix))
      if (!hasLegacy) return
      // Move them onto whichever account exists; create the migrated one if the
      // config was a v1 file that produced no account (shouldn't happen, but the
      // secrets must never be orphaned).
      let account = activeAccount()
      if (account === null) {
        account = defaultAccount(LEGACY_ACCOUNT_ID)
        await configStore.update({ github: { accounts: [account], activeAccountId: account.id } })
      }
      const migrated = await migrateLegacySecrets(secretStore, account.id)
      logger.info('service', '已将旧版凭据迁移到账号', {
        accountId: account.id,
        pats: migrated.pats,
        relay: migrated.relay
      })
    } catch (error) {
      logger.warn('service', '旧版凭据迁移失败', { error: describeErrorForLog(error) })
    }
  }

  // --- D81 batch helpers ---------------------------------------------------

  function newBatchId(): string {
    return `batch_${newTxnId(clock.now())}`
  }

  async function recordSkippedTask(input: {
    batchId: string
    batchLabel: string
    kind: TaskRecord['kind']
    objectId?: string | null
    objectName: string
    reason: string
    target?: TaskRecord['target']
    accountId?: string
  }): Promise<TaskRecord> {
    const now = clock.now()
    const task: TaskRecord = {
      id: newTxnId(now),
      kind: input.kind,
      transport: 'relay',
      direction: isUplink(input.kind) ? 'uplink' : 'downlink',
      objectId: input.objectId ?? null,
      objectName: input.objectName,
      target: input.target ?? null,
      base: null,
      targetSha: null,
      state: 'skipped',
      phase: 'cleanup',
      createdAt: now,
      updatedAt: now,
      dispatchedAt: null,
      finishedAt: now,
      runId: null,
      runUrl: null,
      runStatus: null,
      runConclusion: null,
      package: null,
      od: { in: null, out: null },
      options: {},
      author: null,
      progress: { note: `跳过：${input.reason}` },
      error: null,
      attempts: 0,
      lastCheckedAt: null,
      applied: null,
      batchId: input.batchId,
      batchLabel: input.batchLabel,
      ...(input.accountId ? { accountId: input.accountId } : {})
    }
    try {
      await taskStore.add(task)
      emit({ type: 'task-updated', task })
      emit({ type: 'snapshot-changed', reason: 'batch-skipped' })
    } catch (error) {
      logger.warn('service', '记录跳过项失败', { error: describeErrorForLog(error) })
    }
    return task
  }

  function batchQueued(key: string, name: string, tasks: TaskRecord[]): BatchItemResult {
    return { key, name, state: 'queued', taskIds: tasks.map((task) => task.id) }
  }

  function batchSkipped(key: string, name: string, reason: string): BatchItemResult {
    return { key, name, state: 'skipped', taskIds: [], reason }
  }

  function batchFailed(key: string, name: string, reason: string): BatchItemResult {
    return { key, name, state: 'failed', taskIds: [], reason }
  }

  function reasonOf(error: unknown): string {
    if (isYichuanError(error)) return error.message
    return error instanceof Error ? error.message : String(error)
  }

  // --- The service object --------------------------------------------------

  /** D76: 30s cache of remote branch lists for the pull dialog. */
  const remoteBranchCache = new Map<string, { at: number; branches: RemoteBranchView[] }>()

  async function fetchRemoteBranchesFromApi(owner: string, repo: string): Promise<RemoteBranchView[]> {
    const pat = await requirePatFor(
      accountForOwner(owner)?.id,
      'github.read',
      '读取远端分支列表'
    )
    const client = githubAnonymous(pat)
    const repoInfo = await client.getRepo(owner, repo).catch(() => null)
    const refs = await client.listRefs(owner, repo)
    const defaultRef = repoInfo?.defaultBranch ? `refs/heads/${repoInfo.defaultBranch}` : null
    return refs
      .filter((ref) => ref.type === 'branch')
      .map((ref) => ({
        name: ref.ref.replace(/^refs\/heads\//u, ''),
        ref: ref.ref,
        sha: ref.sha,
        isDefault: ref.ref === defaultRef
      }))
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name))
  }

  /** D84: persist the latest branch list inside the account repo cache. */
  async function persistRemoteBranches(
    owner: string,
    repo: string,
    branches: RemoteBranchView[]
  ): Promise<void> {
    const account = accountForOwner(owner) ?? activeAccount()
    const cache = account ? readRepoCache(account.id) : null
    if (!account || !cache) return
    const wanted = `${owner}/${repo}`.toLowerCase()
    const fetchedAt = clock.now()
    const repos = cache.repos.map((entry) =>
      `${entry.owner}/${entry.name}`.toLowerCase() === wanted
        ? { ...entry, branches, branchesFetchedAt: fetchedAt }
        : entry
    )
    writeRepoCache(account.id, { ...cache, repos })
  }

  async function loadRemoteBranches(
    owner: string,
    repo: string,
    force: boolean
  ): Promise<RemoteBranchView[]> {
    const cacheKey = `${owner}/${repo}`.toLowerCase()
    const now = clock.now()
    if (!force) {
      // D76: a short memory cache keeps dialogs from hammering the API.
      const hit = remoteBranchCache.get(cacheKey)
      if (hit && now - hit.at < 30_000) return hit.branches
      const cacheAccount = accountForOwner(owner) ?? activeAccount()
      const cachedRepo = cacheAccount
        ? readRepoCache(cacheAccount.id)?.repos.find(
            (entry) => `${entry.owner}/${entry.name}`.toLowerCase() === cacheKey
          )
        : undefined
      if (
        cachedRepo?.branches &&
        cachedRepo.branchesFetchedAt !== null &&
        cachedRepo.branchesFetchedAt !== undefined &&
        now - cachedRepo.branchesFetchedAt < 30_000
      ) {
        return cachedRepo.branches
      }
    }
    const branches = await fetchRemoteBranchesFromApi(owner, repo)
    remoteBranchCache.set(cacheKey, { at: now, branches })
    await persistRemoteBranches(owner, repo, branches)
    return branches
  }


  const service: YichuanService = {
    async init() {
      await configStore.load()
      // D109: apply the proxy before any API client is used.
      await applyProxySetting()
      await migrateRepoCacheFromConfig()
      await runLegacySecretMigration()
      await index.load()
      // D107: `.yic/publish` reads are disk work; the publish target is already
      // cached in the index (D105), so this migration runs in the background.
      setImmediate(() => {
        if (disposed) return
        void migratePublishTargets().catch((error) =>
          logger.warn('service', '迁移发布目标到 .yic 失败', { error: describeErrorForLog(error) })
        )
      })
      // D107: startup reads only the app config and the object list. No workspace
      // traversal happens here — the library page verifies with readdir/exists
      // when it opens, and the 30s timer keeps it fresh afterwards. The D105
      // metadata upgrade check is a background task for the same reason.
      setImmediate(() => {
        if (disposed) return
        if (!objectRowsLackMetadata()) return
        void refreshAllObjectMetadata()
          .then(() => index.save())
          .catch((error) =>
            logger.warn('service', '升级后重建库信息失败', { error: describeErrorForLog(error) })
          )
      })
      await index.save().catch(() => undefined)

      serviceFile = await loadServiceFile()

      const port = config().advanced.httpPort
      const server = createLocalHttpServer({
        service,
        token: serviceFile.token,
        port,
        clock,
        logger
      })
      const started = await server.start()
      httpServer = server
      localInfo = {
        host: '127.0.0.1',
        port: started.port,
        token: serviceFile.token,
        url: started.url
      }
      serviceFile = { ...serviceFile, port: started.port }
      await saveServiceFile(serviceFile)
      emit({ type: 'snapshot-changed', reason: 'init' })

      const identity = {
        version: deps.appVersion,
        startedAt,
        dataDir: paths.dataDir,
        httpUrl: localInfo.url
      }

      // D105: basic attributes (kind / remote / branch / publish target) are
      // cached in SQLite, so startup never re-inspects every library. Remote refs
      // are re-read on demand (probe, task, manual refresh).
      void migrateTransports().catch((error) =>
        logger.warn('service', '设置默认传输路径失败', { error: describeErrorForLog(error) })
      )
      void migrateRemoteCredentials().catch((error) =>
        logger.warn('service', '清洗远端 URL 失败', { error: describeErrorForLog(error) })
      )
      void maybeAutoRefreshRemoteRepos()
      // D68: avatars are fetched through the relay; give startup a moment so
      // the accounts have their user info loaded before queueing downloads.
      const avatarTimer = setTimeout(() => void ensureAvatars(), 3_000)
      avatarTimer.unref?.()
      autoRepoRefreshTimer = setInterval(() => {
        void maybeAutoRefreshRemoteRepos()
      }, 60 * 60 * 1000)
      autoRepoRefreshTimer.unref?.()
      workspaceScanTimer = setInterval(() => {
        void lightScanWorkspace()
      }, WORKSPACE_SCAN_INTERVAL_MS)
      workspaceScanTimer.unref?.()
      return identity
    },

    async dispose() {
      if (disposed) return
      disposed = true
      if (autoRepoRefreshTimer !== null) {
        clearInterval(autoRepoRefreshTimer)
        autoRepoRefreshTimer = null
      }
      if (workspaceScanTimer !== null) {
        clearInterval(workspaceScanTimer)
        workspaceScanTimer = null
      }
      await httpServer?.stop().catch(() => undefined)
      httpServer = null
      // D108: let an in-flight lazy task load settle before the database closes.
      await enginePromise?.catch(() => undefined)
      await engine?.dispose().catch(() => undefined)
      engine = null
      await taskStore.save().catch(() => undefined)
      await index.save().catch(() => undefined)
      try {
        database.close()
      } catch {
        // Already closed or never opened.
      }
      listeners.clear()
      localInfo = null
    },

    async snapshot() {
      return buildSnapshot()
    },

    subscribe(listener: (event: ServiceEvent) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    busy() {
      return busyLabels()
    },

    localServiceInfo() {
      return localInfo
    },

    /** Cached avatar bytes as data URLs, keyed by account id (D68). */
    async listAvatars(): Promise<Record<string, string>> {
      return avatarDataUrls()
    },

    // --- accounts (D66) ----------------------------------------------------
    async listAccounts(): Promise<AccountView[]> {
      return buildAccountViews()
    },

    /** Create an empty account slot and make it active. */
    async addAccount(label?: string): Promise<AccountView[]> {
      const account = defaultAccount(createAccountId(), label?.trim() ?? '')
      const next = [...accounts(), account]
      await configStore.update({ github: { accounts: next, activeAccountId: account.id } })
      emit({ type: 'snapshot-changed', reason: 'account-added' })
      return buildAccountViews()
    },

    async renameAccount(id: string, label: string): Promise<AccountView[]> {
      const trimmed = label.trim()
      if (trimmed.length > 64) {
        throw new YichuanError('invalid_request', '账号名称太长（最多 64 个字符）。', {
          action: 'none',
          detail: `label length ${trimmed.length}`
        })
      }
      await updateAccount(id, { label: trimmed })
      return buildAccountViews()
    },

    /**
     * Switch the active account. Tasks are serialised in v1 and their relay
     * identity is resolved at dispatch time, so switching while something is in
     * flight would retarget it — refuse instead of silently doing the wrong thing.
     */
    async switchAccount(id: string): Promise<AccountView[]> {
      if (accountById(id) === null) {
        throw new YichuanError('invalid_request', '账号不存在。', { action: 'none', detail: `unknown account ${id}` })
      }
      // D85: tasks and deployments carry their own accountId, so switching the
      // active account cannot redirect them. Only legacy tasks without an
      // account binding need to finish first.
      const active = taskStore
        .list()
        .filter((task) => !isTerminalState(task.state) && task.accountId === undefined)
      if (active.length > 0) {
        throw new YichuanError('invalid_request', '有未绑定账号的任务正在进行，等它们结束后再切换账号。', {
          action: 'none',
          detail: `${active.length} active unbound task(s)`
        })
      }
      // Persist the outgoing account's live probe before it stops being active;
      // otherwise its tab would jump back to the last stored timestamp.
      const previous = activeAccount()
      if (previous) {
        const report = await permissionStatesFor(previous.id)
        await persistLivePermissionReport(report, previous.id).catch(() => undefined)
      }
      await configStore.update({ github: { activeAccountId: id } })
      emit({ type: 'snapshot-changed', reason: 'account-switched' })
      return buildAccountViews()
    },

    /** Remove an account and every secret that belongs to it. */
    async removeAccount(id: string): Promise<AccountView[]> {
      const target = accountById(id)
      if (target === null) {
        throw new YichuanError('invalid_request', '账号不存在。', { action: 'none', detail: `unknown account ${id}` })
      }
      await patManagerFor(id).removeAll()
      await secretStore.remove(SECRET_KEYS.relayKeyFor(id)).catch(() => undefined)
      const next = accounts().filter((account) => account.id !== id)
      const activeId = config().github.activeAccountId === id ? (next[0]?.id ?? null) : config().github.activeAccountId
      await configStore.update({ github: { accounts: next, activeAccountId: activeId } })
      deleteRepoCache(id)
      relaySelfCheckJobs.delete(id)
      deployers.delete(id)
      patManagers.delete(id)
      permissionProbes.delete(id)
      emit({ type: 'snapshot-changed', reason: 'account-removed' })
      return buildAccountViews()
    },

    // --- settings & credentials -------------------------------------------
    async settings() {
      return buildSettings()
    },

    async updateSettings(patch: SettingsPatch) {
      // `autoRefreshRepos` belongs to the active account (D66); everything else
      // is global. Split rather than teaching the config store about accounts.
      const { github, proxy, ...globalPatch } = patch
      if (Object.keys(globalPatch).length > 0) {
        await configStore.update(globalPatch as Parameters<typeof configStore.update>[0])
      }
      if (proxy !== undefined) {
        const next = normalizeProxyPatch(config().proxy, proxy)
        await configStore.update({ proxy: next })
        await applyProxySetting()
      }
      if (patch.advanced?.completedTaskRetention !== undefined) {
        await taskStore.trim(patch.advanced.completedTaskRetention)
      }
      if (github?.apiBase !== undefined) {
        await configStore.update({ github: { apiBase: github.apiBase } })
      }
      if (github?.autoRefreshRepos !== undefined) {
        const account = activeAccount()
        if (account) await updateAccount(account.id, { autoRefreshRepos: github.autoRefreshRepos })
      }
      emit({ type: 'snapshot-changed', reason: 'settings' })
      return buildSettings()
    },

    async submitPat(pat: string, item?: PermissionItem) {
      const account = await ensureActiveAccount()
      const report = await patManagerFor(account.id).submit(pat, item)
      await updateAccount(account.id, {
        user: report.user,
        permissions: report.states,
        lastCheckedAt: report.checkedAt
      })
      emit({ type: 'snapshot-changed', reason: 'pat' })
      return report
    },

    async removePat() {
      const account = activeAccount()
      if (account) await patManagerFor(account.id).removeAll()
      if (account) await updateAccount(account.id, { user: null, permissions: [], lastCheckedAt: clock.now() })
      emit({ type: 'snapshot-changed', reason: 'pat-removed' })
    },

    async credentialStatus(): Promise<CredentialStatusView> {
      let github: PermissionReport
      try {
        github = await patManager.report(false)
      } catch (error) {
        github = { checkedAt: clock.now(), states: [], user: null }
        logger.warn('service', '凭据状态读取失败', { error: describeErrorForLog(error) })
      }
      const od = await onedriveCredentialStatus()
      const active = activeAccount()
      const key = active ? await secretStore.get(SECRET_KEYS.relayKeyFor(active.id)).catch(() => null) : null
      return { github, onedrive: od, relayKey: key !== null && key.length > 0 }
    },

    async authorizeOnedrive(): Promise<OnedriveAuthResult> {
      return withBusy('OneDrive 授权', async () => {
        try {
          const oauth = oauthClient()
          const flow = createLoopbackAuthFlow({ oauth, openExternal: deps.openExternal, clock })
          const tokens = await flow.authorize()
          await writeOdTokens(tokens)
          const graph = await graphClientWithToken(tokens.accessToken)
          const account = await graph.getAccount()
          const quota = await graph.getQuota().catch(() => null)
          await configStore.update({
            onedrive: {
              account: { id: account.id, displayName: account.displayName, email: account.email },
              authorizedAt: clock.now(),
              scope: tokens.scope,
              quota: quota ? { ...quota, at: clock.now() } : null
            }
          })
          emit({ type: 'snapshot-changed', reason: 'onedrive-authorized' })
          return {
            ok: true,
            account: { id: account.id, displayName: account.displayName, email: account.email },
            error: null,
            authUrl: null
          }
        } catch (error) {
          const normalized = isYichuanError(error) ? error : toYichuanError(error)
          logger.warn('service', 'OneDrive 授权失败', { error: describeErrorForLog(error) })
          return { ok: false, account: null, error: normalized.message, authUrl: null }
        }
      })
    },

    async signOutOnedrive() {
      await secretStore.remove(OD_ONEDRIVE_ITEM)
      await configStore.update({
        onedrive: { account: null, authorizedAt: null, scope: null, quota: null }
      })
      emit({ type: 'snapshot-changed', reason: 'onedrive-signed-out' })
    },

    async getQuota() {
      if (!(await hasOdTokens())) return null
      try {
        const quota = await (await graphClient()).getQuota()
        await configStore.update({ onedrive: { quota: { ...quota, at: clock.now() } } })
        emit({ type: 'snapshot-changed', reason: 'onedrive-quota' })
        return { used: quota.used, total: quota.total, remaining: quota.remaining }
      } catch (error) {
        logger.warn('service', '读取 OneDrive 配额失败', { error: describeErrorForLog(error) })
        const cached = config().onedrive.quota
        return cached ? { used: cached.used, total: cached.total, remaining: cached.remaining } : null
      }
    },

    // --- relay -------------------------------------------------------------
    /**
     * Deploy and re-deploy are the same operation (D64): the path is derived
     * from the managing account, the repo is created if missing, and the whole
     * template tree is force-replaced.
     */
    async startRelayDeploy() {
      const account = activeAccount()
      if (!account) {
        throw new YichuanError('not_configured', '尚未添加 GitHub 账号。请到 设置 → 账号 添加。', {
          action: 'open_settings'
        })
      }
      const existing = relayDeployJobs.get(account.id)
      if (existing?.state === 'running') {
        throw new YichuanError('invalid_request', '该账号正在部署替身，请等待当前部署完成。', {
          action: 'none',
          detail: `relay deploy already running for ${account.id}`
        })
      }
      const job: RelayDeployJob = {
        accountId: account.id,
        state: 'running',
        stage: 'prepare',
        note: '准备替身部署',
        startedAt: clock.now(),
        finishedAt: null,
        error: null,
        summary: null
      }
      relayDeployJobs.set(account.id, job)
      emit({ type: 'snapshot-changed', reason: 'relay-deploy-started' })
      // Intentionally not awaited: the GUI can switch accounts while this runs.
      void runRelayDeployJob(account.id)
      return { ...job }
    },

    async relayStatus(refresh?: boolean) {
      if (refresh && relaySummary().configured) {
        try {
          const live = await relayDeployer().status()
          return live
        } catch (error) {
          logger.warn('service', '读取替身实时状态失败，使用缓存', { error: describeErrorForLog(error) })
        }
      }
      return relaySummary()
    },

    async runSelfCheck(accountId?: string) {
      const account = accountId ? accountById(accountId) : activeAccount()
      if (!account) {
        throw new YichuanError('not_configured', '尚未添加 GitHub 账号。请到 设置 → 账号 添加。', {
          action: 'open_settings'
        })
      }
      const existing = relaySelfCheckJobs.get(account.id)
      if (existing?.state === 'running') return { ...existing }
      const job: RelaySelfCheckJob = {
        accountId: account.id,
        state: 'running',
        startedAt: clock.now(),
        finishedAt: null,
        result: null,
        error: null
      }
      relaySelfCheckJobs.set(account.id, job)
      emit({ type: 'snapshot-changed', reason: 'relay-selfcheck-started' })
      // Intentionally not awaited: the GUI can switch accounts while it runs.
      void runRelaySelfCheckJob(account.id)
      return { ...job }
    },

    // --- objects -----------------------------------------------------------
    async listObjects() {
      return index
        .list()
        .slice()
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    },

    async addRepo(request: AddRepoRequest) {
      const record = await buildRepoRecord(request.path)
      const added = await index.add(await refreshObjectMetadata(record))
      emit({ type: 'object-updated', object: added })
      emit({ type: 'snapshot-changed', reason: 'object-added' })
      return added
    },

    /**
     * Register several dropped paths (D72). Re-adding something already in the
     * library is a normal user action, so it is counted and skipped rather than
     * surfaced as an error.
     */
    async addDropped(paths: string[]): Promise<AddDroppedResult> {
      const added: string[] = []
      const duplicates: string[] = []
      const failed: Array<{ path: string; message: string }> = []
      const seen = new Set<string>()
      for (const raw of paths) {
        const resolved = path.resolve(raw)
        const key = resolved.toLowerCase()
        if (seen.has(key)) {
          duplicates.push(resolved)
          continue
        }
        seen.add(key)
        if (index.findByPath(resolved)) {
          duplicates.push(resolved)
          continue
        }
        try {
          await service.addDirectory({ path: resolved })
          added.push(resolved)
        } catch (error) {
          // The store refuses a second registration of the same path or the same
          // remote; both mean "already there", which is what 重复 counts.
          const duplicate = error instanceof YichuanError && /已登记/u.test(error.message)
          if (duplicate) duplicates.push(resolved)
          else failed.push({ path: resolved, message: error instanceof Error ? error.message : String(error) })
        }
      }
      return { added, duplicates, failed }
    },
    async addDirectory(request: AddDirectoryRequest) {
      return addLocalObjectAt(path.resolve(request.path), false)
    },

    /** D88: opening a newly auto-added card clears its persistent new badge. */
    async markObjectSeen(id: string) {
      const object = index.get(id)
      if (!object) {
        throw new YichuanError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      }
      if (object.isNew !== true) return object
      const updated = await index.update(id, { isNew: false })
      emit({ type: 'object-updated', object: updated })
      emit({ type: 'snapshot-changed', reason: 'object-seen' })
      return updated
    },

    async addDir(request: AddDirRequest) {
      const resolved = path.resolve(request.path)
      const stat = await fs.stat(resolved).catch(() => null)
      if (!stat || !stat.isDirectory()) {
        throw new YichuanError('invalid_request', '目录不存在，请检查路径。', { action: 'check_target' })
      }
      const ref = fullRef(request.ref)
      if (!ref) throw new YichuanError('invalid_request', '目标分支缺失。', { action: 'check_target' })
      const url = canonicalGitUrl(request.owner, request.repo)
      const now = clock.now()
      const remote = { owner: request.owner, repo: request.repo, url }
      const target = { ...remote, ref }
      const record: ObjectRecord = {
        id: newObjectId(now),
        kind: 'dir',
        name: path.basename(resolved),
        path: resolved,
        remote,
        remoteCount: 1,
        target,
        bases: {},
        currentBranch: null,
        addedAt: now,
        lastActivityAt: now,
        lastProbe: null,
        credentialMode: 'account',
        remoteKey: `${request.owner}/${request.repo}`.toLowerCase()
      }
      const added = await index.add(record)
      await writePublishFile(resolved, {
        remote: target.url,
        branch: target.ref.replace(/^refs\/heads\//u, '')
      })
      emit({ type: 'object-updated', object: added })
      emit({ type: 'snapshot-changed', reason: 'object-added' })
      return added
    },

    async listRemoteRepos(): Promise<GithubRepo[]> {
      const pat = await requirePat('github.read', '读取仓库所需 PAT')
      return githubAnonymous(pat).listOwnerRepos()
    },

    async initLocalGit(id: string): Promise<ObjectRecord> {
      const object = await refreshObjectById(id)
      if (object.kind !== 'dir') {
        throw new YichuanError('invalid_request', '这个对象已经是 git 仓库。', { action: 'none' })
      }
      const stat = await fs.stat(object.path).catch(() => null)
      if (!stat || !stat.isDirectory()) {
        throw new YichuanError('invalid_request', '目录不存在，请检查路径。', { action: 'fix_workspace' })
      }
      await git.init(object.path)
      const updated = await index.update(id, { lastActivityAt: clock.now() })
      const refreshed = await refreshObjectById(updated.id)
      emit({ type: 'object-updated', object: refreshed })
      emit({ type: 'snapshot-changed', reason: 'local-git-initialized' })
      return refreshed
    },

    async publishDirectory(id: string, request: PublishDirectoryRequest): Promise<PublishDirectoryResult> {
      const object = await refreshObjectById(id)
      if (object.kind !== 'dir') {
        throw new YichuanError('invalid_request', '只有普通目录需要配置发布目标。', { action: 'none' })
      }
      const accountId = request.accountId ?? activeAccount()?.id
      const requestedRemote = request.remote?.trim() ?? ''
      const fallbackUrl = !requestedRemote && request.owner && request.repo
        ? canonicalGitUrl(request.owner, request.repo)
        : ''
      const targetUrl = requestedRemote || object.target?.url || fallbackUrl
      const parsed = targetUrl ? parseGithubRemote(targetUrl) : null
      const owner = (parsed?.owner || request.owner || object.target?.owner || '').trim()
      const repo = (parsed?.repo || request.repo || object.target?.repo || '').trim()
      const ref = fullRef((request.ref?.trim() || object.target?.ref || '').trim())
      if (!targetUrl || !owner || !repo || !ref) {
        throw new YichuanError('invalid_request', '请先填写发布远端 URL 和分支。', {
          action: 'check_target'
        })
      }
      if (requestedRemote && !parsed) {
        throw new YichuanError('invalid_request', '发布远端必须是 GitHub 仓库地址。', {
          action: 'check_target',
          detail: requestedRemote
        })
      }

      const pushPat = await requirePatFor(accountId, 'repo.push', '发布目录')
      const reuseExistingTarget =
        Boolean(object.target) && !requestedRemote && !request.owner && !request.repo && !request.ref
      if (!reuseExistingTarget) {
        const client = githubAnonymous(pushPat)
        let exists = true
        try {
          await client.getRepo(owner, repo)
        } catch (error) {
          if (isYichuanError(error) && error.errorClass === 'target_not_found') exists = false
          else throw error
        }
        if (!exists) {
          if (request.createIfMissing === false) {
            throw new YichuanError('target_not_found', '目标仓库不存在，请先创建或勾选新建。', {
              action: 'check_target',
              detail: `${owner}/${repo}`
            })
          }
          const createPat = await requirePatFor(accountId, 'repo.create', '创建发布目标仓库')
          const createClient = githubAnonymous(createPat)
          const me = await createClient.getAuthenticatedUser()
          if (me.login.toLowerCase() !== owner.toLowerCase()) {
            throw new YichuanError(
              'invalid_request',
              `当前账号是 ${me.login}，只能在自己的账号下创建新仓库；请先在 GitHub 创建 ${owner}/${repo}，或把 owner 改成 ${me.login}。`,
              { action: 'check_target' }
            )
          }
          await createClient.createRepo({
            name: repo,
            private: request.visibility !== 'public'
          })
        }
      }

      const target = { owner, repo, url: targetUrl, ref }
      await writePublishFile(object.path, {
        remote: targetUrl,
        branch: ref.replace(/^refs\/heads\//u, '')
      })
      const updated = await index.update(object.id, {
        remote: null,
        remoteCount: 0,
        remotes: [],
        target,
        remoteKey: `${owner}/${repo}`.toLowerCase(),
        lastActivityAt: clock.now()
      })
      emit({ type: 'object-updated', object: updated })
      const task = await (await requireEngine()).enqueue({
        kind: 'snapshot',
        objectId: object.id,
        mode: request.mode === 'overlay' ? 'overlay' : 'mirror',
        // Publish directories have no local git history to push directly; the
        // relay builds the commit. The transport preference only applies to
        // repo objects.
        transport: 'relay',
        ...(accountId ? { accountId } : {}),
        ...(request.batchId ? { batchId: request.batchId } : {}),
        ...(request.batchLabel ? { batchLabel: request.batchLabel } : {})
      })
      emit({ type: 'snapshot-changed', reason: 'directory-publish' })
      return { task, object: updated }
    },

    async refreshRemoteRepos(): Promise<GithubRepoCache> {
      return withBusy('刷新 GitHub 仓库', async () => {
        const cache = await fetchRemoteReposCache()
        emit({ type: 'snapshot-changed', reason: 'github-repos-refreshed' })
        return cache
      })
    },

    async addRemoteRepo(owner: string, repo: string, localPath?: string) {
      const now = clock.now()
      const url = canonicalGitUrl(owner, repo)
      const record: ObjectRecord = {
        id: newObjectId(now),
        kind: 'repo',
        name: repo,
        // A remote-only registration has no local checkout yet; a pseudo path
        // keeps path identity comparisons honest.
        path: localPath ? path.resolve(localPath) : `remote://${owner}/${repo}`,
        remote: { owner, repo, url },
        remoteCount: 1,
        target: null,
        bases: {},
        currentBranch: null,
        addedAt: now,
        lastActivityAt: now,
        lastProbe: null,
        credentialMode: 'account',
        remoteKey: `${owner}/${repo}`.toLowerCase()
      }
      const added = await index.add(record)
      emit({ type: 'object-updated', object: added })
      emit({ type: 'snapshot-changed', reason: 'object-added' })
      return added
    },

    async removeObject(id: string) {
      await index.remove(id)
      emit({ type: 'snapshot-changed', reason: 'object-removed' })
    },

    /** D82: reconcile the index with the filesystem (existence/type only). */
    async pruneMissingObjects(): Promise<PruneMissingObjectsResult> {
      const removed: PruneMissingObjectsResult['removed'] = []
      const failed: PruneMissingObjectsResult['failed'] = []
      for (const object of index.list().slice()) {
        if (object.path.startsWith('remote://')) continue
        const resolved = path.resolve(object.path)
        let isDirectory = false
        try {
          const stat = await fs.stat(resolved)
          isDirectory = stat.isDirectory()
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code
          if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            failed.push({
              id: object.id,
              name: object.name,
              path: resolved,
              message: error instanceof Error ? error.message : String(error)
            })
            continue
          }
        }
        if (isDirectory) continue
        await index.remove(object.id)
        removed.push({ id: object.id, name: object.name, path: resolved })
      }
      if (removed.length > 0) {
        emit({ type: 'snapshot-changed', reason: 'objects-pruned' })
      }
      return { removed, failed }
    },

    async scanWorkspace(): Promise<ScanCandidate[]> {
      const roots = config().workspace.roots
      if (roots.length === 0) return []
      return scanWorkspace({ roots, runner, index, clock })
    },

    /** D104: run the automatic light scan now (used by the 30s timer and tests). */
    async scanWorkspaceLightly() {
      return lightScanWorkspace()
    },

    /**
     * D104: the manual refresh is always a **deep scan**. With a workspace root
     * every first-level entry is re-classified and every known library in it is
     * re-inspected; without one (the 其他 scope) libraries outside all
     * workspaces only get an existence check. Missing entries are marked, never
     * removed (D48).
     */
    async refreshWorkspace(root: string | null): Promise<WorkspaceRefreshResult> {
      return withBusy('刷新本地库', async () => {
        const result: WorkspaceRefreshResult = { added: 0, updated: 0, missing: 0, probed: 0, failed: 0 }
        const configured = config().workspace.roots
        const scoped = root !== null
        const present = new Set<string>()

        if (scoped) {
          const discovered = await discoverWorkspaceEntries([root])
          for (const entry of discovered.entries) present.add(localPathKey(entry.path))
          for (const entry of discovered.entries) {
            const record = index.findByPath(entry.path)
            if (!record) {
              try {
                await addLocalObjectAt(entry.path, false)
                result.added += 1
              } catch (error) {
                if (isYichuanError(error) && /已登记/u.test(error.message)) continue
                logger.warn('service', '深度扫描登记目录失败', {
                  path: entry.path,
                  error: describeErrorForLog(error)
                })
              }
              continue
            }
            // A deep refresh re-derives kind/remote/branch from the directory.
            const next = await refreshObjectMetadata(record)
            const changed =
              next.kind !== record.kind ||
              next.currentBranch !== record.currentBranch ||
              next.remoteKey !== record.remoteKey ||
              JSON.stringify(next.remote) !== JSON.stringify(record.remote) ||
              JSON.stringify(next.remotes) !== JSON.stringify(record.remotes) ||
              JSON.stringify(next.target) !== JSON.stringify(record.target)
            if (changed) await index.update(record.id, next)
            missingObjects.delete(record.id)
            result.updated += 1
          }
          for (const record of index.list()) {
            if (record.path.startsWith('remote://')) continue
            if (present.has(localPathKey(record.path))) continue
            if (!isUnderPath(record.path, root)) continue
            const stat = await fs.stat(record.path).catch(() => null)
            if (stat?.isDirectory()) {
              missingObjects.delete(record.id)
              continue
            }
            missingObjects.add(record.id)
            result.missing += 1
          }
        } else {
          // 其他 scope: manually added / remote-only libraries, existence only.
          for (const record of index.list()) {
            if (record.path.startsWith('remote://')) continue
            if (configured.some((item) => isUnderPath(record.path, item))) continue
            const stat = await fs.stat(record.path).catch(() => null)
            if (stat?.isDirectory()) {
              missingObjects.delete(record.id)
              continue
            }
            missingObjects.add(record.id)
            result.missing += 1
          }
        }

        // D110: the library refresh also runs the drawer's "刷新" (probe) for
        // every GitHub-backed repo in this scope. Each probe emits its own
        // object-updated with the fresh badge, so cards update one by one.
        const probeTargets: ObjectRecord[] = []
        for (const record of index.list()) {
          if (record.kind !== 'repo' || record.remote === null) continue
          if (record.path.startsWith('remote://')) continue
          if (root !== null) {
            if (!present.has(localPathKey(record.path))) continue
            if (!isUnderPath(record.path, root)) continue
          } else if (configured.some((item) => isUnderPath(record.path, item))) {
            continue
          }
          probeTargets.push(record)
        }
        await mapLimit(probeTargets, 4, async (record) => {
          try {
            const fresh = index.get(record.id) ?? record
            const probe = await probes.probe(fresh, accountForObject(fresh)?.id ?? undefined)
            const updated = index.get(record.id) ?? fresh
            // A repo with an in-flight task must keep saying 同步中 while the
            // background refresh runs (the final reload would fix it anyway).
            const activeTaskIds = taskStore
              .list()
              .filter((task) => task.objectId === updated.id && !isTerminalState(task.state))
              .map((task) => task.id)
            emit({ type: 'object-updated', object: updated, badge: deriveBadge(updated, probe, activeTaskIds) })
            result.probed += 1
          } catch (error) {
            result.failed += 1
            logger.warn('service', '刷新本地库时探测远端失败', {
              objectId: record.id,
              error: describeErrorForLog(error)
            })
          }
        })

        workspaceRootsCache = null
        emit({ type: 'snapshot-changed', reason: 'workspace-refresh' })
        return result
      })
    },

    /** D74: `inherit` follows the global transport; `relay`/`git` override it. */
    async setObjectAccount(id: string, accountId: string): Promise<ObjectRecord> {
      const object = index.get(id)
      if (!object) throw new YichuanError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      if (accountById(accountId) === null) {
        throw new YichuanError('invalid_request', '账号不存在。', {
          action: 'open_settings',
          detail: `unknown account ${accountId}`
        })
      }
      const updated = await index.update(id, { accountId })
      emit({ type: 'object-updated', object: updated })
      emit({ type: 'snapshot-changed', reason: 'object-account' })
      return updated
    },
    async setObjectTransport(id: string, transport: ObjectTransport): Promise<ObjectRecord> {
      const object = index.get(id)
      if (!object) throw new YichuanError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      if (transport !== 'inherit' && transport !== 'relay' && transport !== 'git') {
        throw new YichuanError('invalid_request', '传输路径只能是 inherit / relay / git。', { action: 'none' })
      }
      // D79: saving a preference is always allowed. Operations targeting a
      // non-GitHub remote fall back to git at execution time.
      const updated = await index.update(id, { transport })
      emit({ type: 'object-updated', object: updated })
      emit({ type: 'snapshot-changed', reason: 'transport' })
      return updated
    },
    async setWorkspace(roots: string[]) {
      // D99: missing paths are tolerated (a drive can be offline for a while);
      // the scanner and the library dropdown only use roots that exist.
      const next = normalizeWorkspaceRoots(roots)
      await configStore.update({ workspace: { roots: next } })
      // D48: changing the workspace never touches registered objects.
      workspaceRootsCache = null
      emit({ type: 'snapshot-changed', reason: 'workspace' })
      // D104: a newly added root is light-scanned right away so its sidebar row
      // and its libraries show up without waiting for the 30s timer.
      void lightScanWorkspace()
    },

    async probeObject(id: string): Promise<ProbeResponse> {
      const object = await refreshObjectById(id)
      return withBusy('探测中', async () => {
        const result = await probes.probe(object, accountForObject(object)?.id ?? undefined)
        const updated = index.get(id) ?? object
        // D110: update the card immediately, then refresh the rest of the snapshot.
        emit({ type: 'object-updated', object: updated, badge: deriveBadge(updated, result) })
        emit({ type: 'snapshot-changed', reason: 'probe' })
        return { object: updated, probe: result }
      })
    },

    async inspectBranches(id: string): Promise<BranchStatus[]> {
      const object = await refreshObjectById(id)
      return computeBranchStatuses({ object, git })
    },

    async listObjectRemotes(id: string): Promise<RemoteView[]> {
      const object = index.get(id)
      if (!object) throw new YichuanError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      if (object.kind !== 'repo') return []
      try {
        const remotes = await git.remotes(object.path)
        const views = toRemoteViews(remotes)
        if (
          views.length !== (object.remotes?.length ?? -1) ||
          views.some((view, index) => view.url !== object.remotes?.[index]?.url)
        ) {
          await index.update(object.id, { remotes: views, remoteCount: views.length })
        }
        return views
      } catch {
        return object.remotes ?? []
      }
    },

    // --- tasks -------------------------------------------------------------
    async createTask(request: CreateTaskRequest) {
      let next: CreateTaskRequest = request
      if (request.objectId && (request.kind === 'push' || request.kind === 'fetch') && !request.target) {
        const object = await refreshObjectById(request.objectId)
        const localRef = fullRef(request.ref) ?? (object.currentBranch ? fullRef(object.currentBranch) : null)
        const localBranch = localRef?.replace(/^refs\/heads\//u, '') ?? null
        if (localBranch) {
          const route = await resolveBranchRoute(object, localBranch)
          if (route.github) {
            const transport = effectiveTransport(object, route.remoteUrl)
            if (transport === 'git' && object.currentBranch !== localBranch) {
              throw new YichuanError(
                'invalid_request',
                `分支 ${localBranch} 当前设置为 git 直连，只能操作当前分支（当前为 ${object.currentBranch ?? '未知'}）。请先检出该分支，或改为 OD 中转。`,
                { action: 'fix_local_repo' }
              )
            }
            next = {
              ...request,
              target: { url: route.github.url, ref: `refs/heads/${route.remoteBranch}` },
              transport,
              localRef: localRef ?? undefined
            }
          } else {
            // D79: non-GitHub remotes always use the local git command; it
            // operates on the current branch/upstream, so refuse silently
            // pushing a different branch.
            if (object.currentBranch !== localBranch) {
              throw new YichuanError(
                'invalid_request',
                `分支 ${localBranch} 的远端不是 GitHub，git 直连只能操作当前分支（当前为 ${object.currentBranch ?? '未知'}）。请先检出该分支。`,
                { action: 'fix_local_repo' }
              )
            }
            next = { ...request, transport: 'git' }
          }
        }
      }
      if (request.kind === 'snapshot' && request.objectId) {
        const object = await refreshObjectById(request.objectId)
        next = {
          ...next,
          transport: object.kind === 'repo' ? effectiveTransport(object, object.target?.url) : 'relay'
        }
      }
      const objectAccountId = next.objectId
        ? accountForObject(index.get(next.objectId) ?? (await refreshObjectById(next.objectId)))?.id
        : null
      const accountId = next.accountId ?? objectAccountId ?? activeAccount()?.id
      if (accountId) next = { ...next, accountId }
      const task = await (await requireEngine()).enqueue(next)
      emit({ type: 'snapshot-changed', reason: 'task-created' })
      return task
    },

    async listRemoteBranches(owner: string, repo: string): Promise<RemoteBranchView[]> {
      return loadRemoteBranches(owner, repo, false)
    },
    async refreshRemoteBranches(owner: string, repo: string): Promise<RemoteBranchView[]> {
      return loadRemoteBranches(owner, repo, true)
    },
    /**
     * D76: pull one remote branch's *files* into a new local directory and
     * register it as a publish directory bound to that remote. No `.git` is
     * created, which is exactly the publish-directory shape (D18).
     */
    async pullFilesToLocal(request: {
      owner: string
      repo: string
      ref: string
      destination: string
      accountId?: string
      batchId?: string
      batchLabel?: string
    }): Promise<ObjectRecord> {
      const destination = path.resolve(request.destination)
      const stat = await fs.stat(destination).catch(() => null)
      if (stat) {
        if (!stat.isDirectory()) {
          throw new YichuanError('invalid_request', '目标路径已存在且不是目录。', { action: 'check_target' })
        }
        const entries = await fs.readdir(destination).catch(() => [])
        if (entries.length > 0) {
          throw new YichuanError('invalid_request', '目标目录非空，请换一个位置。', { action: 'check_target' })
        }
      }
      const url = `https://github.com/${request.owner}/${request.repo}.git`
      let ref = fullRef(request.ref)
      if (!ref) {
        // Empty ref = remote default branch. Resolve it explicitly so the
        // dropdown's `默认分支` option works even before the branch list loads.
        const readPat = await requirePatFor(
          request.accountId ?? accountForOwner(request.owner)?.id,
          'github.read',
          '读取默认分支'
        )
        const repoInfo = await githubAnonymous(readPat).getRepo(request.owner, request.repo)
        if (!repoInfo.defaultBranch) {
          throw new YichuanError('target_not_found', '远端仓库没有默认分支。', {
            action: 'check_target'
          })
        }
        ref = `refs/heads/${repoInfo.defaultBranch}`
      }
      const taskAccountId = request.accountId ?? accountForOwner(request.owner)?.id ?? activeAccount()?.id
      const task = await (await requireEngine()).enqueue({
        kind: 'export',
        target: { url, ref },
        destination,
        label: `${request.owner}/${request.repo}`,
        ...(taskAccountId ? { accountId: taskAccountId } : {}),
        ...(request.batchId ? { batchId: request.batchId, batchLabel: request.batchLabel ?? '批量下载' } : {})
      })
      const finalizePulledDirectory = async (): Promise<ObjectRecord> => {
        const existing = index.findByPath(destination)
        if (existing) return existing
        const now = clock.now()
        // D18/D78: a files-only pull is a publish directory and owns its target
        // in `.yic/publish`, not only in the APP index.
        await writePublishFile(destination, {
          remote: url,
          branch: ref.replace(/^refs\/heads\//u, '')
        })
        const record: ObjectRecord = {
          id: newObjectId(now),
          kind: 'dir',
          name: path.basename(destination) || request.repo,
          path: destination,
          remote: null,
          remoteCount: 0,
          remotes: [],
          target: { owner: request.owner, repo: request.repo, url, ref },
          bases: {},
          currentBranch: null,
          addedAt: now,
          lastActivityAt: now,
          lastProbe: null,
          credentialMode: 'account',
          remoteKey: null
        }
        const added = await index.add(record)
        emit({ type: 'object-updated', object: added })
        emit({ type: 'snapshot-changed', reason: 'files-pulled' })
        return added
      }

      const engineRef = await requireEngine()
      const settled = await engineRef.waitFor(task.id, 10 * 60_000)
      if (settled.state !== 'done') {
        if (settled.state === 'failed' || settled.state === 'invalid' || settled.state === 'cancelled') {
          throw new YichuanError(
            settled.error?.class ?? 'internal',
            settled.error?.message ?? '拉取文件失败。',
            { action: settled.error?.action ?? 'retry', detail: settled.error?.detail }
          )
        }
        // B4: the task outlived the HTTP wait but is still healthy. Let it
        // finish in the background and register the directory itself, instead
        // of leaving an unregistered half-copy.
        void engineRef
          .waitFor(task.id, 7 * 60 * 60_000)
          .then(async (final) => {
            if (final.state === 'done') await finalizePulledDirectory()
          })
          .catch((error: unknown) => {
            logger.warn('service', '后台补登记下载目录失败', {
              taskId: task.id,
              error: describeErrorForLog(error)
            })
          })
        throw new YichuanError(
          'timeout',
          '下载任务仍在后台执行，完成后会出现在本地库；请到任务中心查看，不要重复提交。',
          { action: 'none', detail: `task ${task.id} still running` }
        )
      }
      return finalizePulledDirectory()
    },
    async cloneRemote(request: CloneRequest) {
      if (!request.destination || request.destination.trim().length === 0) {
        throw new YichuanError('invalid_request', '缺少克隆目标目录。', { action: 'check_target' })
      }
      const parsed = parseGithubRemote(request.url)
      if (!parsed) {
        throw new YichuanError('invalid_request', '目标地址不是 GitHub 仓库，v1 只支持 GitHub。', {
          action: 'check_target',
          detail: request.url
        })
      }
      let refs: string[] = []
      if (request.allBranches === true) {
        const readPat = await requirePatFor(
          request.accountId ?? accountForOwner(parsed.owner)?.id,
          'github.read',
          '读取远端分支列表'
        )
        const list = await githubAnonymous(readPat).listRefs(parsed.owner, parsed.repo)
        refs = list.filter((ref) => ref.type === 'branch').map((ref) => ref.ref)
      }
      const taskAccountId = request.accountId ?? accountForOwner(parsed.owner)?.id ?? activeAccount()?.id
      const task = await (await requireEngine()).enqueue({
        kind: 'fetch',
        target: { url: parsed.url, ref: request.ref ?? '' },
        destination: request.destination,
        label: `${parsed.owner}/${parsed.repo}`,
        ...(taskAccountId ? { accountId: taskAccountId } : {}),
        ...(request.batchId ? { batchId: request.batchId, batchLabel: request.batchLabel ?? '批量克隆' } : {}),
        ...(refs.length > 1 ? { refs } : {})
      })
      emit({ type: 'snapshot-changed', reason: 'clone-created' })
      return task
    },

    async retryTask(id: string) {
      const task = await (await requireEngine()).retry(id)
      emit({ type: 'snapshot-changed', reason: 'task-retry' })
      return task
    },

    /** D89: cancel one queued draft (not yet started/dispatched). */
    async cancelTask(id: string) {
      const task = await (await requireEngine()).cancel(id)
      emit({ type: 'snapshot-changed', reason: 'task-cancelled' })
      return task
    },

    /** D89: cancel every queued draft. */
    async cancelDraftTasks() {
      const tasks = await (await requireEngine()).cancelDrafts()
      emit({ type: 'snapshot-changed', reason: 'drafts-cancelled' })
      return tasks
    },

    /** D59: remove completed (done) history; in-flight/failed records remain. */
    async clearCompletedTasks() {
      await requireEngine()
      const removed = await taskStore.clearCompleted()
      emit({ type: 'snapshot-changed', reason: 'completed-cleared' })
      return removed
    },

    async getTask(id: string) {
      return (await requireEngine()).get(id)
    },

    async listTasks(filter?: TaskListFilter) {
      // D108: the task table is loaded lazily; a direct query waits for it.
      await requireEngine()
      return filterTasks(filter)
    },

    async refresh() {
      await withBusy('检查中', async () => {
        // D104: the explicit "检查/对账" action is a deep pass over every
        // library; the automatic path only does light scans.
        await refreshAllObjectMetadata()
        await (await requireEngine()).refreshAll()
        lastRefreshAt = clock.now()
      })
      emit({ type: 'snapshot-changed', reason: 'refresh' })
    },

    async syncObject(id: string, options?: { all?: boolean; refs?: string[]; batchId?: string; batchLabel?: string }) {
      const object = await refreshObjectById(id)
      if (object.kind !== 'repo') {
        const stat = await fs.stat(object.path).catch(() => null)
        if (!stat?.isDirectory()) {
          throw new YichuanError('local_git', '本地目录不存在，无法同步。', {
            action: 'fix_workspace',
            detail: object.path
          })
        }
        throw new YichuanError('invalid_request', '发布目录不支持同步，请使用发布功能。', { action: 'none' })
      }
      if (!object.remote && (object.remotes?.length ?? 0) === 0) {
        throw new YichuanError('invalid_request', '该对象尚未关联远端仓库。', { action: 'check_target' })
      }
      if (!(await git.isRepo(object.path).catch(() => false))) {
        throw new YichuanError('local_git', '本地目录不存在或不是 git 仓库，无法同步。', {
          action: 'fix_workspace',
          detail: object.path
        })
      }

      // D79: only GitHub routes are probed through the GitHub API. A repo with
      // no GitHub remote still syncs through the git transport.
      let probe: ProbeResult
      if (object.remote) {
        probe = await probes.probe(object, accountForObject(object)?.id ?? undefined)
        if (!probe.ok) {
          throw new YichuanError('network', probe.error ?? '无法读取远端状态，请稍后重试。', { action: 'retry' })
        }
      } else {
        probe = {
          at: clock.now(),
          ok: true,
          error: null,
          branches: await computeBranchStatuses({ object, git })
        }
      }

      const wanted = options?.refs ? new Set(options.refs.map((ref) => fullRef(ref) ?? ref)) : null
      // D70: sync only branches with an explicit local→remote mapping.
      let branches = probe.branches.filter(
        (branch) => branch.upstream !== null && branch.localSha !== null
      )
      if (branches.length === 0) {
        throw new YichuanError(
          'invalid_request',
          '该仓库没有已映射的分支：同步只覆盖建立了 upstream 的分支（git push -u 或 git branch --set-upstream-to）。',
          { action: 'none' }
        )
      }
      if (options?.all === false) {
        branches = branches.filter((branch) => branch.isCurrent)
      }
      if (wanted) branches = branches.filter((branch) => wanted.has(branch.ref))
      branches = branches.slice().sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent))

      const engineRef = await requireEngine()
      const tasks: TaskRecord[] = []
      const defaultAccountId = activeAccount()?.id

      for (const branch of branches) {
        const route = await resolveBranchRoute(object, branch.name)
        const syncAccountId = accountForObject(object)?.id
          ?? (route.github ? accountForOwner(route.github.owner)?.id : null)
          ?? defaultAccountId
        const remoteRef = `refs/heads/${branch.upstream ?? branch.name}`
        // D79: a non-GitHub remote can only be driven by the local git command,
        // which works on the checked-out branch and its upstream.
        if (!route.github || effectiveTransport(object, route.remoteUrl) === 'git') {
          if (!branch.isCurrent) {
            if (wanted?.has(branch.ref)) {
              throw new YichuanError(
                'invalid_request',
                `分支 ${branch.name} 只能走 git 直连，git 直连只能同步当前分支。请先检出 ${branch.name} 再同步。`,
                { action: 'fix_local_repo' }
              )
            }
            continue
          }
          tasks.push(
            await engineRef.enqueue({ kind: 'fetch', objectId: object.id, transport: 'git', ...(syncAccountId ? { accountId: syncAccountId } : {}), ...(options?.batchId ? { batchId: options.batchId, batchLabel: options.batchLabel ?? '批量同步' } : {}) })
          )
          tasks.push(
            await engineRef.enqueue({ kind: 'push', objectId: object.id, transport: 'git', ...(syncAccountId ? { accountId: syncAccountId } : {}), ...(options?.batchId ? { batchId: options.batchId, batchLabel: options.batchLabel ?? '批量同步' } : {}) })
          )
          continue
        }

        if (branch.relation === 'equal' || branch.relation === 'unknown') continue
        const target = { url: route.github.url, ref: remoteRef }
        if (branch.relation === 'behind' || branch.relation === 'diverged') {
          tasks.push(
            await engineRef.enqueue({
              kind: 'fetch',
              objectId: object.id,
              target,
              ref: remoteRef,
              mergeInto: branch.name,
              transport: effectiveTransport(object, route.remoteUrl),
              ...(syncAccountId ? { accountId: syncAccountId } : {}),
              ...(options?.batchId ? { batchId: options.batchId, batchLabel: options.batchLabel ?? '批量同步' } : {})
            })
          )
        }
        if (branch.relation === 'ahead' || branch.relation === 'diverged') {
          tasks.push(
            await engineRef.enqueue({
              kind: 'push',
              objectId: object.id,
              target,
              ref: remoteRef,
              localRef: branch.ref,
              transport: effectiveTransport(object, route.remoteUrl),
              ...(syncAccountId ? { accountId: syncAccountId } : {}),
              ...(options?.batchId ? { batchId: options.batchId, batchLabel: options.batchLabel ?? '批量同步' } : {})
            })
          )
        }
      }

      emit({ type: 'snapshot-changed', reason: 'sync' })
      return tasks
    },

    async batchSyncObjects(ids: string[], all: boolean): Promise<BatchOperationResult> {
      const batchId = newBatchId()
      const batchLabel = all ? '批量同步所有分支' : '批量同步当前分支'
      const items: BatchItemResult[] = []
      for (const id of [...new Set(ids)]) {
        const object = index.get(id)
        if (!object) {
          items.push(batchSkipped(id, id, '对象不存在或已被移除'))
          continue
        }
        if (object.kind !== 'repo') {
          const reason = '不是 git 仓库，无法同步'
          await recordSkippedTask({
            batchId,
            batchLabel,
            kind: 'push',
            objectId: null,
            objectName: object.name,
            reason,
            accountId: activeAccount()?.id
          })
          items.push(batchSkipped(id, object.name, reason))
          continue
        }
        const active = taskStore.list().some(
          (task) => task.objectId === id && !isTerminalState(task.state)
        )
        if (active) {
          const reason = '已有进行中的任务'
          await recordSkippedTask({
            batchId,
            batchLabel,
            kind: 'push',
            objectId: null,
            objectName: object.name,
            reason,
            accountId: activeAccount()?.id
          })
          items.push(batchSkipped(id, object.name, reason))
          continue
        }
        try {
          const tasks = await service.syncObject(id, { all, batchId, batchLabel })
          if (tasks.length === 0) {
            const reason = '没有需要同步的分支或已一致'
            await recordSkippedTask({
              batchId,
              batchLabel,
              kind: 'push',
              objectId: null,
              objectName: object.name,
              reason,
              accountId: activeAccount()?.id
            })
            items.push(batchSkipped(id, object.name, reason))
          } else {
            items.push(batchQueued(id, object.name, tasks))
          }
        } catch (error) {
          const reason = reasonOf(error)
          await recordSkippedTask({
            batchId,
            batchLabel,
            kind: 'push',
            objectId: null,
            objectName: object.name,
            reason,
            accountId: activeAccount()?.id
          })
          items.push(batchSkipped(id, object.name, reason))
        }
      }
      emit({ type: 'snapshot-changed', reason: 'batch-sync' })
      return { batchId, items }
    },

    async batchPublishObjects(ids: string[], request: BatchPublishRequest): Promise<BatchOperationResult> {
      const batchId = newBatchId()
      const batchLabel = '批量发布'
      const account = accountById(request.accountId)
      const login = account?.user?.login ?? null
      const branch = fullRef(request.branch)
      const items: BatchItemResult[] = []
      const objects = [...new Set(ids)]
        .map((id) => index.get(id))
        .filter((object): object is ObjectRecord => Boolean(object))
      const plainNameCounts = new Map<string, number>()
      for (const object of objects) {
        if (object.kind === 'dir' && !object.target) {
          plainNameCounts.set(object.name, (plainNameCounts.get(object.name) ?? 0) + 1)
        }
      }
      let pushPat: string | null = null
      let preflightError: string | null = null
      if (!login) preflightError = '所选 GitHub 账号尚未验证用户名'
      else if (!branch) preflightError = '远程分支名称无效'
      if (!preflightError) {
        try {
          pushPat = await requirePatFor(request.accountId, 'repo.push', '发布目录')
        } catch (error) {
          preflightError = reasonOf(error)
        }
      }
      for (const id of [...new Set(ids)]) {
        const object = index.get(id)
        if (!object) {
          items.push(batchSkipped(id, id, '对象不存在或已被移除'))
          continue
        }
        if (object.kind !== 'dir') {
          const reason = '只有普通目录可以发布'
          await recordSkippedTask({ batchId, batchLabel, kind: 'snapshot', objectName: object.name, reason, accountId: request.accountId })
          items.push(batchSkipped(id, object.name, reason))
          continue
        }
        if (preflightError || !login || !branch || !pushPat) {
          const reason = preflightError ?? '无法确定发布目标'
          await recordSkippedTask({ batchId, batchLabel, kind: 'snapshot', objectName: object.name, reason, accountId: request.accountId })
          items.push(batchSkipped(id, object.name, reason))
          continue
        }
        if (taskStore.list().some((task) => task.objectId === id && !isTerminalState(task.state))) {
          const reason = '已有进行中的任务'
          await recordSkippedTask({ batchId, batchLabel, kind: 'snapshot', objectName: object.name, reason, accountId: request.accountId })
          items.push(batchSkipped(id, object.name, reason))
          continue
        }
        const target = object.target
        try {
          if (target) {
            const result = await service.publishDirectory(id, {
              mode: 'overlay',
              accountId: request.accountId,
              batchId,
              batchLabel
            })
            items.push(batchQueued(id, object.name, [result.task]))
            continue
          }
          if ((plainNameCounts.get(object.name) ?? 0) > 1) {
            const reason = `多个所选目录同名，目标仓库 ${login}/${object.name} 冲突`
            await recordSkippedTask({
              batchId,
              batchLabel,
              kind: 'snapshot',
              objectName: object.name,
              reason,
              target: { owner: login, repo: object.name, url: canonicalGitUrl(login, object.name), ref: branch },
              accountId: request.accountId
            })
            items.push(batchSkipped(id, object.name, reason))
            continue
          }
          const url = canonicalGitUrl(login, object.name)
          let exists = false
          try {
            await githubAnonymous(pushPat).getRepo(login, object.name)
            exists = true
          } catch (error) {
            if (!(isYichuanError(error) && error.errorClass === 'target_not_found')) throw error
          }
          if (exists) {
            const reason = `远端 ${login}/${object.name} 已存在`
            await recordSkippedTask({
              batchId,
              batchLabel,
              kind: 'snapshot',
              objectName: object.name,
              reason,
              target: { owner: login, repo: object.name, url, ref: branch },
              accountId: request.accountId
            })
            items.push(batchSkipped(id, object.name, reason))
            continue
          }
          const result = await service.publishDirectory(id, {
            remote: url,
            ref: branch,
            accountId: request.accountId,
            createIfMissing: true,
            mode: 'mirror',
            batchId,
            batchLabel
          })
          items.push(batchQueued(id, object.name, [result.task]))
        } catch (error) {
          const reason = reasonOf(error)
          await recordSkippedTask({
            batchId,
            batchLabel,
            kind: 'snapshot',
            objectName: object.name,
            reason,
            ...(target ? { target } : {}),
            accountId: request.accountId
          })
          items.push(batchSkipped(id, object.name, reason))
        }
      }
      emit({ type: 'snapshot-changed', reason: 'batch-publish' })
      return { batchId, items }
    },

    async batchCloneRepos(repos: BatchRepoTarget[], destinationRoot: string): Promise<BatchOperationResult> {
      const batchId = newBatchId()
      const batchLabel = '批量克隆'
      const root = path.resolve(destinationRoot)
      await fs.mkdir(root, { recursive: true })
      const items: BatchItemResult[] = []
      const accountId = activeAccount()?.id
      for (const repo of repos) {
        const key = `${repo.owner}/${repo.name}`
        const repoAccountId = accountForOwner(repo.owner)?.id ?? accountId
        const destination = path.join(root, repo.name)
        const ref = fullRef(repo.defaultBranch ?? 'main') ?? 'refs/heads/main'
        const url = canonicalGitUrl(repo.owner, repo.name)
        if ((await fs.stat(destination).catch(() => null)) !== null) {
          const reason = '本地已有同名目录'
          await recordSkippedTask({
            batchId,
            batchLabel,
            kind: 'fetch',
            objectName: repo.name,
            reason,
            target: { owner: repo.owner, repo: repo.name, url, ref },
            accountId: repoAccountId
          })
          items.push(batchSkipped(key, repo.name, reason))
          continue
        }
        try {
          const task = await service.cloneRemote({
            url,
            destination,
            ref,
            ...(repoAccountId ? { accountId: repoAccountId } : {}),
            batchId,
            batchLabel
          })
          items.push(batchQueued(key, repo.name, [task]))
        } catch (error) {
          const reason = reasonOf(error)
          await recordSkippedTask({
            batchId,
            batchLabel,
            kind: 'fetch',
            objectName: repo.name,
            reason,
            target: { owner: repo.owner, repo: repo.name, url, ref },
            accountId: repoAccountId
          })
          items.push(batchSkipped(key, repo.name, reason))
        }
      }
      emit({ type: 'snapshot-changed', reason: 'batch-clone' })
      return { batchId, items }
    },

    async batchDownloadRepos(
      repos: BatchRepoTarget[],
      destinationRoot: string,
      branch?: string
    ): Promise<BatchOperationResult> {
      const batchId = newBatchId()
      const batchLabel = '批量下载文件'
      const root = path.resolve(destinationRoot)
      await fs.mkdir(root, { recursive: true })
      const items: BatchItemResult[] = []
      const jobs: Array<{ index: number; key: string; repo: BatchRepoTarget; destination: string; ref: string; accountId?: string }> = []
      const plannedNames = new Set<string>()
      const accountId = activeAccount()?.id
      const requestedBranch = branch?.trim() ?? ''
      const requestedRef = requestedBranch ? fullRef(requestedBranch) : null
      const invalidBranch = requestedBranch.length > 0 && requestedRef === null
      for (const [index, repo] of repos.entries()) {
        const key = `${repo.owner}/${repo.name}`
        const repoAccountId = accountForOwner(repo.owner)?.id ?? accountId
        const destination = path.join(root, repo.name)
        const url = canonicalGitUrl(repo.owner, repo.name)
        const fallbackRef = fullRef(repo.defaultBranch ?? 'main') ?? 'refs/heads/main'
        const ref = requestedRef ?? fallbackRef
        if (invalidBranch) {
          const reason = `远程分支名称无效：${requestedBranch}`
          await recordSkippedTask({
            batchId,
            batchLabel,
            kind: 'export',
            objectName: repo.name,
            reason,
            target: { owner: repo.owner, repo: repo.name, url, ref: fallbackRef },
            accountId: repoAccountId
          })
          items[index] = batchSkipped(key, repo.name, reason)
          continue
        }
        if ((await fs.stat(destination).catch(() => null)) !== null) {
          const reason = '本地已有同名目录'
          await recordSkippedTask({
            batchId,
            batchLabel,
            kind: 'export',
            objectName: repo.name,
            reason,
            target: { owner: repo.owner, repo: repo.name, url, ref },
            accountId: repoAccountId
          })
          items[index] = batchSkipped(key, repo.name, reason)
          continue
        }
        if (plannedNames.has(repo.name)) {
          const reason = `多个所选仓库同名，目标目录 ${destination} 冲突`
          await recordSkippedTask({
            batchId,
            batchLabel,
            kind: 'export',
            objectName: repo.name,
            reason,
            target: { owner: repo.owner, repo: repo.name, url, ref },
            accountId: repoAccountId
          })
          items[index] = batchSkipped(key, repo.name, reason)
          continue
        }
        plannedNames.add(repo.name)
        jobs.push({ index, key, repo, destination, ref, ...(repoAccountId ? { accountId: repoAccountId } : {}) })
      }

      // D83: download jobs for different repos may run concurrently. Each
      // `pullFilesToLocal` waits for its own export task, but all of them are
      // enqueued before waiting, so the engine can fill its concurrency slots.
      await Promise.all(
        jobs.map(async (job) => {
          try {
            await service.pullFilesToLocal({
              owner: job.repo.owner,
              repo: job.repo.name,
              ref: job.ref,
              destination: job.destination,
              ...(job.accountId ? { accountId: job.accountId } : {}),
              batchId,
              batchLabel
            })
            const task = taskStore
              .list()
              .filter(
                (entry) =>
                  entry.batchId === batchId &&
                  entry.kind === 'export' &&
                  entry.objectName === `${job.repo.owner}/${job.repo.name}`
              )
              .sort((a, b) => b.createdAt - a.createdAt)[0]
            items[job.index] = batchQueued(job.key, job.repo.name, task ? [task] : [])
          } catch (error) {
            const reason = reasonOf(error)
            const task = taskStore
              .list()
              .filter(
                (entry) =>
                  entry.batchId === batchId &&
                  entry.kind === 'export' &&
                  entry.objectName === `${job.repo.owner}/${job.repo.name}`
              )
              .sort((a, b) => b.createdAt - a.createdAt)[0]
            items[job.index] = { ...batchFailed(job.key, job.repo.name, reason), taskIds: task ? [task.id] : [] }
          }
        })
      )
      emit({ type: 'snapshot-changed', reason: 'batch-download' })
      return { batchId, items }
    },

    // --- remote management -------------------------------------------------
    async deleteRemoteRepo(owner: string, repo: string) {
      const account = accountForOwner(owner) ?? activeAccount()
      const pat = await requirePatFor(account?.id, 'repo.delete', '删除仓库所需 PAT')
      await githubAnonymous(pat).deleteRepo(owner, repo)
      const cache = account ? readRepoCache(account.id) : null
      if (account && cache) {
        const repos = cache.repos.filter(
          (entry: GithubRepo) =>
            !(entry.owner.toLowerCase() === owner.toLowerCase() && entry.name.toLowerCase() === repo.toLowerCase())
        )
        writeRepoCache(account.id, { ...cache, repos })
      }
      emit({ type: 'snapshot-changed', reason: 'remote-repo-deleted' })
    },

    async deleteRemoteBranch(objectId: string, ref: string) {
      const object = index.get(objectId)
      if (!object) throw new YichuanError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      const remote = object.remote ?? object.target
      if (!remote) throw new YichuanError('invalid_request', '该对象尚未关联远端仓库。', { action: 'check_target' })
      const full = fullRef(ref) ?? ref
      const pat = await requirePatFor(
        accountForObject(object)?.id,
        'branch.delete',
        '删除分支所需 PAT'
      )
      await githubAnonymous(pat).deleteRef(remote.owner, remote.repo, full)
      const bases = { ...object.bases }
      delete bases[full]
      const updated = await index.update(object.id, { bases, lastActivityAt: clock.now() })
      emit({ type: 'object-updated', object: updated })
      emit({ type: 'snapshot-changed', reason: 'remote-branch-deleted' })
    },

    // --- diagnostics -------------------------------------------------------
    async runDoctor(): Promise<DoctorReport> {
      const sections: DoctorSection[] = []

      sections.push(
        await checkSection('GitHub API 连通', 'open_settings', async () => {
          const user = await currentGithubUser()
          if (!user) throw notConfigured('GitHub 账号（PAT）', '账号')
          return `已登录 ${user.login}`
        })
      )

      sections.push(
        await checkSection('PAT 权限项', 'open_settings', async () => {
          const states = await patManager.statuses()
          const covered = states.filter((state) => state.covered)
          if (covered.length === 0) throw notConfigured('GitHub PAT', '账号')
          const optional = new Set(PERMISSION_META.filter((meta) => meta.optional).map((meta) => meta.item))
          const missing = states
            .filter((state) => !state.covered && !optional.has(state.item))
            .map((state) => state.item)
          if (missing.length > 0) {
            throw new YichuanError('not_configured', `缺少权限项：${missing.join('、')}。`, {
              action: 'open_settings'
            })
          }
          return `已覆盖 ${covered.length} 项`
        })
      )

      sections.push(
        await checkSection('OneDrive 授权', 'reauthorize', async () => {
          const tokens = await readOdTokens()
          const account = config().onedrive.account
          if (!tokens || !account) throw notConfigured('OneDrive 授权', 'OneDrive')
          return `${account.email ?? account.displayName}（访问令牌有效期至 ${new Date(tokens.expiresAt).toISOString()}）`
        })
      )

      sections.push(
        await checkSection('OneDrive AppFolder 可写', 'reauthorize', async () => {
          const graph = await graphClient()
          await graph.ensureAppFolder()
          await graph.ensureFolder('in')
          const quota = await graph.getQuota().catch(() => null)
          return quota
            ? `AppFolder 可写；已用 ${quota.used} / ${quota.total} 字节`
            : 'AppFolder 可写'
        })
      )

      sections.push(
        await checkSection('替身状态', 'deploy_relay', async () => {
          const relay = activeAccount()?.relay ?? null
          const address = relaySummary()
          if (relay === null) throw notConfigured('替身（仓库）', '替身')
          if (address.owner === null || address.repo === null || relay.deployedAt === null) {
            throw notConfigured('替身（仓库）', '替身')
          }
          const selfCheck = relay.lastSelfCheck
          if (selfCheck && !selfCheck.ok) {
            throw new YichuanError('internal', `最近一次自检失败：${selfCheck.message ?? '未知原因'}。`, {
              action: 'deploy_relay'
            })
          }
          const version = relay.version !== null ? ` v${relay.version}` : ''
          return `${address.owner}/${address.repo} @ ${relay.branch}${version}`
        })
      )

      sections.push(
        await checkSection('本地 git / tar', 'fix_workspace', async () => {
          const [gitPath, tarPath] = await Promise.all([runner.which('git'), runner.which('tar')])
          if (!gitPath || !tarPath) {
            throw new YichuanError('not_configured', '系统缺少 git 或 tar，可执行文件不可用。', {
              action: 'fix_workspace'
            })
          }
          return `git: ${gitPath}；tar: ${tarPath}`
        })
      )

      sections.push(
        await checkSection('工作区', 'fix_workspace', async () => {
          const roots = config().workspace.roots
          if (roots.length === 0) return '未设置（可选）'
          const missing: string[] = []
          for (const root of roots) {
            const stat = await fs.stat(root).catch(() => null)
            if (!stat?.isDirectory()) missing.push(root)
          }
          if (missing.length > 0) {
            throw new YichuanError('invalid_request', '部分工作区路径不存在（会被静默忽略）。', {
              action: 'fix_workspace',
              detail: missing.join(' | ')
            })
          }
          return roots.join(' | ')
        })
      )

      return { at: clock.now(), ok: sections.every((section) => section.ok), sections }
    },

    async exportLogs(): Promise<ExportLogsResult> {
      const exportsDir = path.join(paths.dataDir, 'exports')
      const stamp = new Date(clock.now()).toISOString().replace(/[:.]/gu, '-')
      const stage = path.join(exportsDir, `${stamp}.stage`)
      const target = path.join(exportsDir, `${stamp}.tar`)
      await ensureDir(stage)
      let files = 0
      try {
        const logFile = paths.logFile
        const logStat = await fs.stat(logFile).catch(() => null)
        if (logStat) {
          await fs.copyFile(logFile, path.join(stage, 'app.jsonl'))
          files += 1
        }
        const tasksStat = await fs.stat(paths.tasksFile).catch(() => null)
        if (tasksStat) {
          await fs.copyFile(paths.tasksFile, path.join(stage, 'tasks.json'))
          files += 1
        }
        await writeJsonAtomic(path.join(stage, 'config.json'), sanitizeForExport(config()))
        files += 1
        await writeJsonAtomic(path.join(stage, 'meta.json'), {
          app: deps.appVersion,
          exportedAt: new Date(clock.now()).toISOString(),
          dataDir: paths.dataDir
        })
        files += 1
        await archive.pack(stage, target)
      } finally {
        await fs.rm(stage, { recursive: true, force: true }).catch(() => undefined)
      }
      return { path: target, files }
    },

    async clearAppFolder() {
      return withBusy('清理云端', async () => {
        const graph = await graphClient()
        const removed = await graph.deleteAll()
        emit({ type: 'snapshot-changed', reason: 'appfolder-cleared' })
        return { removed }
      })
    }
  }

  return service
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const KIND_LABELS: Record<TaskRecord['kind'], string> = {
  push: '推送',
  fetch: '拉取',
  snapshot: '发布',
  export: '导出',
  doctor: '自检',
  download: '下载'
}

function stotedDuration(task: TaskRecord): number {
  if (!task.finishedAt) return 0
  return Math.max(0, task.finishedAt - task.createdAt)
}

/** Remove anything that smells like a credential before exporting the config. */
function sanitizeForExport(value: unknown): unknown {
  const secretKey = /(token|secret|pat|password|credential|authorization)/iu
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk)
    if (input && typeof input === 'object') {
      const output: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(input as Record<string, unknown>)) {
        output[key] = secretKey.test(key) ? '[redacted]' : walk(child)
      }
      return output
    }
    return input
  }
  return walk(value)
}

/** Re-exported for callers that want the same route metadata as the service. */
export { APP_VERSION, PERMISSION_ITEMS, refShortName, type RelayStatus }
