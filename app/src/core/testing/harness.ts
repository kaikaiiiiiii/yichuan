/**
 * End-to-end test harness: the whole kernel running against fake cloud services
 * and the real zero-dependency relay, with no credentials and no network.
 *
 * Composition (all real kernel code except the cloud boundaries):
 *
 *   createYichuanService  → real config/index/task stores, engine, HTTP service
 *   fakeGithub           → GitHub REST; refs of registered repos come from real
 *                          local bare repositories (`git for-each-ref`)
 *   fakeGraph            → OneDrive AppFolder (upload sessions, Range, delete)
 *   relayExecutor        → spawns `node relay/relay/main.mjs` per dispatch with
 *                          `git url.<file>.insteadOf` rewrites so the relay
 *                          pushes/clones local bare repos through the canonical
 *                          https URLs the manifest carries (D37 + e2e contract)
 *
 * The harness owns every temp directory and child process and removes them all
 * in `cleanup()`, so `node --test` leaves no ports or processes behind.
 */

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { YichuanService } from '../api'
import type { ConfigStore } from '../config/store'
import { createConfigStore } from '../config/store'
import { defaultConfig } from '../config/defaults'
import { createSecretStore } from '../credentials/secretStore'
import { generateRelayKey } from '../crypto/seal'
import { canonicalGitUrl } from '../github/url'
import type { AppPaths, Clock, CommandRunner, ExternalOpener, Logger, SecretBackend, SecretStore } from '../ports'
import { MANIFEST_SCHEMA, RELAY_VERSION } from '../protocol'
import { createYichuanService } from '../services/yichuanService'
import { APP_VERSION, PERMISSION_ITEMS, SECRET_KEYS } from '../types'
import type { AppConfig, TaskRecord } from '../types'
import { createClock } from '../util/clock'
import { createCommandRunner } from '../util/exec'
import { createLogger } from '../util/logger'
import { createFakeGithubServer } from './fakeGithub'
import type { FakeGithubServer } from './fakeGithub'
import { createFakeGraphServer } from './fakeGraph'
import type { FakeGraphServer } from './fakeGraph'
import { createFakeOpener } from './fakeOpener'
import type { FakeOpener } from './fakeOpener'
import { createFakeSecretBackend } from './fakeSecretBackend'
import { createLocalRelayExecutor } from './relayExecutor'
import type { LocalRelayExecutor } from './relayExecutor'
import { createTempPaths } from './tempPaths'

const execFileAsync = promisify(execFile)

/** Terminal task states (DESIGN §5.1). */
const TERMINAL_TASK_STATES = new Set(['done', 'failed', 'invalid'])

export interface E2eHarnessOptions {
  /** Repository root; defaults to the checkout the compiled tests live in. */
  workspaceRoot?: string
  /** D88: app workspace directory used by the automatic first-level scan. */
  appWorkspaceRoot?: string
  /** D99: several workspace roots; takes precedence over `appWorkspaceRoot`. */
  appWorkspaceRoots?: string[]
  /** PAT written for every permission item; defaults to `test-pat`. */
  pat?: string
  /** Simulate GitHub returning 204/no run id for workflow_dispatch. */
  dispatchWithoutRunDetails?: boolean
  /** D109: record proxy applications instead of touching a browser session. */
  applyProxy?: (proxy: import('../types').ProxyConfig) => void | Promise<void>
}

/** A local git repo with a bare "remote" registered in the fake GitHub. */
export interface LocalRepo {
  /** Repo name (`target-1`); also the bare directory name. */
  name: string
  /** Working copy path (what `service.addRepo` registers). */
  dir: string
  /** Bare repository path (the real remote refs). */
  bare: string
  /** Canonical clone URL stored as `origin` (D37). */
  url: string
  owner: string
  repo: string
  /** Run git in the working copy; rejects on non-zero exit. */
  git(args: string[]): Promise<string>
}

