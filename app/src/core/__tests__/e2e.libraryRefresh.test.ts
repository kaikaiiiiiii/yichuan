/**
 * D110: the library-screen refresh both rescans the workspace and probes every
 * GitHub-backed repo in the scope (the drawer's "刷新"), emitting a per-card
 * badge so each card updates as soon as its own probe lands.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { createE2eHarness } from '../testing/harness'
import type { ServiceEvent } from '../types'

test('library refresh: the 其他 scope probes each repo and emits a per-card badge (D110)', async () => {
  const h = await createE2eHarness()
  const events: ServiceEvent[] = []
  const unsubscribe = h.service.subscribe((event) => events.push(event))
  try {
    const repo = await h.makeLocalRepo('probe-lib')
    const object = await h.service.addRepo({ path: repo.dir })
    const before = (await h.service.snapshot()).objects.find((item) => item.id === object.id)
    assert.equal(before?.badge, 'unknown', 'nothing has probed this repo yet')

    const result = await h.service.refreshWorkspace(null)
    assert.equal(result.probed, 1)
    assert.equal(result.failed, 0)

    const after = (await h.service.snapshot()).objects.find((item) => item.id === object.id)
    assert.equal(after?.lastProbe?.ok, true)
    assert.equal(after?.badge, 'equal', 'local main equals the fake remote main')

    const pushed = events.filter(
      (event): event is Extract<ServiceEvent, { type: 'object-updated' }> =>
        event.type === 'object-updated' && event.object.id === object.id && event.badge !== undefined
    )
    assert.equal(pushed.length, 1, 'one per-card update carrying the fresh badge')
    assert.equal(pushed[0]?.badge, 'equal')
  } finally {
    unsubscribe()
    await h.cleanup()
  }
})

test('library refresh: a workspace scope only probes repos under that root (D110)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-refresh-scope-'))
  const h = await createE2eHarness({ appWorkspaceRoot: root })
  try {
    const inside = path.join(root, 'inside-lib')
    const bare = path.join(root, 'inside-lib.git')
    await fs.mkdir(inside, { recursive: true })
    await h.gitIn(root, ['init', '-q', '--bare', '-b', 'main', bare])
    await h.gitIn(inside, ['init', '-q', '-b', 'main'])
    await h.gitIn(inside, ['config', 'user.name', 'Test'])
    await h.gitIn(inside, ['config', 'user.email', 'test@example.com'])
    await h.gitIn(inside, ['remote', 'add', 'origin', 'https://github.com/tester/inside-lib.git'])
    h.fakeGithub.addBareRepo('tester', 'inside-lib', bare, { private: false, defaultBranch: 'main' })
    await fs.writeFile(path.join(inside, 'README.md'), 'init\n', 'utf8')
    await h.gitIn(inside, ['add', '-A'])
    await h.gitIn(inside, ['commit', '-q', '-m', 'init'])
    const object = await h.service.addRepo({ path: inside })

    const outside = await h.makeLocalRepo('outside-lib')
    await h.service.addRepo({ path: outside.dir })

    const result = await h.service.refreshWorkspace(root)
    assert.equal(result.probed, 1, 'only the repo under the root is probed')
    assert.equal(result.failed, 0)

    const snapshot = await h.service.snapshot()
    assert.equal(snapshot.objects.find((item) => item.id === object.id)?.lastProbe?.ok, true)
    assert.equal(
      snapshot.objects.find((item) => item.path === outside.dir)?.lastProbe,
      null,
      'a repo outside the scope is left untouched'
    )
  } finally {
    await h.cleanup()
    await fs.rm(root, { recursive: true, force: true })
  }
})
