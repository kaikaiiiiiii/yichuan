/**
 * E2E · snapshot publish (DESIGN §5.4, F18–F20).
 *
 * A plain directory (no git) is published to a target branch by the relay: it
 * builds a commit from the packed file tree and pushes it. Repeating the same
 * publish must not create a second commit (deterministic snapshot, OPERATIONS.md §4.3),
 * so both tasks report the same targetSha.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { bareRef, bareTreeFiles, createE2eHarness } from '../testing/harness'
import { writePublishFile } from '../objects/publishFile'

test('e2e publish: snapshot mirrors a plain directory to gh-pages deterministically', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const target = await h.makeLocalRepo('target-3')
    // The bare repo exists with a `main` branch; `gh-pages` is created by the relay.
    assert.equal(await bareRef(target.bare, 'refs/heads/gh-pages'), null)

    const siteDir = path.join(h.root, 'site')
    await fs.mkdir(path.join(siteDir, 'assets'), { recursive: true })
    await fs.mkdir(path.join(siteDir, 'css'), { recursive: true })
    await fs.writeFile(path.join(siteDir, 'index.html'), '<!doctype html><h1>Yichuan</h1>\n', 'utf8')
    await fs.writeFile(path.join(siteDir, 'assets', 'app.js'), 'console.log("yichuan")\n', 'utf8')
    await fs.writeFile(path.join(siteDir, 'css', 'style.css'), 'body { margin: 0 }\n', 'utf8')

    const object = await h.service.addDir({ path: siteDir, owner: 'tester', repo: 'target-3', ref: 'refs/heads/gh-pages' })
    assert.equal(object.kind, 'dir')
    assert.equal(object.target?.owner, 'tester')
    assert.equal(object.target?.repo, 'target-3')
    assert.equal(object.target?.ref, 'refs/heads/gh-pages')

    // --- first publish ----------------------------------------------------
    const task = await h.service.createTask({ kind: 'snapshot', objectId: object.id, mode: 'mirror' })
    const final = await h.waitForTask(task.id)
    assert.equal(final.state, 'done', `snapshot failed: ${JSON.stringify(final.error)} note=${final.progress.note ?? ''}`)
    assert.equal(final.runConclusion, 'success')
    assert.ok(final.targetSha, 'snapshot task did not record targetSha')

    const publishedSha = await bareRef(target.bare, 'refs/heads/gh-pages')
    assert.ok(publishedSha, 'relay did not create refs/heads/gh-pages')
    assert.equal(publishedSha, final.targetSha)

    // The published tree is exactly the directory content.
    const files = await bareTreeFiles(target.bare, 'refs/heads/gh-pages')
    assert.deepEqual([...files.keys()].sort(), ['assets/app.js', 'css/style.css', 'index.html'])
    assert.equal(files.get('index.html'), '<!doctype html><h1>Yichuan</h1>\n')
    assert.equal(files.get('assets/app.js'), 'console.log("yichuan")\n')
    assert.equal(files.get('css/style.css'), 'body { margin: 0 }\n')

    // Uplink package consumed by the relay and removed from OD (D50).
    const inPath = `in/${task.id}.tar`
    assert.equal(h.fakeGraph.state.files.has(inPath), false)
    assert.ok(h.fakeGraph.deleted.includes(inPath), `expected DELETE ${inPath}; deleted=${h.fakeGraph.deleted.join(',')}`)

    // Bases now point at the published commit (next publish starts from it).
    const objects = await h.service.listObjects()
    const updated = objects.find((candidate) => candidate.id === object.id)
    assert.ok(updated)
    assert.equal(updated.bases['refs/heads/gh-pages'], publishedSha)

    // --- second publish of identical content -----------------------------
    const second = await h.service.createTask({ kind: 'snapshot', objectId: object.id, mode: 'mirror' })
    const secondFinal = await h.waitForTask(second.id)
    assert.equal(
      secondFinal.state,
      'done',
      `second snapshot failed: ${JSON.stringify(secondFinal.error)} note=${secondFinal.progress.note ?? ''}`
    )
    assert.equal(secondFinal.targetSha, final.targetSha, 'identical snapshot must not create a new commit')
    assert.equal(await bareRef(target.bare, 'refs/heads/gh-pages'), publishedSha)
  } finally {
    await h.cleanup()
  }
})

test('e2e publish: overlay keeps existing files and adds the snapshot files', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const target = await h.makeLocalRepo('target-5')
    const siteDir = path.join(h.root, 'site-overlay')
    await fs.mkdir(siteDir, { recursive: true })
    await fs.writeFile(path.join(siteDir, 'home.html'), 'home v1\n', 'utf8')

    const object = await h.service.addDir({ path: siteDir, owner: 'tester', repo: 'target-5', ref: 'refs/heads/gh-pages' })
    const first = await h.service.createTask({ kind: 'snapshot', objectId: object.id, mode: 'overlay' })
    const firstFinal = await h.waitForTask(first.id)
    assert.equal(firstFinal.state, 'done', `first overlay failed: ${JSON.stringify(firstFinal.error)}`)
    const firstTree = await bareTreeFiles(target.bare, 'refs/heads/gh-pages')
    assert.deepEqual([...firstTree.keys()], ['home.html'])

    // Overlay a second time with an extra file: the old file must survive.
    await fs.writeFile(path.join(siteDir, 'extra.html'), 'extra\n', 'utf8')
    const second = await h.service.createTask({ kind: 'snapshot', objectId: object.id, mode: 'overlay' })
    const secondFinal = await h.waitForTask(second.id)
    assert.equal(secondFinal.state, 'done', `second overlay failed: ${JSON.stringify(secondFinal.error)}`)
    assert.ok(secondFinal.targetSha)
    assert.notEqual(secondFinal.targetSha, firstFinal.targetSha)

    const tree = await bareTreeFiles(target.bare, 'refs/heads/gh-pages')
    assert.deepEqual([...tree.keys()].sort(), ['extra.html', 'home.html'])
    assert.equal(tree.get('home.html'), 'home v1\n')
    assert.equal(tree.get('extra.html'), 'extra\n')
  } finally {
    await h.cleanup()
  }
})

test('e2e metadata: deleting .git demotes the object; .yic/publish owns the target', { timeout: 60_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('demote-me')
    const object = await h.service.addRepo({ path: repo.dir })
    assert.equal(object.kind, 'repo')

    await fs.rm(path.join(repo.dir, '.git'), { recursive: true, force: true })
    await h.service.refresh()
    const afterDelete = (await h.service.snapshot()).objects.find((entry) => entry.id === object.id)
    assert.equal(afterDelete?.kind, 'dir')
    assert.equal(afterDelete?.badge, 'unknown')

    const publishDir = path.join(h.root, 'owned-target')
    await fs.mkdir(publishDir, { recursive: true })
    await writePublishFile(publishDir, { remote: 'https://github.com/tester/owned.git', branch: 'gh-pages' })
    const loaded = await h.service.addDirectory({ path: publishDir })
    assert.equal(loaded.kind, 'dir')
    assert.equal(loaded.target?.owner, 'tester')
    assert.equal(loaded.target?.repo, 'owned')
    assert.equal(loaded.target?.ref, 'refs/heads/gh-pages')
    assert.equal(loaded.name, 'owned-target')

    const probe = new DatabaseSync(h.paths.databaseFile, { readOnly: true })
    try {
      const row = probe.prepare('SELECT data FROM objects WHERE id = ?').get(loaded.id) as
        | { data?: string }
        | undefined
      assert.ok(row?.data)
      const storedObject = JSON.parse(row.data) as Record<string, unknown>
      // D105: basic attributes are cached in the index (kind/name/target/remote),
      // so a restart can render them without touching the directory.
      assert.equal(storedObject.kind, 'dir')
      assert.equal(storedObject.name, 'owned-target')
      assert.equal((storedObject.target as { ref?: string } | null)?.ref, 'refs/heads/gh-pages')
    } finally {
      probe.close()
    }
  } finally {
    await h.cleanup()
  }
})

test('e2e add directory: .git detection and local git initialization', { timeout: 60_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('detect-git')
    const plain = path.join(h.root, 'plain-folder')
    await fs.mkdir(plain, { recursive: true })
    await fs.writeFile(path.join(plain, 'index.html'), 'plain\n', 'utf8')

    const plainObject = await h.service.addDirectory({ path: plain })
    assert.equal(plainObject.kind, 'dir')
    assert.equal(plainObject.target, null)

    const repoObject = await h.service.addDirectory({ path: repo.dir })
    assert.equal(repoObject.kind, 'repo')

    const initialized = await h.service.initLocalGit(plainObject.id)
    assert.equal(initialized.kind, 'repo')
    assert.ok((await fs.stat(path.join(plain, '.git'))).isDirectory())
  } finally {
    await h.cleanup()
  }
})

test('e2e publish: a plain directory gets its target from the publish dialog', { timeout: 120_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const target = await h.makeLocalRepo('target-7')
    const site = path.join(h.root, 'publish-later')
    await fs.mkdir(site, { recursive: true })
    await fs.writeFile(path.join(site, 'index.html'), 'published later\n', 'utf8')

    const object = await h.service.addDirectory({ path: site })
    assert.equal(object.kind, 'dir')
    assert.equal(object.target, null)

    const published = await h.service.publishDirectory(object.id, {
      owner: 'tester',
      repo: 'target-7',
      ref: 'refs/heads/gh-pages',
      mode: 'mirror',
      createIfMissing: false
    })
    assert.equal(published.object.target?.repo, 'target-7')
    const final = await h.waitForTask(published.task.id)
    assert.equal(final.state, 'done', `publish later failed: ${JSON.stringify(final.error)}`)
    assert.ok(await bareRef(target.bare, 'refs/heads/gh-pages'))
  } finally {
    await h.cleanup()
  }
})
