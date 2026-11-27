/**
 * Remote branch listing + clone-all + common-branch sync (D67).
 *
 * These back the library right-click menus: the branch panel, "克隆所有分支"
 * and "同步所有分支（仅共有分支）".
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { YichuanError } from '../errors'
import { createE2eHarness } from '../testing/harness'

test('listRemoteBranches: reports heads of the active account with the default flagged', async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('branchy')
    // A second branch so the list is not a single row.
    await h.gitIn(repo.dir, ['checkout', '-q', '-b', 'feature/x'])
    await h.gitIn(repo.dir, ['commit', '-q', '--allow-empty', '-m', 'feature commit'])
    await h.gitIn(repo.dir, ['push', '-q', repo.bare, 'feature/x'])

    const branches = await h.service.listRemoteBranches('tester', 'branchy')
    const names = branches.map((branch) => branch.name)
    assert.ok(names.includes('main'), `expected main in ${names.join(',')}`)
    assert.ok(names.includes('feature/x'), `expected feature/x in ${names.join(',')}`)
    assert.equal(branches[0]?.isDefault, true, 'the default branch sorts first and is flagged')
    assert.equal(branches[0]?.name, 'main')
    assert.match(branches[0]?.sha ?? '', /^[0-9a-f]{40}$/u)
  } finally {
    await h.cleanup()
  }
})

test('cloneRemote: allBranches asks the relay for every head in one task', async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('cloneall')
    await h.gitIn(repo.dir, ['checkout', '-q', '-b', 'extra'])
    await h.gitIn(repo.dir, ['commit', '-q', '--allow-empty', '-m', 'extra commit'])
    await h.gitIn(repo.dir, ['push', '-q', repo.bare, 'extra'])

    const destination = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-clone-')), 'cloneall')
    const task = await h.service.cloneRemote({ url: repo.url, destination, allBranches: true })
    await h.waitForTask(task.id)
    const refs = (task.options as { refs?: string[] } | undefined)?.refs ?? []
    assert.ok(refs.includes('refs/heads/main'), `expected main ref, got ${refs.join(',')}`)
    assert.ok(refs.includes('refs/heads/extra'), `expected extra ref, got ${refs.join(',')}`)
    assert.equal((task.options as { destination?: string }).destination, destination)

    const single = await h.service.cloneRemote({ url: repo.url, destination: `${destination}-single` })
    const singleFinal = await h.waitForTask(single.id)
    assert.equal(singleFinal.state, 'done', `single-branch clone failed: ${JSON.stringify(singleFinal.error)}`)
    assert.equal(singleFinal.target?.ref, 'refs/heads/main')
    const singleRefs = (single.options as { refs?: string[] } | undefined)?.refs
    assert.equal(singleRefs, undefined, 'a current-branch clone does not pin a ref list')
  } finally {
    await h.cleanup()
  }
})

test('syncObject: only branches with an explicit local→remote mapping are synced (D70)', async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('syncy')
    // Tracked: `main` normally has no upstream until it is configured.
    await h.gitIn(repo.dir, ['config', 'branch.main.remote', 'origin'])
    await h.gitIn(repo.dir, ['config', 'branch.main.merge', 'refs/heads/main'])
    await h.gitIn(repo.dir, ['push', '-q', repo.bare, 'main'])
    // Untracked branch that exists on both sides with the same name.
    await h.gitIn(repo.dir, ['checkout', '-q', '-b', 'loose'])
    await h.gitIn(repo.dir, ['commit', '-q', '--allow-empty', '-m', 'loose commit'])
    await h.gitIn(repo.dir, ['push', '-q', repo.bare, 'loose'])
    await h.gitIn(repo.dir, ['checkout', '-q', 'main'])

    const object = await h.service.addRepo({ path: repo.dir })
    const before = await h.service.syncObject(object.id)
    assert.deepEqual(before, [], 'in-sync tracked branches produce no tasks')

    // Make both branches ahead: only the tracked one may be pushed.
    await h.gitIn(repo.dir, ['commit', '-q', '--allow-empty', '-m', 'main ahead'])
    await h.gitIn(repo.dir, ['checkout', '-q', 'loose'])
    await h.gitIn(repo.dir, ['commit', '-q', '--allow-empty', '-m', 'loose ahead'])
    await h.gitIn(repo.dir, ['checkout', '-q', 'main'])

    const tasks = await h.service.syncObject(object.id)
    for (const task of tasks) await h.waitForTask(task.id)
    const refs = tasks.map((task) => task.target?.ref).filter(Boolean)
    assert.ok(
      tasks.every((task) => task.target?.ref === 'refs/heads/main'),
      `expected only the tracked branch, got ${JSON.stringify(refs)}`
    )
    assert.equal(tasks.length, 1, 'the untracked same-name branch is excluded')
    assert.equal(tasks[0]?.kind, 'push')
  } finally {
    await h.cleanup()
  }
})

test('syncObject: a repo with no mapped branches says so instead of silently doing nothing', async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('nomapping')
    const object = await h.service.addRepo({ path: repo.dir })
    await assert.rejects(
      () => h.service.syncObject(object.id),
      (error: unknown) => {
        assert.ok(error instanceof YichuanError)
        assert.equal(error.errorClass, 'invalid_request')
        assert.match(error.message, /已映射/u)
        return true
      }
    )
  } finally {
    await h.cleanup()
  }
})

test('syncObject + probe: a repo whose directory vanished fails loudly instead of "远端有更新"', async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('gone')
    const object = await h.service.addRepo({ path: repo.dir })
    await fs.rm(repo.dir, { recursive: true, force: true })

    await assert.rejects(
      () => h.service.syncObject(object.id),
      (error: unknown) => {
        assert.ok(error instanceof YichuanError)
        assert.equal(error.errorClass, 'local_git')
        assert.equal(error.action, 'fix_workspace')
        return true
      }
    )

    const snapshot = await h.service.snapshot()
    const view = snapshot.objects.find((entry) => entry.id === object.id)
    assert.ok(view, 'object still listed')
    assert.equal(view.badge, 'unknown', 'a missing directory must not read as 远端有更新')
  } finally {
    await h.cleanup()
  }
})

test('addDropped: counts new ones, skips repeats, reports only real failures', async () => {
  const h = await createE2eHarness()
  try {
    const first = await h.makeLocalRepo('drop-a')
    const second = await h.makeLocalRepo('drop-b')
    const missing = path.join(os.tmpdir(), 'yichuan-does-not-exist-' + Date.now())

    const once = await h.service.addDropped([first.dir, second.dir, missing])
    assert.equal(once.added.length, 2)
    assert.equal(once.duplicates.length, 0)
    assert.equal(once.failed.length, 1)
    assert.match(once.failed[0]?.message ?? '', /目录不存在/u)

    // Dropping the same folders again is a no-op, not an error.
    const twice = await h.service.addDropped([first.dir, second.dir, second.dir])
    assert.equal(twice.added.length, 0)
    assert.equal(twice.duplicates.length, 3)
    assert.equal(twice.failed.length, 0)
  } finally {
    await h.cleanup()
  }
})
