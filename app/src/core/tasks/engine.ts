/**
 * Task engine (DESIGN.md §5, IMPLEMENTATION.md §3).
 *
 * One serial queue (D19) drives tasks through:
 *
 *   draft → packing → uploading → uploaded → dispatching → dispatched
 *         → in_flight → finished → (applying →) done | failed | invalid
 *
 * The state machine is *derived*: `tasks.json` stores the task and its inputs;
 * every transition re-derives the world from three sources — the OD files, the
 * remote ref and the workflow run (DECISIONS §4). Reconciliation (`tick`) is
 * therefore the same code that a normal happy path runs, so a crash at any
 * point is repaired by simply re-driving the task (D33/D44).
 *
 * Kinds live in `tasks/kinds/*`; this file owns transport, dispatch, polling,
 * settlement and cleanup.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { TaskEngine } from '../ports'
import type { GithubApi, GraphClient } from '../ports'
import type {
  AppConfig,
  CreateTaskRequest,
  ObjectRecord,
  RelayKind,
  ServiceEvent,
  TaskRecord,
  TaskState,
  TaskTarget,
  WorkflowRun
} from '../types'
import { APP_VERSION } from '../types'
import {
  PKG_STATUS,
  isRelayKind,
  isUplink,
  validateRelayStatus
} from '../protocol'
import type { RelayStatus } from '../protocol'
import { YichuanError, describeErrorForLog } from '../errors'
import { newTxnId } from '../util/ids'
import { ensureDir, readJsonStrict } from '../util/json'
import { parseGithubRemote } from '../github/url'
import type {
  ApplyOutcome,
  EngineTaskOptions,
  KindContext,
  ResultPackage,
  TaskEngineDeps,
  TaskPlan
} from './types'
import { packageDirOf, packageFileOf } from './types'
import { TASK_HISTORY_LIMIT } from './store'
import {
  ensureYichuanError,
  errorFromRelayStatus,
  fullRef,
  optionsOf,
  pathExists,
  readRemoteSha,
  resolvePat,
  shortRef,
  sleep
} from './kinds/common'
import { preparePush } from './kinds/push'
import { prepareSnapshot } from './kinds/snapshot'
import { applyFetch, prepareFetch, removeClonePlaceholder } from './kinds/fetch'
import { prepareExport, applyExport } from './kinds/export'
import { applyDoctor, prepareDoctor } from './kinds/doctor'
import { applyDownload, prepareDownload } from './kinds/download'
import {
  errorForRunConclusion,
  inferUplinkFailure,
  isTerminalState,
  noteForRunStatus,
  RUN_MATCH_WINDOW_MS,
  selectRunForTask,
  uplinkReachedTarget
} from './reconcile'

/** How long we wait for a downlink result package after the run finished. */
export const RESULT_DOWNLOAD_TIMEOUT_MS = 10 * 60_000
/** Short grace for a failure package (OPERATIONS.md §6 writes a small failure package). */
export const FAILURE_RESULT_WAIT_MS = 2 * 60_000
/** Absolute upper bound for one task's life inside the engine (job limit + slack). */
export const MAX_TASK_DURATION_MS = 7 * 60 * 60_000

const UPLINK_STATES_BEFORE_DISPATCH: ReadonlySet<TaskState> = new Set<TaskState>([
  'draft',
  'packing',
  'uploading',
  'uploaded',
  'dispatching'
])

function isPreDispatch(state: TaskState): boolean {
  return UPLINK_STATES_BEFORE_DISPATCH.has(state)
}

async function mapLimit<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0
  const runners = new Array(Math.min(Math.max(1, limit), Math.max(1, items.length))).fill(null).map(async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      await worker(items[index] as T)
    }
  })
  await Promise.all(runners)
}

