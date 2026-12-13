/**
 * Task engine, driven end-to-end over fakes:
 *  - push D55 precheck: already-equal / diverged / incremental-ahead,
 *  - P3 run matching when `workflow_dispatch` returns no run id,
 *  - D60 failure inference through a failed run,
 *  - doctor success → self-check sink + config.relay.lastSelfCheck.
 *
 * Only temp dirs, fake GitHub/Graph/secret adapters and a fake GitPort are
 * used; no network, no real credentials.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  ArchiveTool,
  CommandRunner,
  GitPort,
  GithubApi,
  GraphClient,
  ObjectIndex,
  PatManager,
  SecretStore,
  TaskStore
} from '../ports'
import type {
  GithubUser,
  ObjectRecord,
  PermissionItem,
  PermissionReport,
  ServiceEvent,
  SelfCheckResult,
  TaskRecord,
  WorkflowRun
} from '../types'
import { defaultConfig } from '../config/defaults'
import { RELAY_REPO_NAME } from '../relaydeploy/deployer'
import type { AppConfig } from '../types'
import { createClock } from '../util/clock'
import { createPaths } from '../util/paths'
import { createCommandRunner } from '../util/exec'
import { createArchiveTool } from '../util/archive'
import { generateRelayKey } from '../crypto/seal'
import { createObjectIndex } from '../objects/store'
import { createTaskStore } from '../tasks/store'
import { openAppDatabase } from '../db/database'
import { createTaskEngine } from '../tasks/engine'
import type { EngineClients, TaskEngineDeps } from '../tasks/types'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface FakeGitState {
  head: string
  known: Set<string>
  ancestry: Array<[string, string]>
  counts: Record<string, number>
  bundleRanges: string[]
  pushDelayMs: number
  activePushes: number
  maxActivePushes: number
  pushStartOrder: string[]
}

interface FakeGithubState {
  remoteRefs: Record<string, string | null>
  dispatchResult: { runId: number | null; runUrl: string | null; raw: unknown }
  runs: WorkflowRun[]
  workflowRuns: Map<number, WorkflowRun>
  dispatchCalls: number
  uploads: Array<{ path: string; src: string }>
  deletes: string[]
  moveRemoteOnDispatch: boolean
  /** Throw this many run-query failures before answering. */
  runQueryFailures: number
}

interface Harness {
  dir: string
  paths: ReturnType<typeof createPaths>
  clock: ReturnType<typeof createClock>
  config: AppConfig
  index: ObjectIndex
  taskStore: TaskStore
  object: ObjectRecord
  events: ServiceEvent[]
  selfChecks: SelfCheckResult[]
  gh: FakeGithubState
  gitState: FakeGitState
  graphState: { stats: Map<string, { name: string; size: number }>; autoOutSource: string | null }
  engine: ReturnType<typeof createTaskEngine>
  dispose: () => Promise<void>
}

const HEAD = 'h1'.padEnd(40, '0')
const BASE = 'b0'.padEnd(40, '0')
const REMOTE_ONLY = 'r0'.padEnd(40, '0')

function makeRun(id: number, conclusion: WorkflowRun['conclusion'], at: number, status: WorkflowRun['status'] = 'completed'): WorkflowRun {
  return {
    id,
    status,
    conclusion,
    htmlUrl: `https://github.com/me/relay/actions/runs/${id}`,
    createdAt: at,
    updatedAt: at,
    runStartedAt: at,
    event: 'workflow_dispatch',
    name: 'yic',
    displayTitle: null
  }
}

function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const child = base[key]
      if (child && typeof child === 'object' && !Array.isArray(child)) {
        deepMerge(child as Record<string, unknown>, value as Record<string, unknown>)
      } else {
        base[key] = value
      }
    } else {
      base[key] = value
    }
  }
  return base
}

