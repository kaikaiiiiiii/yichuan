/**
 * E2E · M4 push (BUILD.md §3 / ACCEPTANCE.md §3).
 *
 * The whole loop without credentials or network:
 *   addRepo → probe(ahead) → createTask(push) → pack + upload (fake Graph) →
 *   dispatch (fake GitHub) → real relay child process pushes the incremental
 *   bundle into the local bare repo (via git url.insteadOf) → APP sees the
 *   new ref through the fake GitHub API → task done, bases updated, OD package
 *   cleaned up (D46/D50/D60).
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'
import { bareRef, createE2eHarness } from '../testing/harness'

test('e2e push: incremental bundle is pushed by the real relay and reconciled to done', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('target-1')
    const initialSha = await bareRef(repo.bare, 'refs/heads/main')
    assert.ok(initialSha)
    const headSha = await h.makeCommit(repo, 'local change to push')

    // --- index + probe (F09/F23, M3) ------------------------------------
    const object = await h.service.addRepo({ path: repo.dir })
    assert.equal(object.remote?.owner, 'tester')
    assert.equal(object.remote?.repo, 'target-1')
    assert.equal(object.remote?.url, repo.url)

    const probed = await h.service.probeObject(object.id)
    assert.equal(probed.probe.ok, true, `probe failed: ${probed.probe.error ?? ''}`)
    const main = probed.probe.branches.find((branch) => branch.ref === 'refs/heads/main')
    assert.ok(main, 'probe did not report refs/heads/main')
    assert.equal(main.relation, 'ahead')
    assert.equal(main.ahead, 1)
    assert.equal(main.remoteSha, initialSha)
    assert.equal(main.localSha, headSha)

    // --- push (M4) -------------------------------------------------------
    const task = await h.service.createTask({ kind: 'push', objectId: object.id })
    const final = await h.waitForTask(task.id)
    assert.equal(final.state, 'done', `push failed: ${JSON.stringify(final.error)} note=${final.progress.note ?? ''}`)
    assert.equal(final.direction, 'uplink')
    assert.ok(final.runId !== null && final.runId !== undefined, 'task has no run id')
    assert.equal(final.runConclusion, 'success')
    assert.equal(final.targetSha, headSha)

    // The real relay pushed into the bare repo: this is git truth, not a stub.
    assert.equal(await bareRef(repo.bare, 'refs/heads/main'), headSha)
    // Relay log discipline (OPERATIONS.md §8): no secrets/paths in the child output.
    const output = h.relayExecutor.outputOf(final.runId as number)
    assert.ok(output, 'no relay execution result recorded')
    assert.equal(output.code, 0, `relay exited ${String(output.code)}: ${output.stderr}`)
    const combined = `${output.stdout}\n${output.stderr}`
    assert.equal(combined.includes(h.yicKey), false, 'YIC_KEY leaked into relay output')
    assert.equal(combined.includes('test-pat'), false, 'PAT leaked into relay output')
    assert.equal(combined.includes('od-token'), false, 'OD token leaked into relay output')
    assert.equal(combined.includes(repo.dir), false, 'local path leaked into relay output')

    // APP side: package removed from OD (D50) + local scratch removed.
    const inPath = `in/${task.id}.tar`
    assert.equal(h.fakeGraph.state.files.has(inPath), false, 'uplink package still in the fake AppFolder')
    assert.ok(h.fakeGraph.deleted.includes(inPath), `expected DELETE ${inPath}; deleted=${h.fakeGraph.deleted.join(',')}`)
    assert.ok(
      h.fakeGraph.state.requests.some((request) => request.method === 'PUT' && request.path.includes(inPath)),
      'the app never uploaded the package through the fake Graph'
    )
    await assert.rejects(() => fs.access(path.join(h.paths.packagesDir, `${task.id}.tar`)))

    // Workflow dispatch was recorded with the full manifest (D30/D53).
    assert.equal(h.fakeGithub.registrations.length, 1)
    const registration = h.fakeGithub.registrations[0]
    assert.ok(registration)
    assert.equal(registration.workflowFile, 'yic.yml')
    const manifest = JSON.parse(registration.manifestJson ?? '{}') as {
      kind: string
      base: string | null
      target: { url: string; ref: string }
      od: { in: string }
      package: { sha256: string }
    }
    assert.equal(manifest.kind, 'push')
    assert.equal(manifest.base, initialSha)
    assert.equal(manifest.target.url, repo.url)
    assert.equal(manifest.target.ref, 'refs/heads/main')
    assert.equal(manifest.od.in, inPath)
    assert.equal(/^[0-9a-f]{64}$/.test(manifest.package.sha256), true)

    // Bases updated (D49): next push starts from the new remote tip.
    const objects = await h.service.listObjects()
    const updated = objects.find((candidate) => candidate.id === object.id)
    assert.ok(updated)
    assert.equal(updated.bases['refs/heads/main'], headSha)

    // --- second push with no new commit: precheck equal finishes immediately --
    const before = h.fakeGithub.registrations.length
    const second = await h.service.createTask({ kind: 'push', objectId: object.id })
    const secondFinal = await h.waitForTask(second.id)
    assert.equal(secondFinal.state, 'done', `second push failed: ${JSON.stringify(secondFinal.error)}`)
    assert.equal(secondFinal.runId, null, 'equal precheck must not dispatch a run (D55)')
    assert.equal(h.fakeGithub.registrations.length, before, 'equal precheck must not dispatch')
    assert.equal(
      [...h.fakeGraph.state.files.keys()].filter((candidate) => candidate.startsWith('in/')).length,
      0,
      'equal precheck must not upload a package'
    )
    assert.equal(await bareRef(repo.bare, 'refs/heads/main'), headSha)
  } finally {
    await h.cleanup()
  }
})

test('e2e push: diverged precheck fails fast without a dispatch', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('target-4')
    // Local-only commit that will conflict with the remote one below.
    const localSha = await h.makeCommit(repo, 'local commit (will diverge)')

    // Another machine pushes a different commit to the same branch.
    const otherDir = path.join(h.root, 'workspace', 'target-4-other')
    await fs.mkdir(path.join(h.root, 'workspace'), { recursive: true })
    await h.gitIn(h.root, ['clone', '-q', repo.bare, otherDir])
    await h.gitIn(otherDir, ['config', 'user.name', 'Other'])
    await h.gitIn(otherDir, ['config', 'user.email', 'other@example.com'])
    await fs.writeFile(path.join(otherDir, 'other.txt'), 'other change\n', 'utf8')
    await h.gitIn(otherDir, ['add', '-A'])
    await h.gitIn(otherDir, ['commit', '-q', '-m', 'other machine change'])
    await h.gitIn(otherDir, ['push', '-q', repo.bare, 'main'])
    const remoteSha = await bareRef(repo.bare, 'refs/heads/main')
    assert.ok(remoteSha)
    assert.notEqual(remoteSha, localSha)

    const object = await h.service.addRepo({ path: repo.dir })
    const task = await h.service.createTask({ kind: 'push', objectId: object.id })
    const final = await h.waitForTask(task.id)
    assert.equal(final.state, 'failed', `expected diverged failure, got ${final.state}`)
    assert.equal(final.error?.class, 'diverged')
    assert.equal(final.error?.action, 'pull_first')
    assert.equal(final.runId, null, 'a doomed push must not spend a dispatch (D55)')
    assert.equal(h.fakeGithub.registrations.length, 0)
    assert.equal(
      [...h.fakeGraph.state.files.keys()].filter((candidate) => candidate.startsWith('in/')).length,
      0,
      'a doomed push must not upload a package'
    )
    // The remote truth was not touched.
    assert.equal(await bareRef(repo.bare, 'refs/heads/main'), remoteSha)
  } finally {
    await h.cleanup()
  }
})

test('e2e push: pushes a non-current local branch to its own remote ref', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('target-branch')
    const mainSha = await bareRef(repo.bare, 'refs/heads/main')
    assert.ok(mainSha)

    await repo.git(['checkout', '-q', '-b', 'feature'])
    const featureSha = await h.makeCommit(repo, 'feature-only commit')
    await repo.git(['checkout', '-q', 'main'])

    const object = await h.service.addRepo({ path: repo.dir })
    const task = await h.service.createTask({
      kind: 'push',
      objectId: object.id,
      target: { url: repo.url, ref: 'refs/heads/feature' },
      ref: 'refs/heads/feature'
    })
    const final = await h.waitForTask(task.id)
    assert.equal(final.state, 'done', `branch push failed: ${JSON.stringify(final.error)} note=${final.progress.note ?? ''}`)
    assert.equal(final.targetSha, featureSha)
    assert.equal(await bareRef(repo.bare, 'refs/heads/feature'), featureSha)
    // Pushing `feature` must not move the current branch on the remote.
    assert.equal(await bareRef(repo.bare, 'refs/heads/main'), mainSha)
  } finally {
    await h.cleanup()
  }
})

test('e2e push: sync uses the account owning the target, not the active account', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('owned-by-tester')
    await h.gitIn(repo.dir, ['config', 'branch.main.remote', 'origin'])
    await h.gitIn(repo.dir, ['config', 'branch.main.merge', 'refs/heads/main'])
    const object = await h.service.addRepo({ path: repo.dir })
    const headSha = await h.makeCommit(repo, 'local change from another active account')

    // Make a second account active. It does not own this repo.
    const views = await h.service.addAccount('other')
    const activeId = (await h.service.snapshot()).github.activeAccountId
    assert.ok(activeId)
    assert.notEqual(activeId, 'acc-test')
    assert.ok(views.some((view) => view.id === activeId))

    const tasks = await h.service.syncObject(object.id)
    const push = tasks.find((task) => task.kind === 'push')
    assert.ok(push, `sync created no push task: ${tasks.map((task) => task.kind).join(',')}`)
    assert.equal(push.accountId, 'acc-test', 'push must use the account that owns the target repo')

    const final = await h.waitForTask(push.id)
    assert.equal(final.state, 'done', `push failed: ${JSON.stringify(final.error)}`)
    assert.equal(await bareRef(repo.bare, 'refs/heads/main'), headSha)

    // D94: an explicit per-repo account overrides the owner default for later tasks.
    const updated = await h.service.setObjectAccount(object.id, activeId)
    assert.equal(updated.accountId, activeId)
    assert.equal(
      (await h.service.snapshot()).objects.find((entry) => entry.id === object.id)?.accountId,
      activeId
    )
    const overridden = await h.service.createTask({ kind: 'push', objectId: object.id })
    assert.equal(overridden.accountId, activeId)
  } finally {
    await h.cleanup()
  }
})

test('e2e push: dispatch 204 without run id falls back to run matching', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness({ dispatchWithoutRunDetails: true })
  try {
    const repo = await h.makeLocalRepo('dispatch-204')
    const headSha = await h.makeCommit(repo, 'push after a 204 dispatch')
    const object = await h.service.addRepo({ path: repo.dir })
    const task = await h.service.createTask({ kind: 'push', objectId: object.id })
    const final = await h.waitForTask(task.id)
    assert.equal(final.state, 'done', `push failed: ${JSON.stringify(final.error)}`)
    assert.ok(final.runId !== null && final.runId !== undefined, 'fallback never bound a run')
    assert.ok(h.fakeGithub.state.runs.has(final.runId), 'bound run does not exist')
    assert.equal(await bareRef(repo.bare, 'refs/heads/main'), headSha)
  } finally {
    await h.cleanup()
  }
})

test('e2e retry: preserves url / localRef / mergeInto / transport', { timeout: 60_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('retry-fields')
    const object = await h.service.addRepo({ path: repo.dir })

    const download = await h.service.createTask({
      kind: 'download',
      url: 'https://example.invalid/yichuan-retry.bin',
      destination: path.join(h.root, 'retry-download.bin')
    })
    const retriedDownload = await h.service.retryTask(download.id)
    assert.equal(retriedDownload.options.url, 'https://example.invalid/yichuan-retry.bin')

    const push = await h.service.createTask({
      kind: 'push',
      objectId: object.id,
      target: { url: repo.url, ref: 'refs/heads/master' },
      localRef: 'refs/heads/main',
      transport: 'git'
    })
    const retriedPush = await h.service.retryTask(push.id)
    assert.equal(retriedPush.transport, 'git')
    assert.equal(retriedPush.options.localRef, 'refs/heads/main')

    const fetch = await h.service.createTask({
      kind: 'fetch',
      objectId: object.id,
      target: { url: repo.url, ref: 'refs/heads/main' },
      mergeInto: 'main',
      transport: 'relay'
    })
    const retriedFetch = await h.service.retryTask(fetch.id)
    assert.equal(retriedFetch.options.mergeInto, 'main')
  } finally {
    await h.cleanup()
  }
})
