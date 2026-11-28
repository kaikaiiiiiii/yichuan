/**
 * Pure reconciliation rules (D32/D54/D60, P3 run matching).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { WorkflowRun } from '../types'
import {
  errorForRunConclusion,
  inferUplinkFailure,
  isRunInFlight,
  isTerminalState,
  runSucceeded,
  selectRunForTask,
  uplinkReachedTarget
} from '../tasks/reconcile'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)

function run(id: number, createdAt: number, overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id,
    status: 'completed',
    conclusion: 'failure',
    htmlUrl: `https://github.com/me/relay/actions/runs/${id}`,
    createdAt,
    updatedAt: createdAt,
    runStartedAt: createdAt,
    event: 'workflow_dispatch',
    name: 'yic',
    displayTitle: null,
    ...overrides
  }
}

test('isTerminalState / isRunInFlight map the vocabulary', () => {
  assert.equal(isTerminalState('done'), true)
  assert.equal(isTerminalState('failed'), true)
  assert.equal(isTerminalState('invalid'), true)
  assert.equal(isTerminalState('in_flight'), false)
  assert.equal(isRunInFlight('queued'), true)
  assert.equal(isRunInFlight('in_progress'), true)
  assert.equal(isRunInFlight('waiting'), true)
  assert.equal(isRunInFlight('completed'), false)
})

test('D60 uplink inference: success when the remote already reached the target', () => {
  const inference = inferUplinkFailure({
    targetSha: B,
    base: A,
    remoteSha: B,
    remoteReadOk: true,
    conclusion: 'failure'
  })
  assert.equal(inference.state, 'done')
  assert.match(inference.note ?? '', /远端已更新/)
})

test('D60 uplink inference: remote changed but not to target → non_fast_forward', () => {
  const inference = inferUplinkFailure({
    targetSha: B,
    base: A,
    remoteSha: C,
    remoteReadOk: true,
    conclusion: 'failure'
  })
  assert.equal(inference.state, 'failed')
  assert.equal(inference.error?.class, 'non_fast_forward')
  assert.equal(inference.error?.action, 'pull_first')
})

test('D60 uplink inference: remote unchanged prefers the run conclusion', () => {
  const unchanged = inferUplinkFailure({
    targetSha: B,
    base: A,
    remoteSha: A,
    remoteReadOk: true,
    conclusion: 'failure'
  })
  assert.equal(unchanged.state, 'failed')
  assert.equal(unchanged.error?.class, 'auth')
  assert.equal(unchanged.error?.action, 'reauthorize')

  const timedOut = inferUplinkFailure({
    targetSha: B,
    base: A,
    remoteSha: A,
    remoteReadOk: true,
    conclusion: 'timed_out'
  })
  assert.equal(timedOut.error?.class, 'timeout')

  const cancelled = inferUplinkFailure({
    targetSha: B,
    base: A,
    remoteSha: A,
    remoteReadOk: true,
    conclusion: 'cancelled'
  })
  assert.equal(cancelled.error?.class, 'internal')
})

test('D60 uplink inference: unreadable remote falls back to the run conclusion', () => {
  const inference = inferUplinkFailure({
    targetSha: B,
    base: A,
    remoteSha: null,
    remoteReadOk: false,
    conclusion: 'failure'
  })
  assert.equal(inference.state, 'failed')
  assert.equal(inference.error?.class, 'auth')
})

test('uplinkReachedTarget: push needs the exact target sha, snapshot accepts an existing ref (idempotent publish)', () => {
  assert.equal(uplinkReachedTarget({ targetSha: B, base: A, remoteSha: B, kind: 'push' }), true)
  assert.equal(uplinkReachedTarget({ targetSha: B, base: A, remoteSha: C, kind: 'push' }), false)
  assert.equal(uplinkReachedTarget({ targetSha: null, base: null, remoteSha: B, kind: 'snapshot' }), true)
  // Idempotent publish: the run succeeded but the ref did not move (same tree).
  assert.equal(uplinkReachedTarget({ targetSha: null, base: A, remoteSha: A, kind: 'snapshot' }), true)
  assert.equal(uplinkReachedTarget({ targetSha: null, base: A, remoteSha: null, kind: 'snapshot' }), false)
  assert.equal(uplinkReachedTarget({ targetSha: B, base: A, remoteSha: null, kind: 'push' }), false)
})

test('run conclusion mapping', () => {
  assert.equal(errorForRunConclusion('timed_out').class, 'timeout')
  assert.equal(errorForRunConclusion('failure').class, 'auth')
  assert.equal(errorForRunConclusion('cancelled').class, 'internal')
  assert.equal(errorForRunConclusion('startup_failure').class, 'internal')
})

test('run matching: picks the oldest unclaimed run inside the dispatch window', () => {
  const dispatchedAt = 1_000_000
  const runs = [
    run(2, dispatchedAt + 5_000),
    run(1, dispatchedAt - 30_000),
    run(3, dispatchedAt + 60_000)
  ]
  const matched = selectRunForTask({
    runs,
    claimedRunIds: new Set([1]),
    dispatchedAt,
    now: dispatchedAt + 10_000
  })
  assert.equal(matched.run?.id, 2)
  assert.equal(matched.expired, false)

  // Runs created before dispatchedAt - 60s are not ours.
  const stale = selectRunForTask({
    runs: [run(9, dispatchedAt - 120_000)],
    claimedRunIds: new Set(),
    dispatchedAt,
    now: dispatchedAt + 1_000
  })
  assert.equal(stale.run, null)
  assert.equal(stale.expired, false)
})

test('run matching: grace window expires without a run', () => {
  const dispatchedAt = 1_000_000
  const early = selectRunForTask({
    runs: [],
    claimedRunIds: new Set(),
    dispatchedAt,
    now: dispatchedAt + 10_000,
    graceMs: 180_000
  })
  assert.equal(early.expired, false)

  const late = selectRunForTask({
    runs: [],
    claimedRunIds: new Set(),
    dispatchedAt,
    now: dispatchedAt + 200_000,
    graceMs: 180_000
  })
  assert.equal(late.expired, true)
})

test('run matching: every candidate claimed by another task is ignored', () => {
  const dispatchedAt = 1_000_000
  const result = selectRunForTask({
    runs: [run(1, dispatchedAt + 1_000), run(2, dispatchedAt + 2_000)],
    claimedRunIds: new Set([1, 2]),
    dispatchedAt,
    now: dispatchedAt + 5_000
  })
  assert.equal(result.run, null)
  assert.equal(result.expired, false)
})

// Guard against accidental contract drift in the reconcile module.
test('reconcile module keeps its public surface', () => {
  assert.equal(typeof runSucceeded, 'function')
  assert.equal(runSucceeded({ id: 1, status: 'completed', conclusion: 'success' } as WorkflowRun), true)
  assert.equal(runSucceeded({ id: 1, status: 'completed', conclusion: 'failure' } as WorkflowRun), false)
})

test('run matching: a run title carrying the task txn wins over the oldest window run', () => {
  const dispatchedAt = 1_000_000
  const matched = selectRunForTask({
    runs: [
      run(1, dispatchedAt + 1_000, { displayTitle: 'yic other-task' }),
      run(2, dispatchedAt + 2_000, { displayTitle: 'yic wanted-task' }),
      run(3, dispatchedAt + 3_000, { displayTitle: 'yic wanted-task' })
    ],
    claimedRunIds: new Set(),
    dispatchedAt,
    now: dispatchedAt + 5_000,
    txn: 'wanted-task'
  })
  assert.equal(matched.run?.id, 2)
})
