/**
 * D81 batch operations: a multi-selection is only a loop over the existing
 * single-object operations. Ineligible items must still leave a visible
 * `skipped` task record with the reason.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'
import { createE2eHarness } from '../testing/harness'
import { writePublishFile } from '../objects/publishFile'

test('e2e batch: sync queues eligible repos and records skipped objects', { timeout: 60_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('batch-sync')
    await h.gitIn(repo.dir, ['fetch', '-q', repo.bare, 'main:refs/remotes/origin/main'])
    await h.gitIn(repo.dir, ['branch', '--set-upstream-to=origin/main', 'main'])
    await h.makeCommit(repo, 'batch sync local change')
    const repoObject = await h.service.addDirectory({ path: repo.dir })

    const plain = path.join(h.root, 'batch-plain')
    await fs.mkdir(plain, { recursive: true })
    await fs.writeFile(path.join(plain, 'index.html'), 'plain\n', 'utf8')
    const plainObject = await h.service.addDirectory({ path: plain })

    const result = await h.service.batchSyncObjects([repoObject.id, plainObject.id], false)
    assert.equal(result.items.length, 2)
    const repoItem = result.items.find((item) => item.key === repoObject.id)
    const plainItem = result.items.find((item) => item.key === plainObject.id)
    assert.equal(repoItem?.state, 'queued')
    assert.equal(plainItem?.state, 'skipped')
    assert.match(plainItem?.reason ?? '', /不是 git 仓库/u)

    const queuedTasks = result.items.flatMap((item) => item.taskIds)
    for (const id of queuedTasks) {
      const task = await h.waitForTask(id)
      assert.equal(task.state, 'done')
      assert.ok(task.batchId)
    }

    const snapshot = await h.service.snapshot()
    const skipped = snapshot.tasks.filter((task) => task.state === 'skipped')
    assert.equal(skipped.length, 1)
    assert.match(skipped[0]?.progress.note ?? '', /跳过：不是 git 仓库/u)
  } finally {
    await h.cleanup()
  }
})

test('e2e batch: publish applies the existing publish target and records batch metadata', { timeout: 90_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const target = await h.makeLocalRepo('batch-publish')
    const dir = path.join(h.root, 'batch-publish-dir')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'index.html'), 'published by batch\n', 'utf8')
    await writePublishFile(dir, {
      remote: target.url,
      branch: 'main'
    })
    const object = await h.service.addDirectory({ path: dir })
    const accountId = (await h.service.snapshot()).github.accounts[0]?.id
    assert.ok(accountId)

    const result = await h.service.batchPublishObjects([object.id], { accountId, branch: 'main' })
    assert.equal(result.items[0]?.state, 'queued')
    const taskId = result.items[0]?.taskIds[0]
    assert.ok(taskId)
    const task = await h.waitForTask(taskId)
    assert.equal(task.state, 'done')
    assert.equal(task.accountId, accountId)
    assert.equal(task.batchId, result.batchId)
    assert.equal(task.options.mode, 'overlay')

    // A plain directory whose derived target repo already exists is skipped
    // instead of being turned into a publish directory.
    const plain = path.join(h.root, target.name)
    await fs.mkdir(plain, { recursive: true })
    await fs.writeFile(path.join(plain, 'index.html'), 'plain\n', 'utf8')
    const plainObject = await h.service.addDirectory({ path: plain })
    const existing = await h.service.batchPublishObjects([plainObject.id], { accountId, branch: 'main' })
    assert.equal(existing.items[0]?.state, 'skipped')
    assert.match(existing.items[0]?.reason ?? '', /已存在/u)
    const skipped = (await h.service.snapshot()).tasks.filter((entry) => entry.state === 'skipped')
    assert.ok(skipped.some((entry) => entry.kind === 'snapshot' && entry.objectName === target.name))
  } finally {
    await h.cleanup()
  }
})

test('e2e batch: clone/download skip existing destination directories', { timeout: 30_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('batch-existing')
    const root = path.join(h.root, 'batch-download-root')
    await fs.mkdir(path.join(root, repo.name), { recursive: true })

    const clone = await h.service.batchCloneRepos(
      [{ owner: repo.owner, name: repo.name, defaultBranch: 'main' }],
      root
    )
    assert.equal(clone.items[0]?.state, 'skipped')
    assert.match(clone.items[0]?.reason ?? '', /已有同名目录/u)

    const download = await h.service.batchDownloadRepos(
      [{ owner: repo.owner, name: repo.name, defaultBranch: 'main' }],
      root,
      'gh-pages'
    )
    assert.equal(download.items[0]?.state, 'skipped')
    const snapshot = await h.service.snapshot()
    const skipped = snapshot.tasks.filter((task) => task.state === 'skipped')
    assert.equal(skipped.length, 2)
    assert.ok(skipped.every((task) => task.batchId !== undefined))
    const downloadTask = skipped.find((task) => task.kind === 'export')
    assert.equal(downloadTask?.target?.ref, 'refs/heads/gh-pages')
  } finally {
    await h.cleanup()
  }
})