async function createHarness(): Promise<Harness> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-engine-'))
  const paths = createPaths({ dataDir: dir })
  const clock = createClock()
  const config = defaultConfig()
  config.advanced.pollIntervalMs = 50
  config.advanced.uploadVisibilityTimeoutMs = 500
  config.advanced.runLookupGraceMs = 1000


  const repoPath = path.join(dir, 'work', 'proj')
  await fs.mkdir(repoPath, { recursive: true })

  const events: ServiceEvent[] = []
  const selfChecks: SelfCheckResult[] = []

  const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    recent: () => [],
    file: path.join(paths.logDir, 'app.jsonl')
  }

  const runner: CommandRunner = createCommandRunner()
  const archive: ArchiveTool = createArchiveTool(runner)

  const gitState: FakeGitState = {
    head: HEAD,
    known: new Set<string>([HEAD]),
    ancestry: [],
    counts: {},
    bundleRanges: [],
    pushDelayMs: 0,
    activePushes: 0,
    maxActivePushes: 0,
    pushStartOrder: []
  }

  const git: GitPort = {
    isRepo: async () => true,
    currentBranch: async () => 'main',
    headSha: async () => gitState.head,
    branches: async () => [{ name: 'main', sha: gitState.head, current: true }],
    upstreams: async () => [],
    pushRemote: async (repoPath: string) => {
      gitState.activePushes += 1
      gitState.maxActivePushes = Math.max(gitState.maxActivePushes, gitState.activePushes)
      gitState.pushStartOrder.push(repoPath)
      try {
        if (gitState.pushDelayMs > 0) await sleep(gitState.pushDelayMs)
        return { code: 0, stdout: '', stderr: '' }
      } finally {
        gitState.activePushes -= 1
      }
    },
    pullRemote: async () => ({ code: 0, stdout: '', stderr: '' }),
    setUpstream: async () => undefined,
    remotes: async () => [{ name: 'origin', url: 'https://github.com/me/proj.git' }],
    revListCount: async (_p: string, range: string) => gitState.counts[range] ?? 1,
    mergeBase: async () => null,
    isAncestor: async (_p: string, ancestor: string, descendant: string) =>
      gitState.ancestry.some(([a, d]) => a === ancestor && d === descendant),
    catFileExists: async (_p: string, rev: string) => gitState.known.has(rev),
    bundleCreate: async (_p: string, outFile: string, range: string) => {
      gitState.bundleRanges.push(range)
      await fs.writeFile(outFile, 'fake-bundle')
    },
    fetchBundle: async () => undefined,
    remoteUrl: async () => 'https://github.com/me/proj.git',
    lsRemote: async () => null,
    init: async () => undefined,
    addRemote: async () => undefined,
    fetchBundleIntoNewRepo: async () => undefined,
    merge: async () => ({ code: 0, stdout: '', stderr: '' }),
    checkout: async () => undefined,
    revParse: async (_p: string, rev: string) =>
      rev === 'HEAD' || rev === 'refs/heads/main' ? gitState.head : null
  }

  const gh: FakeGithubState = {
    remoteRefs: {},
    dispatchResult: { runId: 123, runUrl: 'https://github.com/me/relay/actions/runs/123', raw: null },
    runs: [],
    workflowRuns: new Map(),
    dispatchCalls: 0,
    uploads: [],
    deletes: [],
    moveRemoteOnDispatch: true,
    runQueryFailures: 0
  }

  const githubApi = {
    token: '',
    getAuthenticatedUser: async () => ({ login: 'me' }) as GithubUser,
    getTokenScopes: async () => ({ scopes: null, acceptedScopes: null, authenticated: true }),
    listOwnerRepos: async () => [],
    getRepo: async () => ({
      owner: 'me',
      name: 'proj',
      fullName: 'me/proj',
      private: false,
      defaultBranch: 'main',
      htmlUrl: 'https://github.com/me/proj',
      cloneUrl: 'https://github.com/me/proj.git',
      permissions: null
    }),
    createRepo: async () => {
      throw new Error('not used')
    },
    deleteRepo: async () => undefined,
    listRefs: async () => [],
    getRef: async (_owner: string, _repo: string, ref: string) => gh.remoteRefs[ref] ?? null,
    deleteRef: async () => undefined,
    dispatchWorkflow: async (_owner: string, _repo: string, input: { inputs: Record<string, string> }) => {
      gh.dispatchCalls += 1
      const manifest = JSON.parse(input.inputs.task ?? '{}') as { txn?: string; kind?: string }
      assert.ok(manifest.txn, 'dispatch manifest must carry a txn')
      const targetRef = Object.keys(gh.remoteRefs)[0] ?? 'refs/heads/main'
      if (gh.dispatchResult.runId !== null && !gh.workflowRuns.has(gh.dispatchResult.runId)) {
        gh.workflowRuns.set(gh.dispatchResult.runId, makeRun(gh.dispatchResult.runId, 'success', clock.now()))
      }
      if (gh.moveRemoteOnDispatch) gh.remoteRefs[targetRef] = gitState.head
      return gh.dispatchResult
    },
    listWorkflowRuns: async () => gh.runs,
    getWorkflowRun: async (_owner: string, _repo: string, runId: number) => {
      if (gh.runQueryFailures > 0) {
        gh.runQueryFailures -= 1
        throw new Error('transient GitHub run query failure')
      }
      const run = gh.workflowRuns.get(runId)
      if (!run) throw new Error(`unknown run ${runId}`)
      return run
    },
    getWorkflowRunJobs: async () => [],
    downloadWorkflowRunLogs: async () => Buffer.alloc(0),
    getRepoSecretPublicKey: async () => ({ keyId: 'k', key: 'pk' }),
    putRepoSecret: async () => undefined,
    upsertFiles: async () => ({ commitSha: 'c' }),
    getFile: async () => null
  } as unknown as GithubApi

  const graphState: Harness['graphState'] = { stats: new Map(), autoOutSource: null }

  const graph = {
    getAccount: async () => ({ id: 'acc', displayName: 'Me', email: 'me@example.com' }),
    getQuota: async () => ({ used: 1, total: 100, remaining: 99 }),
    ensureAppFolder: async () => ({ driveId: 'd', folderId: 'f', name: 'Yichuan', webUrl: null }),
    ensureFolder: async () => undefined,
    list: async () => [],
    stat: async (odPath: string) => {
      const known = graphState.stats.get(odPath)
      if (known) {
        return { name: path.basename(odPath), path: odPath, size: known.size, lastModifiedAt: clock.now(), isFolder: false, id: odPath }
      }
      if (graphState.autoOutSource && odPath.startsWith('out/')) {
        return { name: path.basename(odPath), path: odPath, size: 1, lastModifiedAt: clock.now(), isFolder: false, id: odPath }
      }
      return null
    },
    uploadFile: async (odPath: string, sourcePath: string, onProgress?: (p: { transferred: number; total: number }) => void) => {
      const stat = await fs.stat(sourcePath)
      gh.uploads.push({ path: odPath, src: sourcePath })
      onProgress?.({ transferred: stat.size, total: stat.size })
      graphState.stats.set(odPath, { name: path.basename(odPath), size: stat.size })
      return { size: stat.size, sha256: 'sha' }
    },
    downloadToFile: async (_odPath: string, destPath: string) => {
      if (!graphState.autoOutSource) throw new Error('no result package configured')
      await fs.copyFile(graphState.autoOutSource, destPath)
      const stat = await fs.stat(destPath)
      return { size: stat.size, sha256: 'sha' }
    },
    delete: async (odPath: string) => {
      gh.deletes.push(odPath)
      graphState.stats.delete(odPath)
      return true
    },
    deleteAll: async () => 0
  } as unknown as GraphClient

  const secrets = new Map<string, string>()
  const secretStore: SecretStore = {
    get: async (key: string) => secrets.get(key) ?? null,
    set: async (key: string, value: string) => {
      secrets.set(key, value)
    },
    remove: async (key: string) => {
      secrets.delete(key)
    },
    keys: async () => [...secrets.keys()]
  }
  secrets.set('relay.yicKey', generateRelayKey())

  const patManager: PatManager = {
    submit: async () => ({ checkedAt: clock.now(), states: [], user: null }),
    resolve: async (item: PermissionItem) =>
      item === 'repo.push' || item === 'repo.dispatch' || item === 'github.read' ? `${item}-pat` : null,
    report: async () => ({ checkedAt: clock.now(), states: [], user: null }),
    statuses: async () => [],
    removeAll: async () => undefined,
    invalidate: async () => undefined
  }

  const configStore = {
    get: () => config,
    save: async () => undefined,
    update: async (patch: Record<string, unknown>) => {
      Object.assign(config, deepMerge(config as unknown as Record<string, unknown>, patch))
      return config
    }
  }

  const database = openAppDatabase(paths.databaseFile)
  const index = createObjectIndex(paths, clock, { database })
  await index.load()
  const object: ObjectRecord = {
    id: 'obj_test',
    kind: 'repo',
    name: 'proj',
    path: repoPath,
    remote: { owner: 'me', repo: 'proj', url: 'https://github.com/me/proj.git' },
    target: null,
    bases: {},
    currentBranch: 'main',
    addedAt: clock.now(),
    lastActivityAt: clock.now(),
    lastProbe: null,
    credentialMode: 'account',
    remoteKey: 'me/proj'
  }
  await index.add(object)

  const taskStore = createTaskStore(paths, clock, { database })
  await taskStore.load()

  const clients: EngineClients = {
    github: () => githubApi,
    graph: async () => graph,
    odAccessToken: async () => 'od-access-token',
    relayPin: () => ({ owner: 'me', repo: RELAY_REPO_NAME, branch: 'main', version: 3, configured: true }),
    yicKey: async () => secrets.get('relay.yicKey') as string
  }

  const deps: TaskEngineDeps = {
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
    emit: (event) => events.push(event),
    clients,
    probes: {
      probe: async () => ({ at: clock.now(), ok: true, error: null, branches: [] })
    },
    selfcheckSink: (result) => {
      selfChecks.push(result)
    },
    appVersion: '0.0.0-test'
  }

  const engine = createTaskEngine(deps)

  return {
    dir,
    paths,
    clock,
    config,
    index,
    taskStore,
    object,
    events,
    selfChecks,
    gh,
    gitState,
    graphState,
    engine,
    dispose: async () => {
      await engine.dispose()
      database.close()
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
}

async function waitForTerminal(harness: Harness, id: string, timeoutMs = 8000): Promise<TaskRecord> {
  return harness.engine.waitFor(id, timeoutMs)
}

// ---------------------------------------------------------------------------
// push (D55)
// ---------------------------------------------------------------------------

test('push precheck: remote already at HEAD → done without upload or dispatch', async () => {
  const harness = await createHarness()
  try {
    harness.gh.remoteRefs['refs/heads/main'] = HEAD
    const task = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id })
    const settled = await waitForTerminal(harness, task.id)
    assert.equal(settled.state, 'done')
    assert.match(settled.progress.note ?? '', /远端已是最新/)
    assert.equal(harness.gh.dispatchCalls, 0)
    assert.equal(harness.gh.uploads.length, 0)
    assert.equal(settled.package, null)
  } finally {
    await harness.dispose()
  }
})