export interface E2eHarness {
  paths: AppPaths
  /** Root of the harness-owned temp data directory. */
  root: string
  clock: Clock
  logger: Logger
  runner: CommandRunner
  secretBackend: SecretBackend
  openExternal: FakeOpener
  configStore: ConfigStore
  secretStore: SecretStore
  fakeGithub: FakeGithubServer
  fakeGraph: FakeGraphServer
  relayExecutor: LocalRelayExecutor
  /** 32-byte base64 relay secret (`YIC_KEY`). */
  yicKey: string
  service: YichuanService
  /** Create a bare repo + working copy with one initial commit pushed. */
  makeLocalRepo(name: string): Promise<LocalRepo>
  /** Write a new file and commit it in the working copy; returns the new HEAD. */
  makeCommit(repo: LocalRepo, message: string): Promise<string>
  /** (Re)write every `github.pat.<item>` secret with `pat`. */
  seedPats(pat?: string): Promise<void>
  /** Poll `service.getTask` until a terminal state or throw. */
  waitForTask(taskId: string, timeoutMs?: number): Promise<TaskRecord>
  /** Poll an arbitrary condition. */
  waitFor<T>(probe: () => T | null | undefined | false, timeoutMs?: number, label?: string): Promise<T>
  /** Run git in `dir`; rejects on non-zero exit. */
  gitIn(dir: string, args: string[]): Promise<string>
  /** Stop the service, reap relay children, close servers and delete temps. */
  cleanup(): Promise<void>
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Poll `probe` (sync or async) until it yields a truthy value. */
export async function until<T>(
  probe: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  timeoutMs = 60_000,
  label = 'condition'
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value !== null && value !== undefined && value !== false) return value as T
    } catch (error) {
      lastError = error
    }
    await sleep(100)
  }
  const suffix = lastError instanceof Error ? ` (last error: ${lastError.message})` : ''
  throw new Error(`e2e: timed out after ${timeoutMs}ms waiting for ${label}${suffix}`)
}

async function gitRun(dir: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 32 * 1024 * 1024
    })
    return stdout
  } catch (error) {
    const failed = error as { stderr?: string; stdout?: string; message?: string }
    const detail = `${failed.stderr ?? ''}${failed.stdout ?? ''}${failed.message ?? ''}`.trim()
    throw new Error(`git ${args.join(' ')} failed in ${dir}: ${detail}`)
  }
}

