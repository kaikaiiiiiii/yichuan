/**
 * E2E · doctor self-check (F29 / M2).
 *
 * No target repository is involved: the relay proves the chain works
 * (dispatch → sealed OD token → result package → APP download/parse). The APP
 * stores the self-check result in `config.relay.lastSelfCheck` so the settings
 * screen can show "正常 / 版本号".
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RELAY_VERSION } from '../protocol'
import { createE2eHarness } from '../testing/harness'

test('e2e doctor: relay self-check returns a result package and updates the last self-check', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const task = await h.service.createTask({ kind: 'doctor' })
    assert.equal(task.kind, 'doctor')
    assert.equal(task.objectId, null)

    const final = await h.waitForTask(task.id)
    assert.equal(final.state, 'done', `doctor failed: ${JSON.stringify(final.error)} note=${final.progress.note ?? ''}`)
    assert.equal(final.direction, 'downlink')
    assert.equal(final.runConclusion, 'success')
    assert.ok(final.runId !== null && final.runId !== undefined)

    // Dispatch went to the pinned relay repo with a doctor manifest.
    assert.equal(h.fakeGithub.registrations.length, 1)
    const registration = h.fakeGithub.registrations[0]
    assert.ok(registration)
    assert.equal(registration.repo, 'yichuan-relay')
    const manifest = JSON.parse(registration.manifestJson ?? '{}') as {
      kind: string
      target: unknown
      od: { in: string | null; out: string }
    }
    assert.equal(manifest.kind, 'doctor')
    assert.equal(manifest.target, null)
    assert.equal(manifest.od.in, null)
    assert.equal(manifest.od.out, `out/${task.id}.tar`)

    // The result package existed on OD and was cleaned up as part of the flow.
    const outPath = `out/${task.id}.tar`
    assert.equal(h.fakeGraph.state.files.has(outPath), false, 'result package still in the AppFolder')
    assert.ok(h.fakeGraph.deleted.includes(outPath), `expected DELETE ${outPath}; deleted=${h.fakeGraph.deleted.join(',')}`)
    assert.ok(
      h.fakeGraph.state.requests.some((request) => request.path.includes(outPath)),
      'the relay never touched the result package path on the fake Graph'
    )
    assert.ok(
      h.fakeGraph.state.requests.some(
        (request) => request.method === 'PUT' && request.path.includes(outPath)
      ),
      'the relay never uploaded the result package (small files use a plain PUT)'
    )

    // The parsed self-check is persisted in config.relay.lastSelfCheck (F06).
    const config = await h.configStore.load()
    const relay = config.github.accounts[0]?.relay
    assert.ok(relay?.lastSelfCheck, 'lastSelfCheck was not written')
    assert.equal(relay?.lastSelfCheck?.ok, true)
    assert.equal(relay?.lastSelfCheck?.version, String(RELAY_VERSION))
    assert.equal(relay?.lastSelfCheck?.schema, 1)

    // Relay log discipline: version info only, no secrets.
    const output = h.relayExecutor.outputOf(final.runId as number)
    assert.ok(output)
    assert.equal(output.code, 0, `relay exited ${String(output.code)}: ${output.stderr}`)
    const combined = `${output.stdout}\n${output.stderr}`
    assert.equal(combined.includes(h.yicKey), false)
    assert.equal(combined.includes('od-token'), false)
  } finally {
    await h.cleanup()
  }
})

test('e2e selfcheck: runs in the background per account and never blocks account switching', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  try {
    const before = await h.service.snapshot()
    const originalId = before.github.activeAccountId
    assert.ok(originalId)

    const job = await h.service.runSelfCheck()
    assert.equal(job.state, 'running')
    assert.equal(job.accountId, originalId)

    // Wait until the doctor task is actually in flight.
    let inFlight = false
    for (let i = 0; i < 100 && !inFlight; i += 1) {
      const tasks = await h.service.listTasks({ state: 'all' })
      inFlight = tasks.some(
        (task) => task.kind === 'doctor' && task.accountId === originalId && task.state !== 'done' && task.state !== 'failed'
      )
      if (!inFlight) await sleep(50)
    }
    assert.ok(inFlight, 'doctor task should be in flight')

    // A second account is added (it becomes active); switching back must work
    // while the self-check is still running.
    const views = await h.service.addAccount('second')
    const second = views.find((account) => account.id !== originalId)
    assert.ok(second)
    await h.service.switchAccount(originalId)
    assert.equal((await h.service.snapshot()).github.activeAccountId, originalId)

    let checkJob = (await h.service.snapshot()).relaySelfChecks.find((entry) => entry.accountId === originalId)
    for (let i = 0; i < 300 && checkJob?.state === 'running'; i += 1) {
      await sleep(100)
      checkJob = (await h.service.snapshot()).relaySelfChecks.find((entry) => entry.accountId === originalId)
    }
    assert.equal(checkJob?.state, 'done')
    assert.equal(checkJob?.result?.ok, true)
    assert.equal(checkJob?.accountId, originalId)

    await h.service.switchAccount(second.id)
    assert.equal((await h.service.snapshot()).github.activeAccountId, second.id)
  } finally {
    await h.cleanup()
  }
})

test('e2e selfcheck: result is written to the task account, not the active account', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  try {
    const before = await h.service.snapshot()
    const originalId = before.github.activeAccountId
    assert.ok(originalId)

    const job = await h.service.runSelfCheck()
    assert.equal(job.accountId, originalId)

    let inFlight = false
    for (let i = 0; i < 100 && !inFlight; i += 1) {
      const tasks = await h.service.listTasks({ state: 'all' })
      inFlight = tasks.some(
        (task) => task.kind === 'doctor' && task.accountId === originalId && task.state !== 'done' && task.state !== 'failed'
      )
      if (!inFlight) await sleep(50)
    }
    assert.ok(inFlight, 'doctor task should be in flight')

    // Switch to a *different* account before the run finishes. The sink must
    // still persist the result under the doctor task's account.
    const views = await h.service.addAccount('other-active')
    const other = views.find((account) => account.id !== originalId)
    assert.ok(other)
    assert.equal((await h.service.snapshot()).github.activeAccountId, other.id)

    let checkJob = (await h.service.snapshot()).relaySelfChecks.find((entry) => entry.accountId === originalId)
    for (let i = 0; i < 300 && checkJob?.state === 'running'; i += 1) {
      await sleep(100)
      checkJob = (await h.service.snapshot()).relaySelfChecks.find((entry) => entry.accountId === originalId)
    }
    assert.equal(checkJob?.state, 'done', `selfcheck job: ${JSON.stringify(checkJob)}`)
    assert.equal(checkJob?.result?.ok, true)

    const config = await h.configStore.load()
    const original = config.github.accounts.find((account) => account.id === originalId)
    const activeOther = config.github.accounts.find((account) => account.id === other.id)
    assert.equal(original?.relay.lastSelfCheck?.ok, true, 'result was not written to the task account')
    assert.equal(activeOther?.relay.lastSelfCheck, null, 'result leaked onto the active account')
  } finally {
    await h.cleanup()
  }
})