test('push precheck: remote has commits that are not local → failed diverged (pull_first), no dispatch', async () => {
  const harness = await createHarness()
  try {
    harness.gh.remoteRefs['refs/heads/main'] = REMOTE_ONLY
    const task = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id })
    const settled = await waitForTerminal(harness, task.id)
    assert.equal(settled.state, 'failed')
    assert.equal(settled.error?.class, 'diverged')
    assert.equal(settled.error?.action, 'pull_first')
    assert.equal(harness.gh.dispatchCalls, 0)
  } finally {
    await harness.dispose()
  }
})

test('push: incremental bundle → upload → dispatch → run success → remote reached → done', async () => {
  const harness = await createHarness()
  try {
    harness.gitState.known.add(BASE)
    harness.gitState.ancestry.push([BASE, HEAD])
    harness.gitState.counts[`${BASE}..${HEAD}`] = 2
    harness.object.bases['refs/heads/main'] = BASE
    harness.gh.remoteRefs['refs/heads/main'] = BASE

    const task = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id })
    const settled = await waitForTerminal(harness, task.id)

    assert.equal(settled.state, 'done')
    assert.equal(settled.runId, 123)
    assert.equal(harness.gh.dispatchCalls, 1)
    assert.equal(harness.gh.uploads.length, 1)
    assert.match(harness.gh.uploads[0]?.path ?? '', /^in\/.+\.tar$/u)
    assert.equal(harness.gitState.bundleRanges[0], `${BASE}..refs/heads/main`)
    assert.equal(harness.gh.uploads[0]?.path, settled.od.in)
    assert.equal(harness.index.get(harness.object.id)?.bases['refs/heads/main'], HEAD)
    // Own OD package was cleaned up after the task settled (D50).
    assert.ok(harness.gh.deletes.includes(settled.od.in as string))
  } finally {
    await harness.dispose()
  }
})

