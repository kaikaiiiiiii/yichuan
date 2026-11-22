/**
 * `BighubService` implementation — the single state owner (BUILD.md §1).
 *
 * It wires the platform adapters and the task engine together, owns the event
 * bus, the AppSnapshot projection and the loopback HTTP server. Everything in
 * here is Electron-free: `main/` constructs one instance, `node --test` can
 * construct another over temp dirs and fakes.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import type {
  AddDirRequest,
  AddDirectoryRequest,
  AddRepoRequest,
  BighubService,
  CloneRequest,
  CredentialStatusView,
  ExportLogsResult,
  LocalServiceInfo,
  OnedriveAuthResult,
  ProbeResponse,
  PublishDirectoryRequest,
  PublishDirectoryResult,
  SettingsView,
  TaskListFilter
} from '../api'
import type {
  AppPaths,
  ArchiveTool,
  Clock,
  CommandRunner,
  ExternalOpener,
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
  AppConfig,
  AppSnapshot,
  BranchStatus,
  CreateTaskRequest,
  DoctorReport,
  DoctorSection,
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
} from '../types'
import {
  APP_VERSION,
  PERMISSION_ITEMS,
  PERMISSION_META,
  SECRET_KEYS,
  SERVICE_SCHEMA
} from '../types'
import type { RelayStatus } from '../protocol'
import { BighubError, describeErrorForLog, isBighubError, notConfigured, toBighubError } from '../errors'
import { ensureDir, readJsonStrict, writeJsonAtomic } from '../util/json'
import { createGit } from '../util/git'
import { createArchiveTool } from '../util/archive'
import { newObjectId } from '../util/ids'
import { createConfigStore } from '../config/store'
import { BUILTIN_OD_CLIENT_ID } from '../config/builtin'
import { createSecretStore } from '../credentials/secretStore'
import { createPatManager } from '../credentials/patManager'
import { createGithubClient } from '../github/client'
import { canonicalGitUrl, parseGithubRemote } from '../github/url'
import { createOAuthClient } from '../onedrive/oauth'
import { createLoopbackAuthFlow } from '../onedrive/loopback'
import { createGraphClient } from '../onedrive/graph'
import { createTemplateLoader } from '../relaydeploy/template'
import { createRelayDeployer } from '../relaydeploy/deployer'
import { createObjectIndex } from '../objects/store'
import { scanWorkspace } from '../objects/scanner'
import { computeBranchStatuses, deriveBadge, inspectRepo, refShortName } from '../objects/inspector'
import { createProbeService } from '../objects/probe'
import { createTaskEngine } from '../tasks/engine'
import { createTaskStore } from '../tasks/store'
import type { EngineClients, TaskEngineDeps } from '../tasks/types'
import { fullRef } from '../tasks/kinds/common'
import { isTerminalState } from '../tasks/reconcile'
import { createLocalHttpServer } from './httpServer'
import type { LocalHttpServer } from './httpServer'

export interface ServiceDeps {
  paths: AppPaths
  clock: Clock
  logger: Logger
  runner: CommandRunner
  secretBackend: SecretBackend
  openExternal: ExternalOpener
  appVersion: string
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

export async function createBighubService(deps: ServiceDeps): Promise<BighubService> {
  const { paths, clock, logger, runner, secretBackend } = deps

  const configStore = createConfigStore(paths, clock)
  const secretStore = createSecretStore({ paths: { dataDir: paths.dataDir }, backend: secretBackend, clock })
  const index = createObjectIndex(paths, clock)
  const taskStore = createTaskStore(paths, clock)
  const git: GitPort = createGit(runner)
  const archive: ArchiveTool = createArchiveTool(runner)

  const githubClientFactory: GithubClientFactory = (options) => createGithubClient(options)
  const apiBase = (): string => configStore.get().github.apiBase
  const patManager = createPatManager({
    secrets: secretStore,
    githubFactory: githubClientFactory,
    clock,
    getApiBase: apiBase,
    getProbeRepos: async () =>
      index
        .list()
        .filter((object) => object.remote !== null)
        .slice(0, 1)
        .map((object) => ({ owner: object.remote?.owner ?? '', repo: object.remote?.repo ?? '' }))
        .filter((entry) => entry.owner.length > 0)
  })

  const githubAnonymous = (pat: string | null): GithubApi =>
    createGithubClient({ token: pat ?? '', apiBase: apiBase() })

  const probes = createProbeService({
    githubFactory: githubAnonymous,
    patManager,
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
  let httpServer: LocalHttpServer | null = null
  let autoRepoRefreshTimer: NodeJS.Timeout | null = null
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

  function relayPin(): { owner: string | null; repo: string | null; branch: string; configured: boolean } {
    const relay = config().relay
    return {
      owner: relay.owner,
      repo: relay.repo,
      branch: relay.branch,
      configured: Boolean(relay.owner && relay.repo)
    }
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
      scopes: od.scope ?? undefined
    })
  }

  async function getAccessToken(): Promise<string> {
    const tokens = await readOdTokens()
    if (!tokens) {
      throw new BighubError('not_configured', '尚未授权 OneDrive。请到 设置 → OneDrive 完成授权。', {
        action: 'open_settings',
        detail: 'missing: onedrive token'
      })
    }
    if (tokens.expiresAt > clock.now() + TOKEN_REFRESH_SKEW_MS) return tokens.accessToken
    if (!tokens.refreshToken) {
      throw new BighubError('auth', 'OneDrive 授权已过期，请重新授权。', { action: 'reauthorize' })
    }
    const refreshed = await oauthClient().refresh(tokens.refreshToken)
    const merged: ODTokens = {
      ...refreshed,
      refreshToken: refreshed.refreshToken ?? tokens.refreshToken,
      scope: refreshed.scope ?? tokens.scope
    }
    await writeOdTokens(merged)
    await configStore
      .update({ onedrive: { scope: merged.scope ?? undefined } })
      .catch(() => undefined)
    return merged.accessToken
  }

  async function graphClient(): Promise<GraphClient> {
    const accessToken = await getAccessToken()
    const od = config().onedrive
    return createGraphClient({
      accessToken,
      graphBase: od.graphBase,
      chunkSize: config().advanced.uploadChunkSize,
      downloadChunkSize: config().advanced.downloadChunkSize
    })
  }

  async function graphClientWithToken(accessToken: string): Promise<GraphClient> {
    const od = config().onedrive
    return createGraphClient({
      accessToken,
      graphBase: od.graphBase,
      chunkSize: config().advanced.uploadChunkSize,
      downloadChunkSize: config().advanced.downloadChunkSize
    })
  }

  async function hasOdTokens(): Promise<boolean> {
    return (await readOdTokens()) !== null
  }

  async function relayKey(): Promise<string> {
    const key = await secretStore.get(SECRET_KEYS.relayKey)
    if (!key) {
      throw new BighubError('not_configured', '尚未生成替身密钥，请先部署替身。', {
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

  async function requirePat(item: PermissionItem, label: string): Promise<string> {
    const pat = await patManager.resolve(item)
    if (!pat) {
      throw new BighubError('not_configured', `尚未配置${label}。请到 设置 → 账号 完成配置。`, {
        action: 'open_settings',
        detail: `missing: ${item}`
      })
    }
    return pat
  }

  async function currentGithubUser(): Promise<{ login: string } | null> {
    const configured = config().github.user
    if (configured) return { login: configured.login }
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

  function relayDeployer(): RelayDeployer {
    if (deployerInstance) return deployerInstance
    deployerInstance = createRelayDeployer({
      templateLoader,
      githubFactory: githubClientFactory,
      patManager,
      secrets: secretStore,
      getApiBase: apiBase,
      getPin: () => {
        const relay = config().relay
        return {
          owner: relay.owner,
          repo: relay.repo,
          branch: relay.branch,
          visibility: relay.visibility
        }
      },
      savePin: async (pin) => {
        await configStore.update({
          relay: {
            owner: pin.owner,
            repo: pin.repo,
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
        const user = await currentGithubUser()
        if (!user) {
          throw new BighubError('not_configured', '尚未配置 GitHub 账号。请到 设置 → 账号 录入 PAT。', {
            action: 'open_settings'
          })
        }
        return user.login
      },
      clock,
      logger
    })
    return deployerInstance
  }

  function relaySummary(): RelaySummary {
    const relay = config().relay
    const configured = Boolean(relay.owner && relay.repo)
    return {
      configured,
      owner: relay.owner,
      repo: relay.repo,
      visibility: configured ? relay.visibility : null,
      version: relay.version,
      schema: relay.schema,
      deployedAt: relay.deployedAt,
      deployedCommit: relay.deployedCommit,
      lastSelfCheck: relay.lastSelfCheck,
      repoUrl: configured ? `https://github.com/${relay.owner}/${relay.repo}` : null
    }
  }

  // --- Engine --------------------------------------------------------------

  function requireEngine(): NonNullable<typeof engine> {
    if (!engine) {
      throw new BighubError('internal', '服务尚未初始化完成。', { action: 'retry' })
    }
    return engine
  }

  function engineDeps(): TaskEngineDeps {
    const clients: EngineClients = {
      github: (pat) => githubAnonymous(pat),
      graph: () => graphClient(),
      odAccessToken: () => getAccessToken(),
      relayPin,
      kgKey: () => relayKey(),
      templateLoader
    }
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
      index,
      taskStore,
      emit,
      clients,
      getActiveTaskIds: (objectId: string) =>
        (engine ? engine.list() : taskStore.list())
          .filter((task) => task.objectId === objectId && !isTerminalState(task.state))
          .map((task) => task.id),
      onTaskSettled: () => {
        void configStore.save(configStore.get()).catch(() => undefined)
      },
      probes,
      selfcheckSink: async (result: SelfCheckResult) => {
        await configStore.update({ relay: { lastSelfCheck: result } })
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

  async function permissionStates(): Promise<PermissionReport> {
    try {
      return await patManager.report(false)
    } catch {
      return { checkedAt: clock.now(), states: [], user: null }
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

  async function buildSnapshot(): Promise<AppSnapshot> {
    const cfg = config()
    const tasks = taskStore.list()
    const objects = index.list()
    const report = await permissionStates()
    const odStatus = await onedriveCredentialStatus()
    const key = await secretStore.get(SECRET_KEYS.relayKey).catch(() => null)

    const objectViews = objects
      .slice()
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .map((object) => {
        const activeTaskIds = tasks
          .filter((task) => task.objectId === object.id && !isTerminalState(task.state))
          .map((task) => task.id)
        return { ...object, badge: deriveBadge(object, undefined, activeTaskIds), activeTaskIds }
      })

    return {
      app: {
        version: deps.appVersion,
        startedAt,
        dataDir: paths.dataDir,
        httpUrl: localInfo?.url ?? null
      },
      configured: {
        github: cfg.github.user !== null || report.states.some((state) => state.covered),
        onedrive: odStatus.authorized,
        relay: Boolean(cfg.relay.owner && cfg.relay.repo),
        workspace: cfg.workspace.root !== null
      },
      github: {
        user: cfg.github.user,
        autoRefreshRepos: cfg.github.autoRefreshRepos,
        remoteRepos: cfg.github.repoCache
      },
      onedrive: { account: cfg.onedrive.account, authorizedAt: cfg.onedrive.authorizedAt },
      relay: relaySummary(),
      workspace: { root: cfg.workspace.root },
      notifications: { enabled: cfg.notifications.enabled },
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
    return {
      github: {
        apiBase: cfg.github.apiBase,
        user: cfg.github.user?.login ?? null,
        autoRefreshRepos: cfg.github.autoRefreshRepos
      },
      onedrive: {
        tenant: cfg.onedrive.tenant,
        account: cfg.onedrive.account?.email ?? cfg.onedrive.account?.displayName ?? null,
        authorizedAt: cfg.onedrive.authorizedAt
      },
      relay: {
        owner: cfg.relay.owner,
        repo: cfg.relay.repo,
        branch: cfg.relay.branch,
        visibility: cfg.relay.visibility,
        repoUrl: relaySummary().repoUrl
      },
      workspace: { root: cfg.workspace.root },
      notifications: { enabled: cfg.notifications.enabled },
      advanced: cfg.advanced,
      dataDir: paths.dataDir,
      appVersion: deps.appVersion
    }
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
        detail: isBighubError(error) ? error.detail ?? null : null
      })
    }
  }

  async function runPostDeploySelfCheck(): Promise<RelaySummary> {
    const cfg = config()
    const odOk = await hasOdTokens()
    const dispatchOk = await hasPat('repo.dispatch')
    if (!odOk || !dispatchOk) {
      const skipped: SelfCheckResult = {
        at: clock.now(),
        ok: false,
        version: cfg.relay.version !== null ? String(cfg.relay.version) : null,
        schema: cfg.relay.schema,
        message: odOk ? '缺少派发凭据，已跳过自检。' : '尚未授权 OneDrive，已跳过自检。',
        durationMs: 0
      }
      await configStore.update({ relay: { lastSelfCheck: skipped } })
      emit({ type: 'snapshot-changed', reason: 'relay-selfcheck-skipped' })
      return relaySummary()
    }
    if (!engine || !cfg.relay.owner || !cfg.relay.repo) return relaySummary()
    try {
      await ensureTransferFolders()
      logger.info('service', '替身自检：派发 doctor 任务', { owner: cfg.relay.owner, repo: cfg.relay.repo })
      const task = await requireEngine().enqueue({ kind: 'doctor', label: '自检' })
      const settled = await requireEngine().waitFor(task.id, 180_000)
      logger.info('service', '替身自检：结束', { state: settled.state, ok: settled.error === null })
    } catch (error) {
      logger.warn('service', '部署后自检任务失败', { error: describeErrorForLog(error) })
    }
    emit({ type: 'snapshot-changed', reason: 'relay-selfcheck' })
    return relaySummary()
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
      const normalized = isBighubError(error) ? error : toBighubError(error)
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
        url: remote.url,
        githubFullName: parsed ? `${parsed.owner}/${parsed.repo}` : null
      }
    })
  }

  async function buildRepoRecord(inputPath: string): Promise<ObjectRecord> {
    const resolved = path.resolve(inputPath)
    const stat = await fs.stat(resolved).catch(() => null)
    if (!stat || !stat.isDirectory()) {
      throw new BighubError('invalid_request', '目录不存在，请检查路径。', { action: 'check_target' })
    }
    const inspected = await inspectRepo({ path: resolved, git, clock })
    if (!inspected.isRepo) {
      throw new BighubError('invalid_request', '该目录不是 git 仓库。', { action: 'check_target' })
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

  /**
   * Legacy index records predate `remoteCount` (the field that lets the library
   * show `多个远端`). Inspect them once in the background; the first paint can
   * fall back to the origin remote, then the grid patches itself.
   */
  async function hydrateRemoteCounts(): Promise<void> {
    const candidates = index.list().filter(
      (object) =>
        object.kind === 'repo' &&
        (object.remoteCount === undefined || object.remotes === undefined) &&
        !object.path.startsWith('remote://')
    )
    if (candidates.length === 0) return
    let changed = false
    await Promise.all(
      candidates.map(async (object) => {
        try {
          const inspected = await inspectRepo({ path: object.path, git, clock })
          if (!inspected.isRepo) return
          await index.update(object.id, {
            remoteCount: inspected.remotes.length,
            remotes: toRemoteViews(inspected.remotes)
          })
          changed = true
        } catch {
          // A moved/deleted checkout stays on the origin fallback.
        }
      })
    )
    if (changed) emit({ type: 'snapshot-changed', reason: 'remote-counts' })
  }

  async function fetchRemoteReposCache(): Promise<GithubRepoCache> {
    const pat = await requirePat('github.read', '读取 GitHub 仓库列表所需 PAT')
    const repos = await githubAnonymous(pat).listOwnerRepos()
    const cache: GithubRepoCache = { fetchedAt: clock.now(), repos }
    await configStore.update({ github: { repoCache: cache } })
    return cache
  }

  /**
   * Daily cache refresh for the GitHub library. The UI always paints the cache
   * first; this only runs when the setting is on and the cache is older than a
   * day (or missing). Failures are logged and retried on the next day window.
   */
  async function maybeAutoRefreshRemoteRepos(): Promise<void> {
    const github = config().github
    if (!github.autoRefreshRepos) return
    const now = clock.now()
    if (github.repoCache && now - github.repoCache.fetchedAt < DAY_MS) return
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

  // --- The service object --------------------------------------------------

  const service: BighubService = {
    async init() {
      await configStore.load()
      await index.load()
      await taskStore.load()
      await taskStore.trim().catch(() => undefined)

      serviceFile = await loadServiceFile()
      engine = createTaskEngine(engineDeps())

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

      // DECISIONS §4: startup reconciliation is asynchronous; the window may
      // paint immediately.
      void service
        .refresh()
        .catch((error) => logger.warn('service', '启动对账失败', { error: describeErrorForLog(error) }))
      void hydrateRemoteCounts().catch((error) =>
        logger.warn('service', '读取远端数量失败', { error: describeErrorForLog(error) })
      )
      void maybeAutoRefreshRemoteRepos()
      autoRepoRefreshTimer = setInterval(() => {
        void maybeAutoRefreshRemoteRepos()
      }, 60 * 60 * 1000)
      autoRepoRefreshTimer.unref?.()
      return identity
    },

    async dispose() {
      if (disposed) return
      disposed = true
      if (autoRepoRefreshTimer !== null) {
        clearInterval(autoRepoRefreshTimer)
        autoRepoRefreshTimer = null
      }
      await httpServer?.stop().catch(() => undefined)
      httpServer = null
      await engine?.dispose().catch(() => undefined)
      engine = null
      await taskStore.save().catch(() => undefined)
      await index.save().catch(() => undefined)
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

    // --- settings & credentials -------------------------------------------
    async settings() {
      return buildSettings()
    },

    async updateSettings(patch: SettingsPatch) {
      await configStore.update(patch as Parameters<typeof configStore.update>[0])
      emit({ type: 'snapshot-changed', reason: 'settings' })
      return buildSettings()
    },

    async submitPat(pat: string, item?: PermissionItem) {
      const report = await patManager.submit(pat, item)
      await configStore.update({
        github: {
          user: report.user,
          permissions: report.states
        }
      })
      emit({ type: 'snapshot-changed', reason: 'pat' })
      return report
    },

    async removePat() {
      await patManager.removeAll()
      await configStore.update({ github: { user: null, permissions: [] } })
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
      const key = await secretStore.get(SECRET_KEYS.relayKey).catch(() => null)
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
          await configStore.update({
            onedrive: {
              account: { id: account.id, displayName: account.displayName, email: account.email },
              authorizedAt: clock.now(),
              scope: tokens.scope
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
          const normalized = isBighubError(error) ? error : toBighubError(error)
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
        return { used: quota.used, total: quota.total, remaining: quota.remaining }
      } catch (error) {
        logger.warn('service', '读取 OneDrive 配额失败', { error: describeErrorForLog(error) })
        const cached = config().onedrive.quota
        return cached ? { used: cached.used, total: cached.total, remaining: cached.remaining } : null
      }
    },

    // --- relay -------------------------------------------------------------
    async deployRelay(options) {
      return withBusy('部署替身', async () => {
        try {
          logger.info('service', '部署替身：开始', { owner: options?.owner ?? null, repo: options?.repo ?? null })
          await relayDeployer().deploy(options)
          logger.info('service', '部署替身：仓库与 secret 就绪，开始自检')
          const summary = await runPostDeploySelfCheck()
          logger.info('service', '部署替身：完成', {
            configured: summary.configured,
            selfCheck: summary.lastSelfCheck?.ok ?? null
          })
          return summary
        } catch (error) {
          logger.warn('service', '部署替身失败', { error: describeErrorForLog(error) })
          throw error
        }
      })
    },

    async upgradeRelay() {
      return withBusy('升级替身', async () => {
        try {
          logger.info('service', '升级替身：开始')
          await relayDeployer().upgrade()
          logger.info('service', '升级替身：注入完成，开始自检')
          const summary = await runPostDeploySelfCheck()
          logger.info('service', '升级替身：完成', { selfCheck: summary.lastSelfCheck?.ok ?? null })
          return summary
        } catch (error) {
          logger.warn('service', '升级替身失败', { error: describeErrorForLog(error) })
          throw error
        }
      })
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

    async runSelfCheck() {
      return withBusy('自检', async () => {
        await ensureTransferFolders()
        const task = await requireEngine().enqueue({ kind: 'doctor', label: '自检' })
        const settled = await requireEngine().waitFor(task.id, 180_000)
        const stored = config().relay.lastSelfCheck
        if (settled.state === 'done' && stored) return stored
        return {
          at: clock.now(),
          ok: false,
          version: config().relay.version !== null ? String(config().relay.version) : null,
          schema: config().relay.schema,
          message: settled.error?.message ?? (settled.state === 'done' ? '自检完成但未收到结果。' : '自检未完成。'),
          durationMs: stotedDuration(settled)
        }
      })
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
      const added = await index.add(record)
      emit({ type: 'object-updated', object: added })
      emit({ type: 'snapshot-changed', reason: 'object-added' })
      return added
    },

    async addDirectory(request: AddDirectoryRequest) {
      const resolved = path.resolve(request.path)
      const stat = await fs.stat(resolved).catch(() => null)
      if (!stat || !stat.isDirectory()) {
        throw new BighubError('invalid_request', '目录不存在，请检查路径。', { action: 'check_target' })
      }
      // Direct `.git` marker only: a plain folder nested inside another repo
      // must not be mistaken for a checkout (git rev-parse would find the parent).
      const gitMarker = await fs.stat(path.join(resolved, '.git')).catch(() => null)
      if (gitMarker) {
        const record = await buildRepoRecord(resolved)
        const added = await index.add(record)
        emit({ type: 'object-updated', object: added })
        emit({ type: 'snapshot-changed', reason: 'object-added' })
        return added
      }
      const now = clock.now()
      const record: ObjectRecord = {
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
        lastProbe: null,
        credentialMode: 'account',
        remoteKey: null
      }
      const added = await index.add(record)
      emit({ type: 'object-updated', object: added })
      emit({ type: 'snapshot-changed', reason: 'object-added' })
      return added
    },

    async addDir(request: AddDirRequest) {
      const resolved = path.resolve(request.path)
      const stat = await fs.stat(resolved).catch(() => null)
      if (!stat || !stat.isDirectory()) {
        throw new BighubError('invalid_request', '目录不存在，请检查路径。', { action: 'check_target' })
      }
      const ref = fullRef(request.ref)
      if (!ref) throw new BighubError('invalid_request', '目标分支缺失。', { action: 'check_target' })
      const url = canonicalGitUrl(request.owner, request.repo)
      const now = clock.now()
      const remote = { owner: request.owner, repo: request.repo, url }
      const record: ObjectRecord = {
        id: newObjectId(now),
        kind: 'dir',
        name: path.basename(resolved),
        path: resolved,
        remote,
        remoteCount: 1,
        target: { ...remote, ref },
        bases: {},
        currentBranch: null,
        addedAt: now,
        lastActivityAt: now,
        lastProbe: null,
        credentialMode: 'account',
        remoteKey: `${request.owner}/${request.repo}`.toLowerCase()
      }
      const added = await index.add(record)
      emit({ type: 'object-updated', object: added })
      emit({ type: 'snapshot-changed', reason: 'object-added' })
      return added
    },

    async listRemoteRepos(): Promise<GithubRepo[]> {
      const pat = await requirePat('github.read', '读取仓库所需 PAT')
      return githubAnonymous(pat).listOwnerRepos()
    },

    async initLocalGit(id: string): Promise<ObjectRecord> {
      const object = index.get(id)
      if (!object) throw new BighubError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      if (object.kind !== 'dir') {
        throw new BighubError('invalid_request', '这个对象已经是 git 仓库。', { action: 'none' })
      }
      const stat = await fs.stat(object.path).catch(() => null)
      if (!stat || !stat.isDirectory()) {
        throw new BighubError('invalid_request', '目录不存在，请检查路径。', { action: 'fix_workspace' })
      }
      await git.init(object.path)
      const inspected = await inspectRepo({ path: object.path, git, clock })
      const remote = inspected.remote
      const updated = await index.update(object.id, {
        kind: 'repo',
        remote,
        remoteCount: inspected.remotes.length,
        remotes: toRemoteViews(inspected.remotes),
        currentBranch: inspected.currentBranch,
        remoteKey: remote ? `${remote.owner}/${remote.repo}`.toLowerCase() : null,
        lastActivityAt: clock.now()
      })
      emit({ type: 'object-updated', object: updated })
      emit({ type: 'snapshot-changed', reason: 'local-git-initialized' })
      return updated
    },

    async publishDirectory(id: string, request: PublishDirectoryRequest): Promise<PublishDirectoryResult> {
      const object = index.get(id)
      if (!object) throw new BighubError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      if (object.kind !== 'dir') {
        throw new BighubError('invalid_request', '只有普通目录需要配置发布目标。', { action: 'none' })
      }
      const owner = (request.owner?.trim() || object.target?.owner || '').trim()
      const repo = (request.repo?.trim() || object.target?.repo || '').trim()
      const ref = fullRef((request.ref?.trim() || object.target?.ref || '').trim())
      if (!owner || !repo || !ref) {
        throw new BighubError('invalid_request', '请先填写发布目标 owner、仓库名和分支。', {
          action: 'check_target'
        })
      }

      const pushPat = await requirePat('repo.push', '发布目录')
      const reuseExistingTarget =
        Boolean(object.target) && !request.owner && !request.repo && !request.ref
      if (!reuseExistingTarget) {
        const client = githubAnonymous(pushPat)
        let exists = true
        try {
          await client.getRepo(owner, repo)
        } catch (error) {
          if (isBighubError(error) && error.errorClass === 'target_not_found') exists = false
          else throw error
        }
        if (!exists) {
          if (request.createIfMissing === false) {
            throw new BighubError('target_not_found', '目标仓库不存在，请先创建或勾选新建。', {
              action: 'check_target',
              detail: `${owner}/${repo}`
            })
          }
          const createPat = await requirePat('repo.create', '创建发布目标仓库')
          const createClient = githubAnonymous(createPat)
          const me = await createClient.getAuthenticatedUser()
          if (me.login.toLowerCase() !== owner.toLowerCase()) {
            throw new BighubError(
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

      const remote = { owner, repo, url: canonicalGitUrl(owner, repo) }
      const updated = await index.update(object.id, {
        remote,
        remoteCount: 1,
        target: { ...remote, ref },
        remoteKey: `${owner}/${repo}`.toLowerCase(),
        lastActivityAt: clock.now()
      })
      emit({ type: 'object-updated', object: updated })
      const task = await requireEngine().enqueue({
        kind: 'snapshot',
        objectId: object.id,
        mode: request.mode === 'overlay' ? 'overlay' : 'mirror'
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

    async renameObject(id: string, name: string) {
      const trimmed = name.trim()
      if (trimmed.length === 0) {
        throw new BighubError('invalid_request', '名称不能为空。', { action: 'none' })
      }
      const updated = await index.update(id, { name: trimmed })
      emit({ type: 'object-updated', object: updated })
      return updated
    },

    async scanWorkspace(): Promise<ScanCandidate[]> {
      const root = config().workspace.root
      if (!root) return []
      return scanWorkspace({ root, runner, index, clock })
    },

    async setWorkspace(root: string | null) {
      if (root !== null) {
        const resolved = path.resolve(root)
        const stat = await fs.stat(resolved).catch(() => null)
        if (!stat || !stat.isDirectory()) {
          throw new BighubError('invalid_request', '工作目录不存在或不是目录。', { action: 'fix_workspace' })
        }
        await configStore.update({ workspace: { root: resolved } })
      } else {
        await configStore.update({ workspace: { root: null } })
      }
      // D48: changing the workspace never touches registered objects.
      emit({ type: 'snapshot-changed', reason: 'workspace' })
    },

    async probeObject(id: string): Promise<ProbeResponse> {
      const object = index.get(id)
      if (!object) throw new BighubError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      return withBusy('探测中', async () => {
        const result = await probes.probe(object)
        emit({ type: 'snapshot-changed', reason: 'probe' })
        return { object: index.get(id) ?? object, probe: result }
      })
    },

    async inspectBranches(id: string): Promise<BranchStatus[]> {
      const object = index.get(id)
      if (!object) throw new BighubError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      return computeBranchStatuses({ object, git })
    },

    async listObjectRemotes(id: string): Promise<RemoteView[]> {
      const object = index.get(id)
      if (!object) throw new BighubError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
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
      const task = await requireEngine().enqueue(request)
      emit({ type: 'snapshot-changed', reason: 'task-created' })
      return task
    },

    async cloneRemote(request: CloneRequest) {
      if (!request.destination || request.destination.trim().length === 0) {
        throw new BighubError('invalid_request', '缺少克隆目标目录。', { action: 'check_target' })
      }
      const parsed = parseGithubRemote(request.url)
      if (!parsed) {
        throw new BighubError('invalid_request', '目标地址不是 GitHub 仓库，v1 只支持 GitHub。', {
          action: 'check_target',
          detail: request.url
        })
      }
      const task = await requireEngine().enqueue({
        kind: 'fetch',
        target: { url: parsed.url, ref: request.ref ?? '' },
        destination: request.destination,
        label: `${parsed.owner}/${parsed.repo}`
      })
      emit({ type: 'snapshot-changed', reason: 'clone-created' })
      return task
    },

    async retryTask(id: string) {
      const task = await requireEngine().retry(id)
      emit({ type: 'snapshot-changed', reason: 'task-retry' })
      return task
    },

    async getTask(id: string) {
      return requireEngine().get(id)
    },

    async listTasks(filter?: TaskListFilter) {
      return filterTasks(filter)
    },

    async refresh() {
      await withBusy('检查中', async () => {
        await requireEngine().refreshAll()
        lastRefreshAt = clock.now()
      })
      emit({ type: 'snapshot-changed', reason: 'refresh' })
    },

    async syncObject(id: string, options?: { all?: boolean; refs?: string[] }) {
      const object = index.get(id)
      if (!object) throw new BighubError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      if (object.kind !== 'repo') {
        throw new BighubError('invalid_request', '发布目录不支持同步，请使用发布功能。', { action: 'none' })
      }
      if (!object.remote) {
        throw new BighubError('invalid_request', '该对象尚未关联远端仓库。', { action: 'check_target' })
      }

      const probe = await probes.probe(object)
      if (!probe.ok) {
        throw new BighubError('network', probe.error ?? '无法读取远端状态，请稍后重试。', { action: 'retry' })
      }

      const wanted = options?.refs ? new Set(options.refs.map((ref) => fullRef(ref) ?? ref)) : null
      let branches = probe.branches
      if (options?.all === false) {
        branches = branches.filter((branch) => branch.isCurrent)
      }
      if (wanted) branches = branches.filter((branch) => wanted.has(branch.ref))
      branches = branches.slice().sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent))

      const engineRef = requireEngine()
      const tasks: TaskRecord[] = []
      const jump = object.remote

      for (const branch of branches) {
        if (branch.relation === 'equal' || branch.relation === 'unknown') continue
        const needsFetch = branch.relation === 'behind' || branch.relation === 'diverged' || branch.remoteOnly
        if (needsFetch) {
          tasks.push(
            await engineRef.enqueue({
              kind: 'fetch',
              objectId: object.id,
              target: { url: jump.url, ref: branch.ref },
              ref: branch.ref
            })
          )
        }
      }
      // D40/D47: pull first, then push — enqueue order is execution order
      // because the engine queue is serial (D19).
      for (const branch of branches) {
        if (branch.relation !== 'ahead' && !branch.localOnly) continue
        tasks.push(
          await engineRef.enqueue({
            kind: 'push',
            objectId: object.id,
            target: { url: jump.url, ref: branch.ref },
            ref: branch.ref
          })
        )
      }

      emit({ type: 'snapshot-changed', reason: 'sync' })
      return tasks
    },

    // --- remote management -------------------------------------------------
    async deleteRemoteRepo(owner: string, repo: string) {
      const pat = await requirePat('repo.delete', '删除仓库所需 PAT')
      await githubAnonymous(pat).deleteRepo(owner, repo)
      const cache = config().github.repoCache
      if (cache) {
        const repos = cache.repos.filter(
          (entry) => !(entry.owner.toLowerCase() === owner.toLowerCase() && entry.name.toLowerCase() === repo.toLowerCase())
        )
        await configStore.update({ github: { repoCache: { ...cache, repos } } })
      }
      emit({ type: 'snapshot-changed', reason: 'remote-repo-deleted' })
    },

    async deleteRemoteBranch(objectId: string, ref: string) {
      const object = index.get(objectId)
      if (!object) throw new BighubError('invalid_request', '对象不存在或已被移除。', { action: 'none' })
      const remote = object.remote ?? object.target
      if (!remote) throw new BighubError('invalid_request', '该对象尚未关联远端仓库。', { action: 'check_target' })
      const full = fullRef(ref) ?? ref
      const pat = await requirePat('branch.delete', '删除分支所需 PAT')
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
            throw new BighubError('not_configured', `缺少权限项：${missing.join('、')}。`, {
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
        await checkSection('替身状态', 'upgrade_relay', async () => {
          const relay = config().relay
          if (!relay.owner || !relay.repo) throw notConfigured('替身（仓库）', '替身')
          const selfCheck = relay.lastSelfCheck
          if (selfCheck && !selfCheck.ok) {
            throw new BighubError('internal', `最近一次自检失败：${selfCheck.message ?? '未知原因'}。`, {
              action: 'upgrade_relay'
            })
          }
          const version = relay.version !== null ? ` v${relay.version}` : ''
          return `${relay.owner}/${relay.repo} @ ${relay.branch}${version}`
        })
      )

      sections.push(
        await checkSection('本地 git / tar', 'fix_workspace', async () => {
          const [gitPath, tarPath] = await Promise.all([runner.which('git'), runner.which('tar')])
          if (!gitPath || !tarPath) {
            throw new BighubError('not_configured', '系统缺少 git 或 tar，可执行文件不可用。', {
              action: 'fix_workspace'
            })
          }
          return `git: ${gitPath}；tar: ${tarPath}`
        })
      )

      sections.push(
        await checkSection('工作目录', 'fix_workspace', async () => {
          const root = config().workspace.root
          if (!root) return '未设置（可选）'
          const stat = await fs.stat(root).catch(() => null)
          if (!stat || !stat.isDirectory()) {
            throw new BighubError('invalid_request', '工作目录不存在。', { action: 'fix_workspace' })
          }
          return root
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
  doctor: '自检'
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