export async function createE2eHarness(options: E2eHarnessOptions = {}): Promise<E2eHarness> {
  const temp = await createTempPaths({ prefix: 'yichuan-e2e-', workspaceRoot: options.workspaceRoot })
  const relayScriptPath = path.join(temp.paths.relayTemplateDir, 'relay', 'main.mjs')
  try {
    await fs.access(relayScriptPath)
  } catch {
    await temp.cleanup()
    throw new Error(`e2e harness: relay script not found at ${relayScriptPath}`)
  }

  const clock = createClock()
  const runner = createCommandRunner()
  const secretBackend = createFakeSecretBackend()
  const openExternal = createFakeOpener()
  const logger = createLogger({ file: temp.paths.logFile, clock })
  const configStore = createConfigStore(temp.paths, clock)
  const secretStore = createSecretStore({ paths: { dataDir: temp.paths.dataDir }, backend: secretBackend, clock })
  const yicKey = generateRelayKey()
  const pat = options.pat ?? 'test-pat'

  const fakeGraph = await createFakeGraphServer()
  let relayExecutor!: LocalRelayExecutor
  const fakeGithub = await createFakeGithubServer({
    dispatchWithoutRunDetails: options.dispatchWithoutRunDetails === true,
    onDispatch: (ctx) => {
      if (!ctx.manifestJson) {
        fakeGithub.state.dispatchErrors.push('dispatch without inputs.task')
        return
      }
      let manifest: unknown
      try {
        manifest = JSON.parse(ctx.manifestJson) as unknown
      } catch (error) {
        fakeGithub.state.dispatchErrors.push(`inputs.task is not JSON: ${String(error)}`)
        return
      }
      relayExecutor.dispatch(manifest, ctx.runId)
    }
  })
  relayExecutor = createLocalRelayExecutor({
    relayScriptPath,
    graphUrl: fakeGraph.url,
    yicKey,
    githubRunState: fakeGithub.state
  })

  // The pinned relay repo exists in the fake GitHub (no bare repo needed: the
  // dispatch hook runs the real relay locally), so run queries and dispatches
  // resolve instead of 404ing.
  const relayRepoResponse = await fetch(`${fakeGithub.url}/user/repos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'yichuan-relay', private: false, auto_init: true })
  })
  if (!relayRepoResponse.ok) {
    throw new Error(`e2e harness: cannot create the fake relay repo (HTTP ${relayRepoResponse.status})`)
  }

  // --- config (+ pre-seeded credentials) ---------------------------------
  const config: AppConfig = defaultConfig({ apiBase: fakeGithub.url })
  config.onedrive.graphBase = fakeGraph.url
  config.onedrive.account = { id: 'user1', displayName: 'Test User', email: 'tester@example.com' }
  config.onedrive.authorizedAt = clock.now()
  config.onedrive.scope = null
  const accountId = 'acc-test'
  config.github.accounts = [
    {
      id: accountId,
      label: 'tester',
      user: { login: 'tester', id: 1, name: 'Tester', avatarUrl: null },
      permissions: PERMISSION_ITEMS.map((item) => ({ item, covered: true, checkedAt: clock.now(), detail: null })),
      autoRefreshRepos: false,
      repoCache: null,
      relay: {
        branch: 'main',
        visibility: 'public',
        version: RELAY_VERSION,
        schema: MANIFEST_SCHEMA,
        deployedAt: clock.now(),
        deployedCommit: 'f'.repeat(40),
        lastSelfCheck: null
      },
      lastCheckedAt: clock.now()
    }
  ]
  config.github.activeAccountId = accountId
  if (options.appWorkspaceRoots !== undefined) {
    config.workspace = { roots: options.appWorkspaceRoots.map((root) => path.resolve(root)) }
  } else if (options.appWorkspaceRoot !== undefined) {
    config.workspace = { roots: [path.resolve(options.appWorkspaceRoot)] }
  }
  config.advanced = {
    ...config.advanced,
    pollIntervalMs: 200,
    runLookupGraceMs: 15_000,
    uploadVisibilityTimeoutMs: 5_000,
    httpPort: 0
  }
  await configStore.save(config)

  await secretStore.set(
    SECRET_KEYS.onedriveTokens,
    JSON.stringify({ accessToken: 'od-token', refreshToken: 'od-refresh', expiresAt: clock.now() + 3_600_000, scope: null })
  )
  await secretStore.set(SECRET_KEYS.relayKeyFor(accountId), yicKey)
  for (const item of PERMISSION_ITEMS) await secretStore.set(SECRET_KEYS.patFor(accountId, item), pat)

  // --- service ------------------------------------------------------------
  const service = await createYichuanService({
    paths: temp.paths,
    clock,
    logger,
    runner,
    secretBackend,
    openExternal,
    appVersion: APP_VERSION,
    ...(options.applyProxy ? { applyProxy: options.applyProxy } : {}),
    relayTemplateDir: temp.paths.relayTemplateDir
  })
  await service.init()

  // --- repo helpers -------------------------------------------------------
  const repoRoots: string[] = []
  let commitCounter = 0

  const gitIn = (dir: string, args: string[]): Promise<string> => gitRun(dir, args)
  const tmpGit = async (dir: string, args: string[]): Promise<string> => {
    const out = await gitRun(dir, args)
    return out.trim()
  }

  const makeCommit = async (repo: LocalRepo, message: string): Promise<string> => {
    commitCounter += 1
    const fileName = `commit-${commitCounter}.txt`
    await fs.writeFile(
      path.join(repo.dir, fileName),
      `${message}\nuuid=${Date.now()}-${commitCounter}\n`,
      'utf8'
    )
    await tmpGit(repo.dir, ['add', '-A'])
    await tmpGit(repo.dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', message])
    return tmpGit(repo.dir, ['rev-parse', 'HEAD'])
  }

  const makeLocalRepo = async (name: string): Promise<LocalRepo> => {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), `yichuan-repo-${name}-`))
    repoRoots.push(repoRoot)
    const bare = path.join(repoRoot, `${name}.git`)
    const dir = path.join(repoRoot, `${name}-work`)
    await fs.mkdir(dir, { recursive: true })
    await tmpGit(repoRoot, ['init', '-q', '--bare', '-b', 'main', bare])
    await tmpGit(dir, ['init', '-q', '-b', 'main'])
    await tmpGit(dir, ['config', 'user.name', 'Test'])
    await tmpGit(dir, ['config', 'user.email', 'test@example.com'])
    const url = canonicalGitUrl('tester', name)
    await tmpGit(dir, ['remote', 'add', 'origin', url])
    fakeGithub.addBareRepo('tester', name, bare, { private: false, defaultBranch: 'main' })
    // Every target repo the relay may touch is rewritten to its local bare repo.
    relayExecutor.addUrlRewrite(url, bare)
    const repo: LocalRepo = {
      name,
      dir,
      bare,
      url,
      owner: 'tester',
      repo: name,
      git: (args: string[]) => gitIn(dir, args)
    }
    // Startup content: one initial commit that is pushed to the bare repo.
    // (`origin` stays the canonical https URL — the app only reads it; the local
    // push goes straight to the bare path.)
    await makeCommit(repo, `initial commit for ${name}`)
    await tmpGit(dir, ['push', '-q', bare, 'main'])
    return repo
  }

  // --- helpers exposed to tests ------------------------------------------
  const seedPats = async (value: string = pat): Promise<void> => {
    for (const item of PERMISSION_ITEMS) await secretStore.set(SECRET_KEYS.patFor(accountId, item), value)
  }

  const waitForTask = async (taskId: string, timeoutMs = 90_000): Promise<TaskRecord> => {
    return until<TaskRecord>(
      async () => {
        const task = await service.getTask(taskId)
        if (task && TERMINAL_TASK_STATES.has(task.state)) return task
        return null
      },
      timeoutMs,
      `task ${taskId} terminal state`
    )
  }

  const waitFor = <T>(
    probe: () => T | null | undefined | false | Promise<T | null | undefined | false>,
    timeoutMs = 60_000,
    label = 'condition'
  ): Promise<T> => until<T>(probe, timeoutMs, label)

  const cleanup = async (): Promise<void> => {
    try {
      await relayExecutor.waitForIdle(60_000)
    } catch {
      // ignore: cleanup must not mask the test failure
    }
    try {
      await service.dispose()
    } catch {
      // ignore
    }
    await fakeGithub.close().catch(() => undefined)
    await fakeGraph.close().catch(() => undefined)
    for (const repoRoot of repoRoots) {
      await fs.rm(repoRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined)
    }
    await temp.cleanup()
  }

  return {
    paths: temp.paths,
    root: temp.root,
    clock,
    logger,
    runner,
    secretBackend,
    openExternal,
    configStore,
    secretStore,
    fakeGithub,
    fakeGraph,
    relayExecutor,
    yicKey,
    service,
    makeLocalRepo,
    makeCommit,
    seedPats,
    waitForTask,
    waitFor,
    gitIn,
    cleanup
  }
}

/** Read `refs/heads/<branch>` from a bare repository. */
export async function bareRef(barePath: string, ref = 'refs/heads/main'): Promise<string | null> {
  try {
    const output = await gitRun(barePath, ['rev-parse', '--verify', `${ref}^{commit}`])
    return output.trim()
  } catch {
    return null
  }
}

/** Resolve the tree hash + file map of a bare repo ref (for snapshot asserts). */
export async function bareTreeFiles(barePath: string, ref: string): Promise<Map<string, string>> {
  const listing = await gitRun(barePath, ['ls-tree', '-r', '--name-only', ref])
  const files = new Map<string, string>()
  for (const name of listing.split(/\r?\n/)) {
    const trimmed = name.trim()
    if (trimmed.length === 0) continue
    const content = await gitRun(barePath, ['show', `${ref}:${trimmed}`])
    files.set(trimmed, content)
  }
  return files
}