test('push: run failure with unchanged remote is inferred as auth (D60)', async () => {
  const harness = await createHarness()
  try {
    harness.gitState.known.add(BASE)
    harness.gitState.ancestry.push([BASE, HEAD])
    harness.object.bases['refs/heads/main'] = BASE
    harness.gh.remoteRefs['refs/heads/main'] = BASE
    harness.gh.moveRemoteOnDispatch = false
    harness.gh.dispatchResult = { runId: 9, runUrl: 'https://github.com/me/relay/actions/runs/9', raw: null }
    harness.gh.workflowRuns.set(9, makeRun(9, 'failure', harness.clock.now()))

    const task = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id })
    const settled = await waitForTerminal(harness, task.id)
    assert.equal(settled.state, 'failed', JSON.stringify({ settled, events: harness.events.slice(-6) }))
    assert.equal(settled.error?.class, 'auth')
    assert.equal(settled.runId, 9)
    assert.doesNotMatch(
      settled.progress.note ?? '',
      /等待/u,
      'a terminal failure keeps no "waiting for the result package" note'
    )
  } finally {
    await harness.dispose()
  }
})

test('run matching fallback: dispatch returns no run id, the window match binds a run', async () => {
  const harness = await createHarness()
  try {
    harness.gh.dispatchResult = { runId: null, runUrl: null, raw: null }
    harness.gh.runs = [makeRun(77, 'success', harness.clock.now())]
    harness.gh.workflowRuns.set(77, makeRun(77, 'success', harness.clock.now()))

    const task = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id })
    const settled = await waitForTerminal(harness, task.id)
    assert.equal(settled.state, 'done')
    assert.equal(settled.runId, 77)
    assert.equal(harness.gh.dispatchCalls, 1)
    void sleep
    void os
    void path
  } finally {
    await harness.dispose()
  }
})

