/**
 * D79: transport is a repo preference, but the effective route depends on the
 * remote a branch actually uses. GitHub remotes follow the preference; a
 * non-GitHub remote always falls back to the local git command.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createE2eHarness } from '../testing/harness'

test('e2e transport: non-GitHub upstream falls back to git even when the repo prefers relay', { timeout: 60_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('fallback')
    // Make the *default* remote non-GitHub while keeping a GitHub remote as a
    // secondary route, mirroring a repo like Bighub.
    await h.gitIn(repo.dir, ['remote', 'set-url', 'origin', repo.bare])
    await h.gitIn(repo.dir, ['remote', 'add', 'github', repo.url])
    await h.gitIn(repo.dir, ['config', 'branch.main.remote', 'origin'])
    await h.gitIn(repo.dir, ['config', 'branch.main.merge', 'refs/heads/main'])

    const object = await h.service.addDirectory({ path: repo.dir })
    assert.equal(object.kind, 'repo')
    assert.equal(object.remote?.owner, 'tester')
    assert.equal(object.remote?.repo, 'fallback')
    assert.equal(object.remotes?.find((remote) => remote.name === 'github')?.githubFullName, 'tester/fallback')
    assert.equal(object.remotes?.find((remote) => remote.name === 'origin')?.githubFullName, null)

    const branched = await h.service.inspectBranches(object.id)
    assert.equal(branched.find((branch) => branch.name === 'main')?.upstreamRemote, 'origin')

    // Saving relay is allowed even though the default remote is not GitHub.
    await h.service.setObjectTransport(object.id, 'relay')
    assert.equal((await h.service.snapshot()).objects.find((entry) => entry.id === object.id)?.transport, 'relay')

    const tasks = await h.service.syncObject(object.id)
    assert.equal(tasks.length, 2, 'git sync = pull then push')
    assert.deepEqual(tasks.map((task) => task.kind).sort(), ['fetch', 'push'])
    assert.ok(tasks.every((task) => task.transport === 'git'))
    const settled = await Promise.all(tasks.map((task) => h.waitForTask(task.id)))
    assert.deepEqual(settled.map((task) => task.state), ['done', 'done'])

    const local = (await h.gitIn(repo.dir, ['rev-parse', 'main'])).trim()
    const remote = (await h.gitIn(repo.bare, ['rev-parse', 'main'])).trim()
    assert.equal(local, remote)

    // And the preference can be switched back / forth without being rejected.
    await h.service.setObjectTransport(object.id, 'inherit')
    assert.equal((await h.service.snapshot()).objects.find((entry) => entry.id === object.id)?.transport, 'inherit')
    await h.service.setObjectTransport(object.id, 'git')
    assert.equal((await h.service.snapshot()).objects.find((entry) => entry.id === object.id)?.transport, 'git')

    // A repo with *no* GitHub remote also syncs: no probe, but pull + push
    // through the git transport still work.
    await h.gitIn(repo.dir, ['remote', 'remove', 'github'])
    await h.service.refresh()
    const bareOnly = (await h.service.snapshot()).objects.find((entry) => entry.id === object.id)
    assert.equal(bareOnly?.remote, null)
    await h.service.setObjectTransport(object.id, 'relay')
    const gitOnlyTasks = await h.service.syncObject(object.id)
    assert.equal(gitOnlyTasks.length, 2)
    assert.ok(gitOnlyTasks.every((task) => task.transport === 'git'))
    assert.deepEqual(
      (await Promise.all(gitOnlyTasks.map((task) => h.waitForTask(task.id)))).map((task) => task.state),
      ['done', 'done']
    )
  } finally {
    await h.cleanup()
  }
})
