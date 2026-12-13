/**
 * D88: startup auto-scan registers every first-level workspace directory and
 * marks it as new; opening it clears that persistent flag.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { createE2eHarness } from '../testing/harness'

test('workspace auto-scan: adds new first-level dirs with a persistent 新增 flag', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-auto-scan-'))
  let h: Awaited<ReturnType<typeof createE2eHarness>> | null = null
  try {
    await fs.mkdir(path.join(root, 'plain-dir'), { recursive: true })
    await fs.mkdir(path.join(root, 'publish-dir', '.yic'), { recursive: true })
    await fs.writeFile(
      path.join(root, 'publish-dir', '.yic', 'publish'),
      'remote: https://github.com/tester/site.git\nbranch: gh-pages\n'
    )

    h = await createE2eHarness({ appWorkspaceRoot: root })
    // D106: the startup light scan is scheduled after init returns, so the test
    // joins/awaits it explicitly instead of assuming it finished during init.
    await h.service.scanWorkspaceLightly()
    const snapshot = await h.service.snapshot()
    const plain = snapshot.objects.find((object) => object.name === 'plain-dir')
    const publish = snapshot.objects.find((object) => object.name === 'publish-dir')
    assert.ok(plain, 'startup scan added the plain directory')
    assert.ok(publish, 'startup scan added the publish directory')
    assert.equal(plain.kind, 'dir')
    assert.equal(plain.target, null)
    assert.equal(publish.target?.ref, 'refs/heads/gh-pages')
    assert.equal(plain.isNew, true, 'auto-added objects carry the badge flag')
    assert.equal(publish.isNew, true)

    await h.service.markObjectSeen(plain.id)
    const after = await h.service.snapshot()
    assert.notEqual(after.objects.find((object) => object.id === plain.id)?.isNew, true)
    assert.equal(
      after.objects.find((object) => object.id === publish.id)?.isNew,
      true,
      'clearing one card does not clear the others'
    )
  } finally {
    await h?.cleanup()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('workspace roots: every existing root is scanned, missing roots are ignored (D99)', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-multi-workspace-'))
  const rootA = path.join(base, 'alpha')
  const rootB = path.join(base, 'beta')
  const missing = path.join(base, 'missing')
  let h: Awaited<ReturnType<typeof createE2eHarness>> | null = null
  try {
    await fs.mkdir(path.join(rootA, 'first-lib'), { recursive: true })
    await fs.mkdir(path.join(rootB, 'second-lib'), { recursive: true })

    h = await createE2eHarness({ appWorkspaceRoots: [rootA, missing, rootB] })
    // D107: startup does not traverse the workspace; the library page verifies.
    await h.service.scanWorkspaceLightly()
    const snapshot = await h.service.snapshot()
    assert.ok(snapshot.objects.some((object) => object.name === 'first-lib'), 'root A was scanned')
    assert.ok(snapshot.objects.some((object) => object.name === 'second-lib'), 'root B was scanned')
    assert.deepEqual(snapshot.workspace.roots, [rootA, missing, rootB], 'configured roots are kept verbatim')
    assert.deepEqual(snapshot.workspace.validRoots, [rootA, rootB], 'missing roots are ignored')

    // Saving a new list replaces the old one; the missing path is tolerated.
    await h.service.setWorkspace([rootB, missing])
    await h.service.scanWorkspaceLightly()
    const updated = await h.service.snapshot()
    assert.deepEqual(updated.workspace.roots, [rootB, missing])
    assert.deepEqual(updated.workspace.validRoots, [rootB])
  } finally {
    await h?.cleanup()
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('startup: the workspace is not traversed until the library page asks (D107)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-lazy-start-'))
  let h: Awaited<ReturnType<typeof createE2eHarness>> | null = null
  try {
    await fs.mkdir(path.join(root, 'lazy-lib'), { recursive: true })
    h = await createE2eHarness({ appWorkspaceRoot: root })

    // Right after init the snapshot renders the configured roots optimistically
    // and the object list is whatever SQLite already had (empty here): no readdir.
    const before = await h.service.snapshot()
    assert.equal(before.objects.length, 0, 'startup must not traverse the workspace')
    assert.deepEqual(before.workspace.validRoots, [root], 'configured roots are shown before verification')

    // Opening the library page verifies with readdir + existence.
    const verified = await h.service.scanWorkspaceLightly()
    assert.equal(verified.added, 1)
    const after = await h.service.snapshot()
    assert.ok(after.objects.some((object) => object.name === 'lazy-lib'))
  } finally {
    await h?.cleanup()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('workspace light scan: new dirs are registered, vanished libs are marked, deep refresh recovers', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-light-scan-'))
  let h: Awaited<ReturnType<typeof createE2eHarness>> | null = null
  try {
    const lib = path.join(root, 'light-lib')
    await fs.mkdir(lib, { recursive: true })
    h = await createE2eHarness({ appWorkspaceRoot: root })
    // D107: startup does not traverse; the page-open verification does.
    await h.service.scanWorkspaceLightly()

    const first = await h.service.snapshot()
    const object = first.objects.find((entry) => entry.name === 'light-lib')
    assert.ok(object, 'the light scan registered the new directory')
    assert.equal(object.missing, false)

    // The directory disappears outside the app: the library is marked, not removed.
    await fs.rm(lib, { recursive: true, force: true })
    const scanned = await h.service.scanWorkspaceLightly()
    assert.equal(scanned.missing, 1)
    const after = await h.service.snapshot()
    const marked = after.objects.find((entry) => entry.id === object.id)
    assert.ok(marked, 'a vanished library stays in the index (D48)')
    assert.equal(marked.missing, true, 'and is marked in the UI')

    // Manual refresh (deep scan) marks it missing again and never deletes it.
    const refreshed = await h.service.refreshWorkspace(root)
    assert.equal(refreshed.missing, 1)
    assert.equal(refreshed.added, 0)

    // Recreating the directory clears the mark on the next light scan.
    await fs.mkdir(lib, { recursive: true })
    await h.service.scanWorkspaceLightly()
    const recovered = (await h.service.snapshot()).objects.find((entry) => entry.id === object.id)
    assert.equal(recovered?.missing, false)
  } finally {
    await h?.cleanup()
    await fs.rm(root, { recursive: true, force: true })
  }
})