// ---------------------------------------------------------------------------
// doctor (F29)
// ---------------------------------------------------------------------------

test('doctor: success writes selfcheck sink and config.relay.lastSelfCheck', async () => {
  const harness = await createHarness()
  try {
    // Build a realistic result package: status.json + payload/doctor.json.
    const stage = path.join(harness.dir, 'result-build')
    await fs.mkdir(path.join(stage, 'payload'), { recursive: true })
    const nowIso = new Date(harness.clock.now()).toISOString()
    await fs.writeFile(
      path.join(stage, 'status.json'),
      JSON.stringify({
        txn: 'doctor-txn',
        ok: true,
        phase: 'done',
        error_class: null,
        message: null,
        sha: null,
        bytes: 3,
        started_at: nowIso,
        finished_at: nowIso
      }),
      'utf8'
    )
    await fs.writeFile(
      path.join(stage, 'payload', 'doctor.json'),
      JSON.stringify({ ok: true, relay_version: 3, manifest_schema: 1, message: 'all good' }),
      'utf8'
    )
    const resultTar = path.join(harness.dir, 'doctor-result.tar')
    await createArchiveTool(createCommandRunner()).pack(stage, resultTar)
    harness.graphState.autoOutSource = resultTar

    const task = await harness.engine.enqueue({ kind: 'doctor', label: '自检' })
    const settled = await waitForTerminal(harness, task.id, 10_000)
    assert.equal(settled.state, 'done', JSON.stringify(settled.error))
    assert.equal(harness.selfChecks.length, 1)
    assert.equal(harness.selfChecks[0]?.ok, true)
    assert.equal(harness.selfChecks[0]?.version, '3')
    assert.equal(harness.selfChecks[0]?.schema, 1)
  } finally {
    await harness.dispose()
  }
})

// ---------------------------------------------------------------------------
// D83: task concurrency (conditional FIFO by object)
// ---------------------------------------------------------------------------

async function addFakeObject(harness: Harness, id: string): Promise<ObjectRecord> {
  const object: ObjectRecord = {
    ...harness.object,
    id,
    name: id,
    path: path.join(harness.dir, 'work', id),
    remote: null,
    remoteCount: 0,
    remotes: [],
    remoteKey: null
  }
  await harness.index.add(object)
  return object
}

