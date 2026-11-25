/**
 * E2E · fetch / pull (DESIGN §5.3, D49/D52).
 *
 * Two working copies of the same bare repo. First one commits + pushes directly
 * (simulating a human/other machine), then the APP runs a `fetch` task for the
 * second copy: the relay clones the bare repo, bundles the new commits, and the
 * APP fetches the bundle into the standard remote-tracking ref, fast-forwards
 * the current branch and deletes the result package (D50).
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'
import { bareRef, createE2eHarness } from '../testing/harness'

test('e2e fetch: remote update is fetched, fast-forwarded and cleaned up', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  try {
    // --- two working copies of one bare repo -----------------------------
    const repoA = await h.makeLocalRepo('target-2')
    const oldSha = await bareRef(repoA.bare, 'refs/heads/main')
    assert.ok(oldSha)

    const dirB = path.join(h.root, 'workspace', 'target-2-b')
    await fs.mkdir(path.join(h.root, 'workspace'), { recursive: true })
    await h.gitIn(h.root, ['clone', '-q', repoA.bare, dirB])
    await h.gitIn(dirB, ['config', 'user.name', 'Test'])
    await h.gitIn(dirB, ['config', 'user.email', 'test@example.com'])
    // The app only reads `origin` to derive owner/repo (D37); keep it canonical.
    await h.gitIn(dirB, ['remote', 'set-url', 'origin', repoA.url])

    // --- someone else advances the remote --------------------------------
    const newSha = await h.makeCommit(repoA, 'change pushed from machine A')
    assert.notEqual(newSha, oldSha)
    await h.gitIn(repoA.dir, ['push', '-q', repoA.bare, 'main'])
    assert.equal(await bareRef(repoA.bare, 'refs/heads/main'), newSha)

    // --- index + probe for B ---------------------------------------------
    const object = await h.service.addRepo({ path: dirB })
    assert.equal(object.kind, 'repo')
    assert.equal(object.remote?.repo, 'target-2')
    const probed = await h.service.probeObject(object.id)
    assert.equal(probed.probe.ok, true, `probe failed: ${probed.probe.error ?? ''}`)
    const main = probed.probe.branches.find((branch) => branch.ref === 'refs/heads/main')
    assert.ok(main)
    assert.equal(main.relation, 'behind')
    assert.equal(main.hasRemoteUpdate, true)
    assert.equal(main.remoteSha, newSha)

    // --- fetch task -------------------------------------------------------
    const task = await h.service.createTask({ kind: 'fetch', objectId: object.id })
    const final = await h.waitForTask(task.id)
    assert.equal(final.state, 'done', `fetch failed: ${JSON.stringify(final.error)} note=${final.progress.note ?? ''}`)
    assert.equal(final.direction, 'downlink')
    assert.equal(final.runConclusion, 'success')

    // D49: standard remote-tracking ref, written by `git fetch <bundle>`.
    const tracking = (await h.gitIn(dirB, ['rev-parse', 'refs/remotes/origin/main'])).trim()
    assert.equal(tracking, newSha)
    // D52: the current branch was merged exactly like `git pull`.
    assert.equal((await h.gitIn(dirB, ['rev-parse', 'HEAD'])).trim(), newSha)
    assert.equal(final.applied?.branch, 'main')
    assert.equal(final.applied?.merge, 'fast_forward')
    assert.equal(final.applied?.conflict, false)

    // The fetched content is really on disk (not just a ref).
    const files = (await fs.readdir(dirB)).filter((name) => name.startsWith('commit-'))
    assert.ok(files.length >= 2, `expected fetched commit files, found ${files.join(',')}`)

    // Bases updated (D46/D49) and the result package cleaned up (D50).
    const objects = await h.service.listObjects()
    const updated = objects.find((candidate) => candidate.id === object.id)
    assert.ok(updated)
    assert.equal(updated.bases['refs/heads/main'], newSha)
    const outPath = `out/${task.id}.tar`
    assert.equal(h.fakeGraph.state.files.has(outPath), false, 'result package still in the AppFolder')
    assert.ok(h.fakeGraph.deleted.includes(outPath), `expected DELETE ${outPath}; deleted=${h.fakeGraph.deleted.join(',')}`)

    // Relay stdout stays within the log discipline.
    const output = h.relayExecutor.outputOf(final.runId as number)
    assert.ok(output)
    assert.equal(output.code, 0, `relay exited ${String(output.code)}: ${output.stderr}`)
    assert.equal(`${output.stdout}\n${output.stderr}`.includes(h.yicKey), false)
  } finally {
    await h.cleanup()
  }
})
