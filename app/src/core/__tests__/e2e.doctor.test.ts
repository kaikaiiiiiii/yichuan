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