/** Create the engine. The service loads the stores before calling `refreshAll()`. */
export function createTaskEngine(deps: TaskEngineDeps): TaskEngine {
  const { clock, logger, taskStore: store, configStore, index } = deps
  const appVersion = deps.appVersion ?? APP_VERSION

  const queue: string[] = []
  const queued = new Set<string>()
  const busy = new Set<string>()
  /** D83: objectId → running taskId; the same object never runs two tasks at once. */
  const runningObjects = new Map<string, string>()
  const remoteRecheck = new Map<string, number>()
  const remoteReadRetries = new Map<string, number>()
  const runQueryFailures = new Map<string, number>()
  let disposed = false
  let timer: NodeJS.Timeout | null = null
  let activeTasks = 0
  let pumping = false
  let ticking = false

  function config(): AppConfig {
    return configStore.get()
  }

  function pollIntervalMs(): number {
    const value = config().advanced.pollIntervalMs
    return Number.isFinite(value) && value >= 50 ? value : 5000
  }

  function kindContext(accountId?: string): KindContext {
    const clients = deps.clientsFor?.(accountId) ?? deps.clients
    const patManager = deps.patManagerForAccount?.(accountId) ?? deps.patManager
    return { deps, clock, logger, appVersion, clients, patManager, accountId }
  }

  function emit(event: ServiceEvent): void {
    try {
      deps.emit(event)
    } catch (error) {
      logger.warn('engine', '事件投递失败', { error: describeErrorForLog(error) })
    }
  }

  async function patch(taskId: string, changes: Partial<TaskRecord>): Promise<TaskRecord> {
    const updated = await store.update(taskId, changes)
    emit({ type: 'task-updated', task: updated })
    return updated
  }

  async function emitObject(object: ObjectRecord): Promise<void> {
    emit({ type: 'object-updated', object })
  }

  async function updateObject(task: TaskRecord, bases: Record<string, string>, extra?: Partial<ObjectRecord>): Promise<void> {
    if (!task.objectId) return
    const object = index.get(task.objectId)
    if (!object) return
    try {
      const updated = await index.update(object.id, {
        bases: { ...object.bases, ...bases },
        lastActivityAt: clock.now(),
        ...(extra ?? {})
      })
      await emitObject(updated)
    } catch (error) {
      logger.warn('engine', '更新对象基点失败', { objectId: task.objectId, error: describeErrorForLog(error) })
    }
  }

  // -------------------------------------------------------------------------
  // Queue: bounded concurrency, conditional FIFO per object (D83)
  // -------------------------------------------------------------------------

  function concurrencyLimit(): number {
    const configured = config().advanced.maxConcurrentTasks
    return Number.isFinite(configured) ? Math.max(1, Math.min(100, Math.floor(configured))) : 10
  }

  function objectKey(task: TaskRecord): string {
    return task.objectId ? `object:${task.objectId}` : `task:${task.id}`
  }

  function enqueueInternal(taskId: string): void {
    if (queued.has(taskId) || busy.has(taskId) || disposed) return
    const task = store.get(taskId)
    if (!task || isTerminalState(task.state)) return
    queued.add(taskId)
    queue.push(taskId)
    pump()
  }

  /**
   * Conditional FIFO: pick the first queued task whose object is not already
   * running, so a blocked object never blocks unrelated libraries. Tasks for
   * the same object keep their relative queue order.
   */
  function takeRunnableTask(): { id: string; key: string } | null {
    for (let index = 0; index < queue.length; ) {
      const id = queue[index] as string
      const task = store.get(id)
      if (!task || isTerminalState(task.state)) {
        queue.splice(index, 1)
        queued.delete(id)
        continue
      }
      const key = objectKey(task)
      if (runningObjects.has(key)) {
        index += 1
        continue
      }
      queue.splice(index, 1)
      queued.delete(id)
      return { id, key }
    }
    return null
  }

  /**
   * D89: only a task still in the queue as `draft` can be cancelled. Once the
   * engine has picked it up (`busy`) or it has been dispatched, cancellation is
   * rejected — the existing "no undo after dispatch" rule is unchanged.
   */
  async function cancelDraft(id: string): Promise<TaskRecord> {
    const task = store.get(id)
    if (!task) {
      throw new YichuanError('invalid_request', '任务不存在或已被清理。', { action: 'none' })
    }
    if (task.state !== 'draft' || task.dispatchedAt !== null) {
      throw new YichuanError('invalid_request', '任务已经开始执行，不能取消。', { action: 'none' })
    }
    if (busy.has(id)) {
      throw new YichuanError('invalid_request', '任务已经开始执行，不能取消。', { action: 'none' })
    }
    const queuedAt = queue.indexOf(id)
    if (queuedAt >= 0) {
      queue.splice(queuedAt, 1)
      queued.delete(id)
    }
    const now = clock.now()
    const updated = await store.update(id, {
      state: 'cancelled',
      finishedAt: now,
      progress: { ...task.progress, note: '已取消（尚未派发）' }
    })
    emit({ type: 'task-updated', task: updated })
    return updated
  }

  async function cancelDrafts(): Promise<TaskRecord[]> {
    const drafts = store
      .list()
      .filter((task) => task.state === 'draft' && task.dispatchedAt === null)
    const cancelled: TaskRecord[] = []
    for (const task of drafts) {
      try {
        cancelled.push(await cancelDraft(task.id))
      } catch (error) {
        logger.warn('engine', '取消草稿任务失败', {
          taskId: task.id,
          error: describeErrorForLog(error)
        })
      }
    }
    return cancelled
  }

  async function runTask(id: string, key: string): Promise<void> {    busy.add(id)
    try {
      await drive(id)
    } catch (error) {
      logger.error('engine', '任务推进异常', { taskId: id, error: describeErrorForLog(error) })
      try {
        await settleFailure(id, error)
      } catch (settleError) {
        logger.error('engine', '任务失败结算异常', { taskId: id, error: describeErrorForLog(settleError) })
      }
    } finally {
      busy.delete(id)
      runningObjects.delete(key)
      activeTasks -= 1
      pump()
    }
  }

  function pump(): void {
    if (pumping || disposed) return
    pumping = true
    try {
      while (!disposed && activeTasks < concurrencyLimit()) {
        const picked = takeRunnableTask()
        if (!picked) break
        activeTasks += 1
        runningObjects.set(picked.key, picked.id)
        void runTask(picked.id, picked.key).catch((error) => {
          logger.error('engine', '任务 worker 异常退出', {
            taskId: picked.id,
            error: describeErrorForLog(error)
          })
        })
      }
    } finally {
      pumping = false
    }
  }

  // -------------------------------------------------------------------------
  // Drive loop (serial, one task at a time)
  // -------------------------------------------------------------------------

  async function drive(taskId: string): Promise<void> {
    const deadline = clock.now() + MAX_TASK_DURATION_MS
    for (;;) {
      if (disposed) return
      const task = store.get(taskId)
      if (!task || isTerminalState(task.state)) return
      if (clock.now() > deadline) {
        await settleFailure(
          taskId,
          new YichuanError('timeout', '任务执行时间超过上限，请重试。', { action: 'retry' })
        )
        return
      }

      if (isPreDispatch(task.state)) {
        await prepareAndDispatch(task)
      } else if (task.state === 'applying') {
        await applyResult(task)
      } else {
        await pollRun(task)
      }

      const after = store.get(taskId)
      if (!after || isTerminalState(after.state)) return
      await sleep(pollIntervalMs())
    }
  }

  // -------------------------------------------------------------------------
  // Prepare + dispatch
  // -------------------------------------------------------------------------

  async function preparePlan(task: TaskRecord): Promise<TaskPlan> {
    const ctx = kindContext(task.accountId)
    switch (task.kind) {
      case 'push':
        return preparePush(ctx, task)
      case 'snapshot':
        return prepareSnapshot(ctx, task)
      case 'fetch':
        return prepareFetch(ctx, task)
      case 'export':
        return prepareExport(ctx, task)
      case 'doctor':
        return prepareDoctor(ctx, task)
      case 'download':
        return prepareDownload(ctx, task)
      default:
        throw new YichuanError('unsupported_kind', `不支持的任务类型：${String(task.kind)}`, { action: 'deploy_relay' })
    }
  }

  /**
   * D74: the git transport runs the command the user would type, on the
   * current branch. No package, no OneDrive, no relay run.
   */
  async function runGitTransport(task: TaskRecord): Promise<void> {
    const object = task.objectId ? index.get(task.objectId) : undefined
    if (!object) {
      await settleFailure(task.id, new YichuanError('invalid_request', '对象不存在或已被移除。', { action: 'none' }))
      return
    }
    const result = task.kind === 'fetch' ? await deps.git.pullRemote(object.path) : await deps.git.pushRemote(object.path)
    if (result.code !== 0) {
      await settle(task.id, {
        state: 'failed',
        error: {
          class: 'local_git',
          message: task.kind === 'fetch' ? 'git pull 失败。' : 'git push 失败。',
          action: 'fix_local_repo',
          detail: (result.stderr || result.stdout).trim().slice(0, 2000)
        }
      })
      return
    }
    const head = await deps.git.headSha(object.path).catch(() => null)
    const branch = object.currentBranch
    const bases = head && branch ? { ...object.bases, ["refs/heads/" + branch]: head } : object.bases
    await settle(task.id, {
      state: 'done',
      note: task.kind === 'fetch' ? '已用 git 拉取。' : '',
      bases,
      objectPatch: { bases, lastActivityAt: clock.now() }
    })
  }

  async function prepareAndDispatch(task: TaskRecord): Promise<void> {
    if (task.transport === 'git') {
      await runGitTransport(task)
      return
    }
    const pkgDir = packageDirOf(deps, task.id)
    // A crash before dispatch may leave a half-built package; D33/D44 let us
    // rebuild it under the same txn (idempotent overwrite of in/<txn>.tar).
    await fs.rm(pkgDir, { recursive: true, force: true }).catch(() => undefined)
    await fs.rm(packageFileOf(deps, task.id), { force: true }).catch(() => undefined)

    let current = await patch(task.id, { state: 'packing', phase: 'prepare', attempts: task.attempts + 1 })
    let plan: TaskPlan
    try {
      plan = await preparePlan(current)
    } catch (error) {
      const normalized = ensureYichuanError(error)
      await settleFailure(current.id, normalized)
      return
    }

    const planPatch: Partial<TaskRecord> = {
      base: plan.base,
      targetSha: plan.targetSha,
      od: { in: plan.odIn, out: plan.odOut },
      ...(plan.patch ?? {})
    }
    if (plan.packageInfo) planPatch.package = plan.packageInfo

    current = await patch(current.id, planPatch)

    if (plan.outcome) {
      await settle(current.id, plan.outcome)
      return
    }
    if (!plan.manifest) {
      await settleFailure(current.id, new YichuanError('internal', '任务清单缺失。', { action: 'export_logs' }))
      return
    }

    if (isUplink(current.kind)) {
      await uploadPackage(current, plan)
      current = await patch(current.id, { state: 'dispatching', phase: 'dispatch' })
    } else {
      current = await patch(current.id, { state: 'dispatching', phase: 'dispatch' })
    }

    await dispatchManifest(current, plan.manifest)
  }

  async function uploadPackage(task: TaskRecord, plan: TaskPlan): Promise<void> {
    if (!plan.odIn || !plan.packageInfo) {
      throw new YichuanError('internal', '上行任务缺少任务包。', { action: 'export_logs' })
    }
    const pkg = plan.packageInfo
    let current = await patch(task.id, {
      state: 'uploading',
      phase: 'upload',
      package: pkg,
      progress: { uploadedBytes: 0, totalBytes: pkg.size, note: '上传任务包…' }
    })

    let graph: GraphClient
    try {
      graph = await deps.clients.graph()
    } catch (error) {
      throw ensureYichuanError(error, 'od_error')
    }

    let lastEmit = 0
    try {
      await graph.uploadFile(plan.odIn, pkg.path, (progress) => {
        const now = clock.now()
        if (now - lastEmit < 500) return
        lastEmit = now
        void patch(task.id, {
          progress: {
            uploadedBytes: progress.transferred,
            totalBytes: progress.total,
            note: '上传任务包…'
          }
        }).catch(() => undefined)
      })
    } catch (error) {
      throw ensureYichuanError(error, 'od_error')
    }

    // Failure mode 3: "uploaded" is not visible yet — verify before dispatch.
    const timeoutMs = Math.max(1000, config().advanced.uploadVisibilityTimeoutMs)
    const deadline = clock.now() + timeoutMs
    let visible = false
    while (!disposed && clock.now() <= deadline) {
      const item = await graph.stat(plan.odIn).catch(() => null)
      if (item) {
        visible = true
        break
      }
      await sleep(Math.min(Math.max(200, pollIntervalMs()), 2000))
    }
    if (!visible) {
      throw new YichuanError('od_error', '任务包上传后云端仍未出现，请稍后重试。', {
        action: 'retry',
        detail: `path: ${plan.odIn}`
      })
    }

    await patch(current.id, {
      state: 'uploaded',
      phase: 'dispatch',
      progress: { uploadedBytes: pkg.size, totalBytes: pkg.size, note: '已上传，等待派发' }
    })
  }

  async function dispatchManifest(task: TaskRecord, manifest: NonNullable<TaskPlan['manifest']>): Promise<TaskRecord> {
    const clients = deps.clientsFor?.(task.accountId) ?? deps.clients
    const pin = clients.relayPin()
    if (!pin.configured || !pin.owner || !pin.repo) {
      throw new YichuanError('not_configured', '尚未部署替身。请到 设置 → 替身 完成部署。', {
        action: 'open_settings',
        detail: 'missing: relay'
      })
    }
    const dispatchPat = await resolvePat(kindContext(task.accountId), ['repo.dispatch'])
    if (!dispatchPat) {
      throw new YichuanError('not_configured', '尚未配置派发凭据。请到 设置 → 账号 完成配置。', {
        action: 'open_settings',
        detail: 'missing: repo.dispatch'
      })
    }

    const dispatchedAt = clock.now()
    let result
    try {
      const api = clients.github(dispatchPat)
      result = await api.dispatchWorkflow(pin.owner, pin.repo, {
        workflowFile: 'yic.yml',
        inputs: {
          task: JSON.stringify(manifest),
          ...(pin.version !== null && pin.version >= 3 ? { txn: task.id } : {})
        },
        expectedRef: pin.branch
      })
    } catch (error) {
      const normalized = ensureYichuanError(error)
      throw normalized.errorClass === 'invalid_request'
        ? new YichuanError('internal', '派发任务失败，请检查替身仓库与权限。', {
            action: 'open_settings',
            detail: normalized.message
          })
        : normalized
    }

    return patch(task.id, {
      state: 'dispatched',
      phase: 'queued',
      dispatchedAt,
      lastCheckedAt: dispatchedAt,
      runId: result.runId ?? null,
      runUrl: result.runUrl ?? null,
      runStatus: result.runId ? 'queued' : null,
      progress: {
        note: result.runId ? `run #${result.runId} 已派发` : '已派发，等待 run 出现'
      }
    })
  }

  // -------------------------------------------------------------------------
  // Run reconciliation
  // -------------------------------------------------------------------------

  interface RunQueryContext {
    pin: { owner: string; repo: string; branch: string }
    api: GithubApi
  }

  async function runQueryContext(task: TaskRecord): Promise<RunQueryContext> {
    const clients = deps.clientsFor?.(task.accountId) ?? deps.clients
    const pin = clients.relayPin()
    if (!pin.configured || !pin.owner || !pin.repo) {
      throw new YichuanError('not_configured', '尚未部署替身，无法对账。请到 设置 → 替身 完成部署。', {
        action: 'open_settings'
      })
    }
    const pat = await resolvePat(kindContext(task.accountId), ['repo.dispatch'])
    if (!pat) {
      throw new YichuanError('not_configured', '尚未配置派发凭据，无法查询 run。请到 设置 → 账号 完成配置。', {
        action: 'open_settings'
      })
    }
    return { pin: { owner: pin.owner, repo: pin.repo, branch: pin.branch }, api: clients.github(pat) }
  }

  function claimedRunIds(taskId: string): Set<number> {
    const claimed = new Set<number>()
    for (const other of store.list()) {
      if (other.id !== taskId && other.runId !== null) claimed.add(other.runId)
    }
    return claimed
  }

  async function bindRun(task: TaskRecord, context: RunQueryContext): Promise<{ run: WorkflowRun | null; expired: boolean }> {
    if (task.runId !== null) {
      try {
        const run = await context.api.getWorkflowRun(context.pin.owner, context.pin.repo, task.runId)
        return { run, expired: false }
      } catch (error) {
        logger.warn('engine', '查询 run 失败', { taskId: task.id, error: describeErrorForLog(error) })
        throw ensureYichuanError(error, 'network')
      }
    }

    if (!task.dispatchedAt) return { run: null, expired: false }

    const createdAfter = task.dispatchedAt - RUN_MATCH_WINDOW_MS
    let runs: WorkflowRun[] = []
    try {
      runs = await context.api.listWorkflowRuns(context.pin.owner, context.pin.repo, {
        event: 'workflow_dispatch',
        perPage: 30,
        createdAfter
      })
    } catch (error) {
      logger.warn('engine', '列举 run 失败', { taskId: task.id, error: describeErrorForLog(error) })
      throw ensureYichuanError(error, 'network')
    }

    const match = selectRunForTask({
      runs,
      claimedRunIds: claimedRunIds(task.id),
      dispatchedAt: task.dispatchedAt,
      now: clock.now(),
      graceMs: Math.max(0, config().advanced.runLookupGraceMs),
      txn: task.id
    })

    if (match.run) {
      await patch(task.id, {
        runId: match.run.id,
        runUrl: match.run.htmlUrl,
        runStatus: match.run.status,
        progress: { note: noteForRunStatus(match.run) ?? task.progress.note }
      })
      return { run: match.run, expired: false }
    }
    return { run: null, expired: match.expired }
  }

  async function pollRun(task: TaskRecord): Promise<void> {
    let bound: { run: WorkflowRun | null; expired: boolean }
    try {
      const context = await runQueryContext(task)
      bound = await bindRun(task, context)
      runQueryFailures.delete(task.id)
    } catch (error) {
      // A transient GitHub failure must not kill a run that is still healthy.
      const attempt = (runQueryFailures.get(task.id) ?? 0) + 1
      runQueryFailures.set(task.id, attempt)
      if (attempt < 5) {
        logger.warn('engine', '查询 run 失败，稍后重试', {
          taskId: task.id,
          attempt,
          error: describeErrorForLog(error)
        })
        await patch(task.id, {
          lastCheckedAt: clock.now(),
          progress: { note: `查询 run 失败，稍后重试（${attempt}/5）` }
        })
        return
      }
      runQueryFailures.delete(task.id)
      throw error
    }
    const { run, expired } = bound

    if (!run) {
      if (!expired) {
        await patch(task.id, {
          state: 'in_flight',
          phase: 'queued',
          lastCheckedAt: clock.now(),
          progress: { note: '已派发，等待 run 出现…' }
        })
        return
      }
      await handleMissingRun(task)
      return
    }

    const updated = await patch(task.id, {
      runId: run.id,
      runUrl: run.htmlUrl ?? task.runUrl,
      runStatus: run.status,
      runConclusion: run.conclusion,
      lastCheckedAt: clock.now(),
      ...(run.status === 'completed'
        ? { state: 'finished', phase: isUplink(task.kind) ? 'apply' : 'download' }
        : { state: 'in_flight', phase: 'running' }),
      progress: {
        note:
          noteForRunStatus(run) ??
          (run.status === 'completed'
            ? run.conclusion === 'success'
              ? 'run 已结束，等待结果包'
              : 'run 失败，等待失败结果包'
            : task.progress.note)
      }
    })

    if (run.status !== 'completed') return

    if (run.conclusion === 'success') {
      await handleRunSuccess(updated, run)
    } else {
      await handleRunFailure(updated, run)
    }
  }

  async function handleMissingRun(task: TaskRecord): Promise<void> {
    // D32 fallback: no run within the grace window — judge by the remote ref.
    if (isUplink(task.kind)) {
      const target = task.target
      if (!target) {
        await settleFailure(task.id, new YichuanError('invalid_request', '任务目标缺失。', { action: 'check_target' }))
        return
      }
      const reading = await readRemoteSha(kindContext(task.accountId), target)
      if (!reading.ok) {
        // A transient network failure at the grace deadline is not proof of
        // failure; retry the remote read like the run-success path does.
        const attempt = (remoteReadRetries.get(task.id) ?? 0) + 1
        remoteReadRetries.set(task.id, attempt)
        if (attempt <= 5) {
          await patch(task.id, {
            lastCheckedAt: clock.now(),
            progress: { note: '正在确认远端 ref…' }
          })
          return
        }
        await settleFailure(task.id, reading.error ?? new YichuanError('network', '无法读取远端状态。'))
        return
      }
      if (task.targetSha && reading.sha === task.targetSha) {
        await settle(task.id, {
          state: 'done',
          note: '已派发但未查到 run；远端已达到目标提交。',
          bases: { [target.ref]: task.targetSha }
        })
        return
      }
      // Snapshots build their commit on the runner, so targetSha is null.
      // A successful snapshot that leaves the ref at base is the idempotent
      // "same tree" case and must not be reported as invalid.
      if (task.kind === 'snapshot' && task.base !== null && reading.sha !== null && reading.sha === task.base) {
        await settle(task.id, {
          state: 'done',
          note: '已派发但未查到 run；远端内容未变化，仍停在基点。',
          bases: { [target.ref]: task.base }
        })
        return
      }
      await settle(task.id, {
        state: 'invalid',
        error: {
          class: 'internal',
          message: '超过宽限期仍未查到对应 run，请到 GitHub 查看 run 列表后重发。',
          action: 'export_logs'
        },
        ...(reading.ok && reading.sha ? { bases: { [target.ref]: reading.sha } } : {})
      })
      return
    }

    // Downlink: a result package might still be there (run lookup failed).
    if (task.od.out) {
      const graph = await deps.clients.graph().catch(() => null)
      const item = graph ? await graph.stat(task.od.out).catch(() => null) : null
      if (item) {
        await patch(task.id, { state: 'applying', phase: 'download', progress: { note: '发现结果包，开始下载' } })
        await applyResult(store.get(task.id) as TaskRecord)
        return
      }
    }
    await settle(task.id, {
      state: 'invalid',
      error: {
        class: 'internal',
        message: '超过宽限期仍未查到对应 run，且没有结果包。',
        action: 'export_logs'
      }
    })
  }

  async function handleRunSuccess(task: TaskRecord, run: WorkflowRun): Promise<void> {
    if (isUplink(task.kind)) {
      const target = task.target
      if (!target) {
        await settleFailure(task.id, new YichuanError('invalid_request', '任务目标缺失。', { action: 'check_target' }))
        return
      }
      const reading = await readRemoteSha(kindContext(task.accountId), target)
      if (!reading.ok) {
        // Cannot verify the remote yet; retry a few times before failing.
        const attempt = (remoteReadRetries.get(task.id) ?? 0) + 1
        remoteReadRetries.set(task.id, attempt)
        if (attempt <= 5) {
          await patch(task.id, {
            state: 'finished',
            phase: 'running',
            lastCheckedAt: clock.now(),
            progress: { note: '正在确认远端 ref…' }
          })
          return
        }
        await settleFailure(task.id, reading.error ?? new YichuanError('network', '无法读取远端状态。'))
        return
      }

      const reached = uplinkReachedTarget({
        targetSha: task.targetSha,
        base: task.base,
        remoteSha: reading.sha,
        kind: task.kind === 'snapshot' ? 'snapshot' : 'push'
      })

      if (reached) {
        const finalSha = reading.sha ?? task.targetSha ?? undefined
        const note =
          task.kind === 'snapshot'
            ? reading.sha !== null && task.base !== null && reading.sha === task.base
              ? '发布完成（内容未变化，远端已是最新）。'
              : '发布完成。'
            : '推送完成。'
        await settle(task.id, {
          state: 'done',
          note,
          ...(finalSha ? { bases: { [target.ref]: finalSha }, targetSha: finalSha } : {})
        })
        return
      }

      // D32: GitHub refs can be cached — re-check exactly once.
      const attempt = (remoteRecheck.get(task.id) ?? 0) + 1
      remoteRecheck.set(task.id, attempt)
      if (attempt < 2) {
        await patch(task.id, {
          state: 'finished',
          phase: 'running',
          lastCheckedAt: clock.now(),
          progress: { note: 'run 已完成，等待远端 ref 刷新…' }
        })
        return
      }
      await settle(task.id, {
        state: 'invalid',
        error: {
          class: 'internal',
          message: '替身 run 成功，但远端 ref 未达到目标提交（可能被其它推送覆盖）。',
          action: 'export_logs'
        }
      })
      return
    }

    // Downlink: fetch/export/doctor — download and apply the result package.
    await patch(task.id, { state: 'finished', phase: 'download', progress: { note: 'run 完成，等待结果包' } })
    const fresh = store.get(task.id) as TaskRecord
    await patch(fresh.id, { state: 'applying', phase: 'download' })
    await applyResult(store.get(fresh.id) as TaskRecord)
  }

  async function handleRunFailure(task: TaskRecord, run: WorkflowRun): Promise<void> {
    if (isUplink(task.kind)) {
      const target = task.target
      if (!target) {
        await settleFailure(task.id, new YichuanError('invalid_request', '任务目标缺失。', { action: 'check_target' }))
        return
      }
      const reading = await readRemoteSha(kindContext(task.accountId), target)
      const inference = inferUplinkFailure({
        targetSha: task.targetSha,
        base: task.base,
        remoteSha: reading.sha,
        remoteReadOk: reading.ok,
        conclusion: run.conclusion
      })
      const bases = reading.ok && reading.sha ? { [target.ref]: reading.sha } : undefined
      if (inference.state === 'done') {
        await settle(task.id, { state: 'done', note: inference.note ?? '远端已达到目标提交。', ...(bases ? { bases } : {}) })
        return
      }
      await settle(task.id, { state: 'failed', error: inference.error, ...(bases ? { bases } : {}) })
      return
    }

    // Downlink failures still produce a small result package (OPERATIONS.md §6).
    // Self-check has no payload to salvage: don't keep it "进行中" for two
    // minutes when the relay died before writing anything.
    const failureWaitMs = task.kind === 'doctor' ? 5_000 : FAILURE_RESULT_WAIT_MS
    const downloaded = await tryDownloadResult(task, failureWaitMs)
    if (downloaded?.status) {
      await settle(task.id, {
        state: 'failed',
        error: errorFromRelayStatus(downloaded.status)
      })
      return
    }
    await settle(task.id, {
      state: 'failed',
      error: errorForRunConclusion(run.conclusion)
    })
  }

  // -------------------------------------------------------------------------
  // Downlink result handling
  // -------------------------------------------------------------------------

  async function downloadResultPackage(task: TaskRecord, waitMs: number): Promise<ResultPackage | null> {
    const outPath = task.od.out
    if (!outPath) return null
    let graph: GraphClient
    try {
      graph = await deps.clients.graph()
    } catch (error) {
      throw ensureYichuanError(error, 'od_error')
    }

    const deadline = clock.now() + Math.max(1000, waitMs)
    let visible = false
    while (!disposed && clock.now() <= deadline) {
      const item = await graph.stat(outPath).catch(() => null)
      if (item) {
        visible = true
        break
      }
      await sleep(Math.min(Math.max(200, pollIntervalMs()), 2000))
    }
    if (!visible) return null

    const packageDir = packageDirOf(deps, task.id)
    const resultDir = path.join(packageDir, 'result')
    const outFile = path.join(packageDir, 'result.tar')
    await ensureDir(resultDir)
    await patch(task.id, {
      state: 'applying',
      phase: 'download',
      progress: { note: '下载结果包…' }
    })
    try {
      await graph.downloadToFile(outPath, outFile)
      await deps.archive.extract(outFile, resultDir)
    } catch (error) {
      throw new YichuanError('od_error', '下载或解包结果包失败，请重试。', {
        action: 'retry',
        detail: error instanceof Error ? error.message : String(error)
      })
    }

    const rawStatus = await readJsonStrict<RelayStatus>(path.join(resultDir, PKG_STATUS))
    let status: RelayStatus | null = rawStatus
    if (rawStatus) {
      const problems = validateRelayStatus(rawStatus)
      if (problems.length > 0) {
        logger.warn('engine', '结果包 status.json 结构异常', { taskId: task.id, problems })
        status = null
      }
    }
    return { outPath, packageDir, resultDir, status }
  }

  async function tryDownloadResult(task: TaskRecord, waitMs: number): Promise<ResultPackage | null> {
    try {
      return await downloadResultPackage(task, waitMs)
    } catch (error) {
      logger.warn('engine', '下载结果包失败', { taskId: task.id, error: describeErrorForLog(error) })
      return null
    }
  }

  async function applyResult(task: TaskRecord): Promise<void> {
    let result: ResultPackage | null
    try {
      result = await downloadResultPackage(task, RESULT_DOWNLOAD_TIMEOUT_MS)
    } catch (error) {
      await settleFailure(task.id, error)
      return
    }
    if (!result) {
      await settle(task.id, {
        state: 'invalid',
        error: {
          class: 'invalid_request',
          message: '结果包缺失（run 成功但云端没有结果包），请重发任务。',
          action: 'retry'
        }
      })
      return
    }

    if (!result.status) {
      await settle(task.id, {
        state: 'invalid',
        error: { class: 'package_corrupt', message: '结果包缺少有效的 status.json。', action: 'retry' }
      })
      return
    }
    if (!result.status.ok) {
      await settle(task.id, { state: 'failed', error: errorFromRelayStatus(result.status) })
      return
    }

    const ctx = kindContext(task.accountId)
    let outcome: ApplyOutcome
    try {
      switch (task.kind) {
        case 'fetch':
          outcome = await applyFetch(ctx, task, result)
          break
        case 'export':
          outcome = await applyExport(ctx, task, result)
          break
        case 'doctor':
          outcome = await applyDoctor(ctx, task, result)
          break
        case 'download':
          outcome = await applyDownload(ctx, task, result)
          break
        default:
          outcome = {
            state: 'invalid',
            error: { class: 'unsupported_kind', message: '不支持的下行任务类型。', action: 'deploy_relay' }
          }
      }
    } catch (error) {
      const normalized = ensureYichuanError(error)
      outcome = { state: 'failed', error: normalized.toTaskError() }
    }
    await settle(task.id, outcome)
  }

  // -------------------------------------------------------------------------
  // Settlement & cleanup
  // -------------------------------------------------------------------------

  async function settleFailure(taskId: string, error: unknown): Promise<void> {
    const task = store.get(taskId)
    if (!task || isTerminalState(task.state)) return
    const normalized = ensureYichuanError(error)
    await settle(taskId, { state: 'failed', error: normalized.toTaskError() })
  }

  async function settle(taskId: string, outcome: ApplyOutcome): Promise<void> {
    const task = store.get(taskId)
    if (!task || isTerminalState(task.state)) return
    const now = clock.now()

    // 1) Clone registers its new object before the task is marked done.
    let objectId = task.objectId
    if (outcome.newObject) {
      try {
        const existing = index.findByPath(outcome.newObject.path)
        const record = existing ?? (await index.add(outcome.newObject))
        objectId = record.id
        await emitObject(record)
      } catch (error) {
        logger.warn('engine', '登记克隆对象失败', { error: describeErrorForLog(error) })
      }
    }

    // 2) Update the object's remembered remote tips (D46/D49).
    if (objectId) {
      const object = index.get(objectId)
      if (object) {
        const extra: Partial<ObjectRecord> = outcome.objectPatch ?? {}
        try {
          const updated = await index.update(object.id, {
            ...(outcome.bases ? { bases: { ...object.bases, ...outcome.bases } } : {}),
            lastActivityAt: now,
            ...extra
          })
          await emitObject(updated)
        } catch (error) {
          logger.warn('engine', '更新对象状态失败', { objectId, error: describeErrorForLog(error) })
        }
      }
    }

    // 3) Local + OD cleanup (D50, D33).
    await cleanupTask(task, outcome.state)

    // 4) Persist the terminal record.
    const changes: Partial<TaskRecord> = {
      state: outcome.state,
      phase: outcome.state === 'done' ? 'cleanup' : task.phase,
      finishedAt: now,
      lastCheckedAt: now,
      error: outcome.error ?? null,
      ...(outcome.applied !== undefined ? { applied: outcome.applied } : {}),
      ...(outcome.targetSha ? { targetSha: outcome.targetSha } : {}),
      ...(objectId ? { objectId } : {}),
      ...(outcome.note !== undefined
        ? { progress: { ...task.progress, note: outcome.note ?? task.progress.note } }
        : outcome.state === 'failed' || outcome.state === 'invalid'
          ? // A terminal failure must not keep an in-flight note ("run 失败，
            // 等待失败结果包"): the row would contradict its own state word.
            { progress: { ...task.progress, note: '' } }
          : {})
    }
    const updated = await patch(taskId, changes)

    remoteRecheck.delete(taskId)
    remoteReadRetries.delete(taskId)
    runQueryFailures.delete(taskId)

    try {
      await store.trim(deps.taskHistoryLimit?.() ?? TASK_HISTORY_LIMIT)
    } catch (error) {
      logger.warn('engine', '任务历史裁剪失败', { error: describeErrorForLog(error) })
    }

    try {
      await deps.onTaskSettled?.(updated)
    } catch (error) {
      logger.warn('engine', '任务完成回调失败', { taskId, error: describeErrorForLog(error) })
    }

    // D46: any finished task counts as one refresh of its object.
    if (updated.objectId && deps.probes) {
      const object = index.get(updated.objectId)
      if (object) {
        void deps.probes.probe(object, deps.probeAccountId?.(object)).catch((error) => {
          logger.debug('engine', '任务完成后的探测失败（忽略）', { error: describeErrorForLog(error) })
        })
      }
    }

    emit({
      type: 'notice',
      level: outcome.state === 'done' ? 'info' : outcome.state === 'failed' ? 'error' : 'warn',
      message:
        outcome.state === 'done'
          ? `任务完成：${updated.kind} ${updated.objectName}`
          : outcome.state === 'failed'
            ? `任务失败：${updated.kind} ${updated.objectName} — ${outcome.error?.message ?? ''}`
            : `任务失效：${updated.kind} ${updated.objectName}`,
      taskId: updated.id
    })
    emit({ type: 'snapshot-changed', reason: 'task-settled' })
  }

  async function cleanupTask(task: TaskRecord, terminalState: 'done' | 'failed' | 'invalid'): Promise<void> {
    // OD: only our own txn paths (D50/D31).
    const odPaths = [task.od.out, task.od.in].filter((value): value is string => Boolean(value))
    if (odPaths.length > 0) {
      try {
        const graph = await deps.clients.graph()
        for (const odPath of odPaths) {
          await graph.delete(odPath).catch(() => false)
        }
      } catch (error) {
        logger.debug('engine', '清理 OD 任务包失败（忽略）', { taskId: task.id, error: describeErrorForLog(error) })
      }
    }

    // Local scratch.
    await fs.rm(packageDirOf(deps, task.id), { recursive: true, force: true }).catch(() => undefined)
    await fs.rm(packageFileOf(deps, task.id), { force: true }).catch(() => undefined)

    // F15: a failed clone removes its placeholder directory.
    if (task.kind === 'fetch' && !task.objectId && terminalState !== 'done') {
      const current = store.get(task.id)
      if (current) await removeClonePlaceholder(kindContext(current.accountId), current)
    }
  }

  // -------------------------------------------------------------------------
  // Reconciliation entry points
  // -------------------------------------------------------------------------

  async function tick(): Promise<void> {
    if (disposed || ticking) return
    ticking = true
    try {
      await runTick()
    } finally {
      ticking = false
    }
  }

  async function runTick(): Promise<void> {
    const tasks = store.list().filter((task) => !isTerminalState(task.state) && !busy.has(task.id))
    if (tasks.length === 0) return

    const toDrive = tasks.filter((task) => isPreDispatch(task.state) || task.state === 'applying')
    for (const task of toDrive) enqueueInternal(task.id)

    const toPoll = tasks.filter((task) => !isPreDispatch(task.state) && task.state !== 'applying')
    await mapLimit(toPoll, 4, async (task) => {
      if (busy.has(task.id)) return
      busy.add(task.id)
      try {
        const fresh = store.get(task.id)
        if (!fresh || isTerminalState(fresh.state)) return
        // A7: the drive-loop deadline is lost across a restart. Re-apply it to
        // dispatched/in-flight tasks so a queued Actions run cannot keep the
        // object "同步中" forever.
        if (fresh.dispatchedAt !== null && clock.now() - fresh.dispatchedAt > MAX_TASK_DURATION_MS) {
          await settleFailure(
            fresh.id,
            new YichuanError('timeout', '任务执行时间超过上限，请重试。', { action: 'retry' })
          )
          return
        }
        await pollRun(fresh)
      } catch (error) {
        logger.warn('engine', '对账查询失败', { taskId: task.id, error: describeErrorForLog(error) })
      } finally {
        busy.delete(task.id)
      }
    })
  }

  async function refreshAll(): Promise<void> {
    await tick()
    if (deps.probes) {
      const objects = index.list()
      await mapLimit(objects, 4, async (object) => {
        try {
          await deps.probes?.probe(object, deps.probeAccountId?.(object))
        } catch (error) {
          logger.debug('engine', '刷新探测失败（忽略）', { objectId: object.id, error: describeErrorForLog(error) })
        }
      })
    }
  }

  // -------------------------------------------------------------------------
  // Target normalization / task creation
  // -------------------------------------------------------------------------

  function targetFromUrl(url: string, ref: string | null): TaskTarget {
    const parsed = parseGithubRemote(url)
    if (!parsed) {
      throw new YichuanError('invalid_request', '目标地址不是 GitHub 仓库，v1 只支持 GitHub。', {
        action: 'check_target',
        detail: url
      })
    }
    const normalized = fullRef(ref)
    if (!normalized) {
      throw new YichuanError('invalid_request', '目标分支缺失。', { action: 'check_target' })
    }
    return { owner: parsed.owner, repo: parsed.repo, url: parsed.url, ref: normalized }
  }

  function resolveTarget(request: CreateTaskRequest, object: ObjectRecord | undefined): TaskTarget | null {
    // doctor/download have no git target; neither does a git-transport task
    // (it lets git use the repo's own remote and upstream).
    if (request.kind === 'doctor' || request.kind === 'download' || request.transport === 'git') return null

    const requestRef = fullRef(request.ref)

    if (request.target && request.target.url) {
      const ref = fullRef(request.target.ref) ?? requestRef
      if (!ref) {
        if (request.kind === 'fetch' || request.kind === 'export') {
          return { ...targetFromUrl(request.target.url, 'refs/heads/main'), ref: 'HEAD' }
        }
        throw new YichuanError('invalid_request', '目标分支缺失。', { action: 'check_target' })
      }
      return targetFromUrl(request.target.url, ref)
    }

    if (!object) {
      throw new YichuanError('invalid_request', '缺少目标仓库：请选择对象或提供目标地址。', { action: 'check_target' })
    }

    const remote = request.kind === 'snapshot' ? object.target : (object.remote ?? object.target)
    if (!remote) {
      throw new YichuanError(
        'invalid_request',
        request.kind === 'snapshot' ? '该发布目录尚未关联目标仓库。' : '该对象尚未关联远端仓库。',
        { action: 'check_target' }
      )
    }

    let ref = requestRef
    if (!ref && request.kind === 'snapshot') ref = fullRef(object.target?.ref)
    if (!ref) ref = object.currentBranch ? fullRef(object.currentBranch) : fullRef(object.target?.ref)
    if (!ref) {
      if (request.kind === 'fetch' || request.kind === 'export') {
        return { owner: remote.owner, repo: remote.repo, url: remote.url, ref: 'HEAD' }
      }
      throw new YichuanError('invalid_request', '无法确定要操作的分支，请先检出分支或显式指定 ref。', {
        action: 'fix_local_repo'
      })
    }
    return { owner: remote.owner, repo: remote.repo, url: remote.url, ref }
  }

  async function prepareDestination(request: CreateTaskRequest): Promise<EngineTaskOptions> {
    const options: EngineTaskOptions = {}
    if (!request.destination) return options
    // D68: a download writes to a file path, everything else to a directory.
    if (request.kind !== 'fetch' && request.kind !== 'export' && request.kind !== 'download') {
      throw new YichuanError('invalid_request', '该任务类型不支持目标目录。', { action: 'none' })
    }
    if (!path.isAbsolute(request.destination)) {
      throw new YichuanError('invalid_request', '目标目录必须是绝对路径。', { action: 'check_target' })
    }
    options.destination = path.resolve(request.destination)
    if (request.kind === 'fetch' && !request.objectId) {
      // F15: create the placeholder directory (it doubles as a lock).
      const stat = await fs.stat(options.destination).catch(() => null)
      if (stat) {
        if (!stat.isDirectory()) {
          throw new YichuanError('invalid_request', `目标路径已存在且不是目录：${options.destination}。`, {
            action: 'check_target'
          })
        }
        const entries = await fs.readdir(options.destination).catch(() => [])
        if (entries.length > 0) {
          throw new YichuanError(
            'invalid_request',
            `目标目录已存在且不为空：${options.destination}。请选择父目录（会自动追加仓库名），或输入一个新的完整路径。`,
            { action: 'check_target' }
          )
        }
        options.createdPlaceholder = false
      } else {
        await fs.mkdir(options.destination, { recursive: true })
        options.createdPlaceholder = true
      }
    }
    return options
  }

  function configuredTransport(object: ObjectRecord | undefined): 'relay' | 'git' {
    const own = object?.transport
    if (own === 'relay' || own === 'git') return own
    // D74: relay is the product default; a repo can opt into plain git.
    return 'relay'
  }

  function resolveTransport(
    request: CreateTaskRequest,
    object: ObjectRecord | undefined,
    target: TaskTarget | null
  ): 'relay' | 'git' {
    if (request.transport === 'git' || request.transport === 'relay') return request.transport
    if (!object) return 'relay'
    if (target && !parseGithubRemote(target.url)) return 'git'
    return configuredTransport(object)
  }

  async function enqueue(request: CreateTaskRequest): Promise<TaskRecord> {
    if (!isRelayKind(request.kind)) {
      throw new YichuanError('invalid_request', `不支持的任务类型：${String(request.kind)}`, { action: 'none' })
    }
    const kind: RelayKind = request.kind
    const object = request.objectId ? index.get(request.objectId) : undefined
    if (request.objectId && !object) {
      throw new YichuanError('invalid_request', '对象不存在或已被移除。', { action: 'check_target' })
    }

    const target = resolveTarget(request, object)
    const transport = resolveTransport(request, object, target)
    const destinationOptions = await prepareDestination(request)
    const now = clock.now()
    const direction = isUplink(kind) ? 'uplink' : 'downlink'
    const id = newTxnId(now)

    const options: EngineTaskOptions = {
      ...(request.force !== undefined ? { force: request.force } : {}),
      ...(request.mode !== undefined ? { mode: request.mode } : {}),
      ...(request.message !== undefined ? { message: request.message } : {}),
      ...(request.refs !== undefined ? { refs: request.refs } : {}),
      ...(request.url !== undefined ? { url: request.url } : {}),
      ...(request.mergeInto !== undefined ? { mergeInto: request.mergeInto } : {}),
      ...(request.localRef !== undefined ? { localRef: request.localRef } : {}),
      ...destinationOptions
    }

    const task: TaskRecord = {
      id,
      kind,
      transport,
      direction,
      objectId: object?.id ?? null,
      objectName: object?.name ?? request.label ?? (target ? `${target.owner}/${target.repo}` : '自检'),
      target,
      base: null,
      targetSha: null,
      state: 'draft',
      phase: 'prepare',
      createdAt: now,
      updatedAt: now,
      dispatchedAt: null,
      finishedAt: null,
      runId: null,
      runUrl: null,
      runStatus: null,
      runConclusion: null,
      package: null,
      od: { in: null, out: null },
      options: options as unknown as TaskRecord['options'],
      author: null,
      progress: { note: '已创建' },
      error: null,
      attempts: 0,
      lastCheckedAt: null,
      applied: null,
      ...(request.accountId ? { accountId: request.accountId } : {}),
      ...(request.batchId ? { batchId: request.batchId } : {}),
      ...(request.batchLabel ? { batchLabel: request.batchLabel } : {})
    }

    await store.add(task)
    emit({ type: 'task-updated', task })
    emit({ type: 'snapshot-changed', reason: 'task-created' })
    enqueueInternal(task.id)
    return task
  }

  async function retry(id: string): Promise<TaskRecord> {
    const task = store.get(id)
    if (!task) {
      throw new YichuanError('invalid_request', '任务不存在或已被清理。', { action: 'none' })
    }
    const options = optionsOf(task)
    const retryAccountId = deps.accountIdForTarget?.(task) ?? task.accountId
    const request: CreateTaskRequest = {
      kind: task.kind,
      ...(task.objectId ? { objectId: task.objectId } : {}),
      ...(task.target ? { target: { url: task.target.url, ref: task.target.ref } } : {}),
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.message ? { message: options.message } : {}),
      ...(options.force !== undefined ? { force: options.force } : {}),
      ...(options.refs ? { refs: options.refs } : {}),
      ...(options.destination ? { destination: options.destination } : {}),
      ...(options.url ? { url: options.url } : {}),
      ...(options.mergeInto ? { mergeInto: options.mergeInto } : {}),
      ...(options.localRef ? { localRef: options.localRef } : {}),
      transport: task.transport === 'git' ? 'git' : 'relay',
      ...(task.objectName ? { label: task.objectName } : {}),
      ...(retryAccountId ? { accountId: retryAccountId } : {}),
      ...(task.batchId ? { batchId: task.batchId } : {}),
      ...(task.batchLabel ? { batchLabel: task.batchLabel } : {})
    }
    return enqueue(request)
  }

  // -------------------------------------------------------------------------
  // Background timer
  // -------------------------------------------------------------------------

  function schedule(): void {
    if (disposed) return
    timer = setTimeout(() => {
      void tick()
        .catch((error) => logger.warn('engine', '定时对账失败', { error: describeErrorForLog(error) }))
        .finally(() => schedule())
    }, pollIntervalMs())
    timer.unref?.()
  }

  async function dispose(): Promise<void> {
    disposed = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    queue.length = 0
    queued.clear()
    try {
      await store.save()
    } catch (error) {
      logger.warn('engine', '保存任务记录失败', { error: describeErrorForLog(error) })
    }
    store.close()
  }

  const engine: TaskEngine = {
    enqueue,
    retry,
    cancel: cancelDraft,
    cancelDrafts,
    tick,
    refreshAll,
    async waitFor(id: string, timeoutMs = 3_600_000): Promise<TaskRecord> {
      const deadline = clock.now() + Math.max(0, timeoutMs)
      for (;;) {
        const task = store.get(id)
        if (!task) throw new YichuanError('invalid_request', '任务不存在或已被清理。', { action: 'none' })
        if (isTerminalState(task.state)) return task
        if (clock.now() > deadline || disposed) return task
        await sleep(Math.min(250, Math.max(50, pollIntervalMs())))
      }
    },
    get(id: string): TaskRecord | null {
      return store.get(id) ?? null
    },
    list(): TaskRecord[] {
      return store.list()
    },
    dispose
  }

  schedule()
  return engine
}