test('engine D83: different objects run concurrently up to the configured limit; same object stays serial', { timeout: 20_000 }, async () => {
  const harness = await createHarness()
  try {
    harness.config.advanced.maxConcurrentTasks = 2
    harness.gitState.pushDelayMs = 300
    const second = await addFakeObject(harness, 'obj_second')
    const third = await addFakeObject(harness, 'obj_third')

    const tasks = await Promise.all([
      harness.engine.enqueue({ kind: 'push', objectId: harness.object.id, transport: 'git' }),
      harness.engine.enqueue({ kind: 'push', objectId: second.id, transport: 'git' }),
      harness.engine.enqueue({ kind: 'push', objectId: third.id, transport: 'git' })
    ])
    await Promise.all(tasks.map((task) => waitForTerminal(harness, task.id, 10_000)))
    assert.equal(harness.gitState.maxActivePushes, 2, 'the configured cap of 2 must be reached but not exceeded')

    harness.gitState.maxActivePushes = 0
    harness.gitState.activePushes = 0
    harness.gitState.pushStartOrder.length = 0
    const sameObjectTasks = await Promise.all([
      harness.engine.enqueue({ kind: 'push', objectId: harness.object.id, transport: 'git' }),
      harness.engine.enqueue({ kind: 'push', objectId: harness.object.id, transport: 'git' }),
      harness.engine.enqueue({ kind: 'push', objectId: harness.object.id, transport: 'git' })
    ])
    await Promise.all(sameObjectTasks.map((task) => waitForTerminal(harness, task.id, 10_000)))
    assert.equal(harness.gitState.maxActivePushes, 1, 'one object must never run two tasks at once')
    assert.deepEqual(harness.gitState.pushStartOrder, [
      harness.object.path,
      harness.object.path,
      harness.object.path
    ])
  } finally {
    await harness.dispose()
  }
})

test('engine D83: a blocked object does not block unrelated objects (conditional FIFO)', { timeout: 20_000 }, async () => {
  const harness = await createHarness()
  try {
    harness.config.advanced.maxConcurrentTasks = 10
    harness.gitState.pushDelayMs = 400
    const other = await addFakeObject(harness, 'obj_other')

    const first = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id, transport: 'git' })
    for (let i = 0; i < 50 && harness.gitState.pushStartOrder.length === 0; i += 1) await sleep(20)

    const second = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id, transport: 'git' })
    const unrelated = await harness.engine.enqueue({ kind: 'push', objectId: other.id, transport: 'git' })
    await Promise.all([
      waitForTerminal(harness, first.id, 10_000),
      waitForTerminal(harness, second.id, 10_000),
      waitForTerminal(harness, unrelated.id, 10_000)
    ])

    const order = harness.gitState.pushStartOrder
    const firstAt = order.indexOf(harness.object.path)
    const unrelatedAt = order.indexOf(other.path)
    const secondAt = order.indexOf(harness.object.path, firstAt + 1)
    assert.ok(firstAt >= 0)
    assert.ok(unrelatedAt > firstAt, `unrelated object should start while the first object is busy: ${JSON.stringify(order)}`)
    assert.ok(secondAt > unrelatedAt, `second task for the blocked object must wait: ${JSON.stringify(order)}`)
  } finally {
    await harness.dispose()
  }
})

test('engine D89: only queued drafts can be cancelled; started tasks stay non-cancellable', { timeout: 20_000 }, async () => {
  const harness = await createHarness()
  try {
    harness.config.advanced.maxConcurrentTasks = 1
    harness.gitState.pushDelayMs = 400

    const first = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id, transport: 'git' })
    for (let i = 0; i < 50 && harness.gitState.pushStartOrder.length === 0; i += 1) await sleep(20)
    const second = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id, transport: 'git' })
    const third = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id, transport: 'git' })

    const cancelled = await harness.engine.cancel(second.id)
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(harness.taskStore.get(second.id)?.state, 'cancelled')
    assert.equal(harness.taskStore.get(second.id)?.dispatchedAt, null)
    await assert.rejects(() => harness.engine.cancel(first.id), /已经开始执行/u)

    const all = await harness.engine.cancelDrafts()
    assert.deepEqual(all.map((task) => task.id), [third.id])
    await waitForTerminal(harness, first.id, 10_000)
    assert.equal(harness.taskStore.get(first.id)?.state, 'done')
  } finally {
    await harness.dispose()
  }
})

test('poll: a transient run-query failure does not fail a healthy task', async () => {
  const harness = await createHarness()
  try {
    harness.gitState.known.add(BASE)
    harness.gitState.ancestry.push([BASE, HEAD])
    harness.gitState.counts[`${BASE}..${HEAD}`] = 2
    harness.object.bases['refs/heads/main'] = BASE
    harness.gh.remoteRefs['refs/heads/main'] = BASE
    harness.gh.runQueryFailures = 3

    const task = await harness.engine.enqueue({ kind: 'push', objectId: harness.object.id })
    const settled = await waitForTerminal(harness, task.id)
    assert.equal(settled.state, 'done', JSON.stringify(settled.error))
    assert.equal(settled.error, null)
  } finally {
    await harness.dispose()
  }
})
