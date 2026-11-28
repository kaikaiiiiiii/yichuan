/**
 * Pure reconciliation rules (DECISIONS §4, D32/D54/D60).
 *
 * These functions contain the *judgement* part of startup/manual
 * reconciliation: run matching, run state mapping and the D60 uplink failure
 * inference. They are deliberately free of I/O so they can be unit-tested
 * against a table of cases.
 */

import type { ErrorClass, RunConclusion, RunStatus, TaskError, TaskState, WorkflowRun } from '../types'
import { DEFAULT_ACTION } from '../errors'

/** How long after dispatch a run may take to show up (D32 兜底宽限期). */
export const RUN_LOOKUP_GRACE_MS = 180_000
/** Run matching window: runs created at/after `dispatchedAt - window`. */
export const RUN_MATCH_WINDOW_MS = 60_000

export function isTerminalState(state: TaskState): boolean {
  return state === 'done' || state === 'failed' || state === 'invalid' || state === 'skipped' || state === 'cancelled'
}

export function isRunInFlight(status: RunStatus | string | null | undefined): boolean {
  switch (status) {
    case 'queued':
    case 'in_progress':
    case 'requested':
    case 'waiting':
    case 'pending':
    case 'unknown':
    case null:
    case undefined:
      return true
    default:
      return false
  }
}

export interface RunFailureError {
  class: ErrorClass
  message: string
  action: TaskError['action']
}

/** Map a run conclusion to the task error vocabulary when no better signal exists. */
export function errorForRunConclusion(conclusion: RunConclusion): TaskError {
  switch (conclusion) {
    case 'timed_out':
      return {
        class: 'timeout',
        message: '替身执行超时，请重试或拆分任务。',
        action: 'retry'
      }
    case 'cancelled':
      return {
        class: 'internal',
        message: '替身 run 被取消，请重发任务。',
        action: 'retry'
      }
    case 'skipped':
    case 'action_required':
    case 'neutral':
    case 'startup_failure':
      return {
        class: 'internal',
        message: '替身运行未能正常完成，请查看 GitHub run 页面。',
        action: 'export_logs'
      }
    case 'failure':
      // D60: 远端未变时，最常见的失败原因是凭据/权限（auth）。
      return {
        class: 'auth',
        message: '替身执行失败，可能是凭据失效或权限不足，请检查账号设置。',
        action: 'reauthorize'
      }
    case 'success':
      return { class: 'internal', message: '替身判决异常。', action: 'export_logs' }
    default:
      return { class: 'internal', message: '替身执行失败，请查看 run 日志。', action: 'export_logs' }
  }
}

export interface UplinkOutcomeInference {
  state: 'done' | 'failed'
  error?: TaskError
  note?: string
}

export interface InferUplinkFailureInput {
  /** Locally known HEAD of the pushed branch (null for snapshot). */
  targetSha: string | null
  /** Base recorded before dispatch. */
  base: string | null
  /** Remote tip re-read after the run finished; null when the ref is absent. */
  remoteSha: string | null
  /** False when the remote could not be read at all. */
  remoteReadOk: boolean
  conclusion: RunConclusion
}

/**
 * D60: a failed uplink writes nothing to OD. Two pieces of evidence decide:
 *  - remote ref already at target → success (the run failed after pushing),
 *  - remote ref changed but not to target → non_fast_forward (someone beat us),
 *  - remote ref unchanged → timeout / auth / internal, preferring the run
 *    conclusion.
 */
export function inferUplinkFailure(input: InferUplinkFailureInput): UplinkOutcomeInference {
  const { targetSha, base, remoteSha, remoteReadOk, conclusion } = input

  if (remoteReadOk) {
    if (targetSha && remoteSha === targetSha) {
      return { state: 'done', note: '远端已更新为目标提交（run 结束后判定）。' }
    }
    const changed = (remoteSha ?? null) !== (base ?? null)
    if (changed) {
      return {
        state: 'failed',
        error: {
          class: 'non_fast_forward',
          message: '远端分支已被更新，推送未生效。请先拉取后再推送。',
          action: 'pull_first'
        }
      }
    }
  }

  return { state: 'failed', error: errorForRunConclusion(conclusion) }
}

/** Uplink success check: did the remote reach the expected tip? */
export function uplinkReachedTarget(input: {
  targetSha: string | null
  base: string | null
  remoteSha: string | null
  kind: 'push' | 'snapshot'
}): boolean {
  const { targetSha, base, remoteSha, kind } = input
  if (remoteSha === null) return false
  // Snapshots build the commit on the runner, so the resulting SHA cannot be
  // predicted locally. A successful run that leaves the ref at `base` is the
  // deterministic/idempotent publish case (same tree → same commit → push is a
  // no-op): that is success, not failure.
  if (kind === 'snapshot') return true
  return targetSha !== null && remoteSha === targetSha
}

export interface RunMatchInput {
  runs: WorkflowRun[]
  /** Run ids already bound to other tasks — never steal them (D53/P3). */
  claimedRunIds: ReadonlySet<number>
  dispatchedAt: number
  now: number
  graceMs?: number
  windowMs?: number
  /** A3: run title correlation key (the task txn), when the relay provides it. */
  txn?: string
}

export interface RunMatchResult {
  run: WorkflowRun | null
  /** Grace period elapsed and still no matching run. */
  expired: boolean
}

/**
 * P3 fallback: `workflow_dispatch` may not return a run id, so bind the oldest
 * unclaimed run created in the dispatch time window. Never rely on run names.
 */
export function selectRunForTask(input: RunMatchInput): RunMatchResult {
  const graceMs = input.graceMs ?? RUN_LOOKUP_GRACE_MS
  const windowMs = input.windowMs ?? RUN_MATCH_WINDOW_MS
  const threshold = input.dispatchedAt - windowMs
  const candidates = input.runs
    .filter((run) => !input.claimedRunIds.has(run.id))
    .filter((run) => run.createdAt >= threshold)
    .sort((a, b) => a.createdAt - b.createdAt)

  // New relay templates put the txn in the run title; prefer that exact
  // correlation over the oldest-unclaimed heuristic. Old templates have no
  // txn in the title, so we keep the fallback.
  const titled = input.txn
    ? candidates.filter(
        (run) => typeof run.displayTitle === 'string' && run.displayTitle.includes(input.txn as string)
      )
    : []
  const run = titled[0] ?? candidates[0] ?? null
  const expired = run === null && input.now - input.dispatchedAt > graceMs
  return { run, expired }
}

/** Terminal task state for a successful workflow (uplink lands via remote). */
export function noteForRunStatus(run: WorkflowRun): string | null {
  if (run.status === 'completed') return null
  const suffix = run.id ? ` #${run.id}` : ''
  const status = run.status === 'queued' ? '排队中' : '执行中'
  return `run${suffix} ${status}`
}

export function defaultActionFor(errorClass: ErrorClass) {
  return DEFAULT_ACTION[errorClass]
}

/** True when the run finished successfully. */
export function runSucceeded(run: WorkflowRun): boolean {
  return run.status === 'completed' && run.conclusion === 'success'
}
