/**
 * git wrapper tests: credential injection (http.extraheader), bundles,
 * shallow fetch, and both force-with-lease outcomes (OPERATIONS.md §4.1).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  archiveTar,
  bundleListHeads,
  catFileExists,
  commitDeterministic,
  credentialConfig,
  fetchBundle,
  fetchRef,
  initBare,
  isShallow,
  lsRemoteRef,
  pushRef,
  remoteAdd,
  revParse,
  sanitize
} from '../relay/git.mjs'
import { classifyError } from '../relay/log.mjs'
import {
  commitAll,
  fileUrl,
  gitOk,
  initBareRepo,
  initRepo,
  refOfBare,
  rm,
  seedRemote,
  tempDir,
  writeFiles
} from './helpers.mjs'

test('credentialConfig injects HTTP Basic auth without putting the token in the URL', () => {
  const args = credentialConfig('https://github.com/owner/repo.git', 'ghp_token123')
  assert.equal(args.length, 2)
  assert.equal(args[0], '-c')
  const prefix = 'http.extraheader=Authorization: Basic '
  assert.ok(args[1].startsWith(prefix))
  const decoded = Buffer.from(args[1].slice(prefix.length), 'base64').toString('utf8')
  assert.equal(decoded, 'x-access-token:ghp_token123')
  assert.equal(args.join(' ').includes('github.com'), false, 'the URL stays canonical/clean')

  assert.deepEqual(credentialConfig('https://github.com/owner/repo.git', null), [])
  assert.deepEqual(credentialConfig('file:///tmp/repo.git', 'ghp_token123'), [])
  assert.deepEqual(credentialConfig('https://github.com/owner/repo.git', ''), [])
})

test('sanitize scrubs URL userinfo and Authorization values from git output', () => {
  const text = [
    "fatal: Authentication failed for 'https://x-access-token:ghp_leak@github.com/o/r.git/'",
    'Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hwX2xlYWs='
  ].join('\n')
  const cleaned = sanitize(text)
  assert.equal(cleaned.includes('ghp_leak'), false)
  assert.equal(cleaned.includes('eC1hY2Nlc3MtdG9rZW46Z2hwX2xlYWs='), false)
  assert.match(cleaned, /\[redacted\]/)
})

test('lsRemoteRef reads a branch and distinguishes empty repositories', async () => {
  const root = tempDir('yic-git-')
  try {
    const seed = seedRemote(root)
    assert.equal(await lsRemoteRef(seed.url, 'refs/heads/main'), seed.sha)
    assert.equal(await lsRemoteRef(seed.url, 'refs/heads/nope'), null)
    const emptyBare = path.join(root, 'empty.git')
    initBareRepo(emptyBare)
    assert.equal(await lsRemoteRef(fileUrl(emptyBare), 'refs/heads/main'), null)
  } finally {
    rm(root)
  }
})

test('bundle create/fetch + --force-with-lease push succeeds on a fast-forward', async () => {
  const root = tempDir('yic-git-')
  try {
    const seed = seedRemote(root)
    writeFiles(seed.work, { 'b.txt': 'B' })
    const tip = commitAll(seed.work, 'B')
    const bundlePath = path.join(root, 'inc.bundle')
    gitOk(seed.work, ['bundle', 'create', bundlePath, `${seed.sha}..main`])
    const heads = await bundleListHeads(bundlePath)
    assert.deepEqual(heads.map((head) => head.ref), ['refs/heads/main'])
    assert.equal(heads[0].sha, tip)

    const work = path.join(root, 'work.git')
    await initBare(work)
    await remoteAdd(work, 'origin', seed.url)
    await fetchRef(work, 'origin', '+refs/heads/main:refs/remotes/origin/main', { depth: 2 })
    assert.equal(await catFileExists(work, seed.sha), true)
    await fetchBundle(work, bundlePath, 'refs/heads/main', 'refs/yic/push')
    assert.equal(await revParse(work, 'refs/yic/push'), tip)

    await pushRef(work, 'origin', 'refs/yic/push', 'refs/heads/main', { leaseBase: seed.sha })
    assert.equal(refOfBare(seed.bare), tip)
  } finally {
    rm(root)
  }
})

test('--force-with-lease fails with non_fast_forward when the remote moved first', async () => {
  const root = tempDir('yic-git-')
  try {
    const seed = seedRemote(root)
    writeFiles(seed.work, { 'b.txt': 'B' })
    const localTip = commitAll(seed.work, 'B')
    const bundlePath = path.join(root, 'inc.bundle')
    gitOk(seed.work, ['bundle', 'create', bundlePath, `${seed.sha}..main`])

    // Relay prepares its push off base A...
    const work = path.join(root, 'work.git')
    await initBare(work)
    await remoteAdd(work, 'origin', seed.url)
    await fetchRef(work, 'origin', '+refs/heads/main:refs/remotes/origin/main', { depth: 2 })
    await fetchBundle(work, bundlePath, 'refs/heads/main', 'refs/yic/push')
    assert.equal(await revParse(work, 'refs/yic/push'), localTip)

    // ...meanwhile another writer advances the remote with a different commit.
    const other = path.join(root, 'other')
    initRepo(other)
    gitOk(other, ['fetch', '-q', seed.url, '+refs/heads/main:refs/remotes/origin/main'])
    gitOk(other, ['checkout', '-q', '-B', 'main', 'refs/remotes/origin/main'])
    writeFiles(other, { 'other.txt': 'other writer' })
    const remoteTip = commitAll(other, 'other writer')
    gitOk(other, ['push', '-q', seed.url, 'main:main'])
    assert.equal(refOfBare(seed.bare), remoteTip)
    assert.notEqual(remoteTip, localTip)

    let failure = null
    try {
      await pushRef(work, 'origin', 'refs/yic/push', 'refs/heads/main', { leaseBase: seed.sha })
    } catch (error) {
      failure = error
    }
    assert.ok(failure, 'stale lease push must fail')
    assert.equal(classifyError(failure), 'non_fast_forward')
    assert.match(String(failure.stderr), /stale info|rejected/i)
    assert.equal(refOfBare(seed.bare), remoteTip, 'the remote must keep the other writer’s commit')
  } finally {
    rm(root)
  }
})

test('plain push rejects a diverged remote as non_fast_forward', async () => {
  const root = tempDir('yic-git-')
  try {
    const seed = seedRemote(root)
    writeFiles(seed.work, { 'local.txt': 'local' })
    const localTip = commitAll(seed.work, 'local')
    const bundlePath = path.join(root, 'inc.bundle')
    gitOk(seed.work, ['bundle', 'create', bundlePath, `${seed.sha}..main`])

    const work = path.join(root, 'work.git')
    await initBare(work)
    await remoteAdd(work, 'origin', seed.url)
    await fetchRef(work, 'origin', '+refs/heads/main:refs/remotes/origin/main')
    await fetchBundle(work, bundlePath, 'refs/heads/main', 'refs/yic/push')

    // Remote advances divergently (different file), relay did not fetch it.
    const otherWork = path.join(root, 'other')
    initRepo(otherWork)
    gitOk(otherWork, ['fetch', '-q', seed.url, '+refs/heads/main:refs/remotes/origin/main'])
    gitOk(otherWork, ['checkout', '-q', '-B', 'main', 'refs/remotes/origin/main'])
    writeFiles(otherWork, { 'remote.txt': 'remote' })
    commitAll(otherWork, 'remote')
    gitOk(otherWork, ['push', '-q', seed.url, 'main:main'])
    assert.notEqual(refOfBare(seed.bare), localTip)

    let failure = null
    try {
      await pushRef(work, 'origin', 'refs/yic/push', 'refs/heads/main', {})
    } catch (error) {
      failure = error
    }
    assert.ok(failure, 'non-fast-forward push must fail')
    assert.equal(classifyError(failure), 'non_fast_forward')
  } finally {
    rm(root)
  }
})

test('depth=1 fetch can miss the base; --unshallow then recovers it', async () => {
  const root = tempDir('yic-git-')
  try {
    const seed = seedRemote(root)
    writeFiles(seed.work, { 'b.txt': 'B' })
    const bTip = commitAll(seed.work, 'B')
    const bundlePath = path.join(root, 'inc.bundle')
    // Bundle of base..B must be created while A is still B's parent.
    gitOk(seed.work, ['bundle', 'create', bundlePath, `${seed.sha}..main`])
    gitOk(seed.work, ['push', '-q', 'origin', 'main:main'])
    // The remote then moves on to C, so a depth=1 fetch sees only C.
    writeFiles(seed.work, { 'c.txt': 'C' })
    const cTip = commitAll(seed.work, 'C')
    gitOk(seed.work, ['push', '-q', 'origin', 'main:main'])

    const work = path.join(root, 'work.git')
    await initBare(work)
    await remoteAdd(work, 'origin', seed.url)
    await fetchRef(work, 'origin', '+refs/heads/main:refs/remotes/origin/main', { depth: 1 })
    assert.equal(await isShallow(work), true)
    assert.equal(await catFileExists(work, cTip), true)
    assert.equal(await catFileExists(work, seed.sha), false, 'depth=1 must not contain the older base')
    assert.equal(await catFileExists(work, bTip), false)

    let bundleFailure = null
    try {
      await fetchBundle(work, bundlePath, 'refs/heads/main', 'refs/yic/push')
    } catch (error) {
      bundleFailure = error
    }
    assert.ok(bundleFailure, 'bundle needing a missing prerequisite must fail')
    assert.match(String(bundleFailure.stderr), /prerequisite/i)

    await fetchRef(work, 'origin', '+refs/heads/main:refs/remotes/origin/main', { unshallow: true })
    assert.equal(await isShallow(work), false)
    assert.equal(await catFileExists(work, seed.sha), true)
    await fetchBundle(work, bundlePath, 'refs/heads/main', 'refs/yic/push')
    assert.equal(await revParse(work, 'refs/yic/push'), bTip)
  } finally {
    rm(root)
  }
})

test('commitDeterministic yields the same sha for the same inputs and no current time', async () => {
  const root = tempDir('yic-git-')
  try {
    const author = { name: 'Big Hub', email: 'yichuan@example.com' }
    const date = '2026-01-01T00:00:00.000Z'
    const shas = []
    for (const name of ['a', 'b']) {
      const repo = initRepo(path.join(root, name))
      writeFiles(repo, { 'index.html': '<html/>' })
      gitOk(repo, ['add', '-A'])
      await commitDeterministic(repo, 'snapshot', { author, date })
      shas.push(await revParse(repo, 'HEAD'))
      const show = gitOk(repo, ['show', '-s', '--format=%an|%ae|%at|%cn|%ce|%ct|%s'])
      assert.match(show, /Big Hub\|yichuan@example\.com\|/)
      assert.match(show, /yichuan@example\.com\|[\d]+\|Big Hub\|yichuan@example\.com\|/)
      // 2026-01-01T00:00:00Z
      assert.match(show, /\|1767225600\|/)
    }
    assert.equal(shas[0], shas[1])
  } finally {
    rm(root)
  }
})

test('archiveTar works in a bare clone (export relies on it)', async () => {
  const root = tempDir('yic-git-')
  try {
    const seed = seedRemote(root, 'target.git', { 'README.md': 'hello export\n' })
    const work = path.join(root, 'work.git')
    await initBare(work)
    await remoteAdd(work, 'origin', seed.url)
    await fetchRef(work, 'origin', '+refs/heads/main:refs/remotes/origin/main')
    const tarPath = path.join(root, 'files.tar')
    await archiveTar(work, 'refs/remotes/origin/main', tarPath)
    assert.ok(fs.statSync(tarPath).size > 0)
  } finally {
    rm(root)
  }
})
