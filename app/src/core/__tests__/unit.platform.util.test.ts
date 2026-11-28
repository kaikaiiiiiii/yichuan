/**
 * Platform unit tests: ids / json / logger / sha256 / exec / archive / git.
 * These are the boring, load-bearing parts — a bug here breaks everything.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { createArchiveTool } from '../util/archive'
import { fixedClock } from '../util/clock'
import { createCommandRunner } from '../util/exec'
import { createGit } from '../util/git'
import { isValidObjectId, isValidTxnId, newObjectId, newTxnId, txnIdTime } from '../util/ids'
import { ensureDir, readJson, readJsonStrict, writeJsonAtomic } from '../util/json'
import { createLogger } from '../util/logger'
import { sha256Buffer, sha256File, sha256String } from '../util/sha256'
import { YichuanError } from '../errors'

async function tempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
}

// ---------------------------------------------------------------------------
// ids
// ---------------------------------------------------------------------------

test('ids: txn id format, UTC stamp, sortability and validation', () => {
  const id = newTxnId(Date.UTC(2026, 10, 19, 14, 55, 0))
  assert.match(id, /^20261119T145500-[0-9a-f]{6}$/)
  assert.equal(isValidTxnId(id), true)
  assert.equal(isValidTxnId('20261119T145500-ABCDEF'), false)
  assert.equal(isValidTxnId('nope'), false)
  assert.equal(isValidTxnId('2026119T145500-a3f9c1'), false)

  const early = newTxnId(Date.UTC(2026, 0, 1, 0, 0, 0))
  const late = newTxnId(Date.UTC(2026, 0, 1, 0, 0, 1))
  assert.ok(early < late, 'txn ids sort by time')
  assert.equal(txnIdTime(id), Date.UTC(2026, 10, 19, 14, 55, 0))
  assert.equal(txnIdTime('bad'), null)
})

test('ids: object ids are unique and well formed', () => {
  const seen = new Set<string>()
  for (let index = 0; index < 500; index += 1) {
    const id = newObjectId()
    assert.match(id, /^obj_[0-9a-z]+_[0-9a-f]{6}$/)
    assert.equal(isValidObjectId(id), true)
    seen.add(id)
  }
  assert.equal(seen.size, 500)
})

// ---------------------------------------------------------------------------
// json persistence
// ---------------------------------------------------------------------------

test('json: atomic write/read, mkdir -p, missing fallback, corrupt backup', async () => {
  const dir = await tempDir('bh-json')
  const file = path.join(dir, 'nested', 'deep', 'data.json')
  await writeJsonAtomic(file, { hello: 'world' })
  assert.deepEqual(await readJson(file, { hello: 'none' }), { hello: 'world' })
  assert.deepEqual(await readJsonStrict(file), { hello: 'world' })
  // No temp files left behind.
  const leftovers = (await fs.readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])

  // Missing file → fallback / null.
  const missing = path.join(dir, 'missing.json')
  assert.deepEqual(await readJson(missing, { fallback: true }), { fallback: true })
  assert.equal(await readJsonStrict(missing), null)

  // Corrupt file → fallback / null + `.bad` backup.
  const corrupt = path.join(dir, 'corrupt.json')
  await fs.writeFile(corrupt, '{ not json', 'utf8')
  assert.deepEqual(await readJson(corrupt, 'fallback'), 'fallback')
  assert.equal(await readJsonStrict(corrupt), null)
  const bad = await fs.readFile(`${corrupt}.bad`, 'utf8')
  assert.equal(bad, '{ not json')

  await ensureDir(path.join(dir, 'some', 'dir'))
  const stat = await fs.stat(path.join(dir, 'some', 'dir'))
  assert.equal(stat.isDirectory(), true)
})

// ---------------------------------------------------------------------------
// logger
// ---------------------------------------------------------------------------

test('logger: JSONL append, ring trim, recent() newest-last', async () => {
  const dir = await tempDir('bh-log')
  const file = path.join(dir, 'logs', 'app.jsonl')
  const clock = fixedClock(1_700_000_000_000)
  const logger = createLogger({ file, clock, maxLines: 20 })
  for (let index = 0; index < 60; index += 1) {
    logger.info('test', `line ${index}`, { index })
  }
  // The writer is fire-and-forget by design (logging must never block). Poll
  // until the last record lands; a fixed delay is flaky when the whole suite
  // runs in parallel on a busy Windows box.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    try {
      const text = await fs.readFile(file, 'utf8')
      if (text.includes('"message":"line 59"')) break
    } catch {
      // file not created yet
    }
  }

  const lines = (await fs.readFile(file, 'utf8')).split('\n').filter((line) => line.length > 0)
  assert.ok(lines.length <= 20, `trimmed to <=20 lines, got ${lines.length}`)
  assert.ok(lines.length >= 10, 'kept roughly half of the ring')
  const parsed = JSON.parse(lines[lines.length - 1] ?? '{}') as { message: string }
  assert.equal(parsed.message, 'line 59')

  const recent = logger.recent(5)
  assert.equal(recent.length, 5)
  assert.equal(recent[recent.length - 1]?.message, 'line 59')
  assert.equal(logger.recent()[0]?.at, 1_700_000_000_000)
  assert.equal(logger.file, file)
})

test('json: 300 concurrent writes to the same file serialise without EPERM', async () => {
  const dir = await tempDir('bh-json-concurrent')
  const file = path.join(dir, 'tasks.json')
  // Regression for the Windows e2e failure: concurrent rename() onto the same
  // target used to fail with EPERM. Per-path serialisation + retry must make
  // this deterministic.
  let errors = 0
  await Promise.all(
    Array.from({ length: 300 }, async (_, index) => {
      try {
        await writeJsonAtomic(file, { index, payload: 'x'.repeat(64) })
      } catch {
        errors += 1
      }
    })
  )
  assert.equal(errors, 0)
  const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as { index: number }
  assert.ok(Number.isInteger(parsed.index) && parsed.index >= 0 && parsed.index < 300)
  const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])

  // Different targets must not block each other's queue.
  const files = ['a.json', 'b.json', 'c.json'].map((name) => path.join(dir, 'parallel', name))
  await Promise.all(files.map(async (target, index) => writeJsonAtomic(target, { index })))
  for (const [index, target] of files.entries()) {
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { index })
  }
})

test('logger: write failures are swallowed (file path is a directory)', async () => {
  const dir = await tempDir('bh-log-fail')
  const file = path.join(dir, 'app.jsonl')
  await fs.mkdir(file) // a directory where the log file should be
  const logger = createLogger({ file, clock: fixedClock(1), maxLines: 10 })
  logger.error('test', 'this must not throw')
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(logger.recent().length, 1)
})

test('logger: resumes ring from an existing file on restart', async () => {
  const dir = await tempDir('bh-log-resume')
  const file = path.join(dir, 'app.jsonl')
  await fs.writeFile(
    file,
    `${JSON.stringify({ at: 1, level: 'info', category: 'old', message: 'previous run' })}\n`,
    'utf8'
  )
  const logger = createLogger({ file, clock: fixedClock(2), maxLines: 20 })
  logger.info('new', 'after restart')
  await new Promise((resolve) => setTimeout(resolve, 100))
  const recent = logger.recent()
  assert.equal(recent[0]?.message, 'previous run')
  assert.equal(recent[recent.length - 1]?.message, 'after restart')
})

// ---------------------------------------------------------------------------
// sha256
// ---------------------------------------------------------------------------

test('sha256: string/buffer/file of "abc"', async () => {
  const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  assert.equal(sha256String('abc'), expected)
  assert.equal(sha256Buffer(Buffer.from('abc')), expected)
  const dir = await tempDir('bh-sha')
  const file = path.join(dir, 'abc.txt')
  await fs.writeFile(file, 'abc', 'utf8')
  assert.equal(await sha256File(file), expected)
})

// ---------------------------------------------------------------------------
// exec
// ---------------------------------------------------------------------------

test('exec: stdout/stderr capture, non-zero exits do not throw', async () => {
  const runner = createCommandRunner({ defaultTimeoutMs: 10_000 })
  const ok = await runner.run(process.execPath, ['-e', 'process.stdout.write("hi"); process.stderr.write("err")'])
  assert.equal(ok.code, 0)
  assert.equal(ok.stdout, 'hi')
  assert.equal(ok.stderr, 'err')

  const failed = await runner.run(process.execPath, ['-e', 'process.exit(3)'])
  assert.equal(failed.code, 3)

  const viaStdin = await runner.run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'ping' })
  assert.equal(viaStdin.code, 0)
  assert.equal(viaStdin.stdout, 'ping')

  const missing = await runner.run('definitely-not-a-real-executable-xyz', [])
  assert.equal(missing.code, -1)
  assert.ok(missing.stderr.length > 0)
})

test('exec: timeout resolves with code -1 and which() resolves paths', async () => {
  const runner = createCommandRunner({ defaultTimeoutMs: 250 })
  const started = Date.now()
  const timedOut = await runner.run(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'])
  assert.equal(timedOut.code, -1)
  assert.match(timedOut.stderr, /timeout/i)
  assert.ok(Date.now() - started < 10_000)

  const nodePath = await runner.which('node')
  assert.ok(nodePath !== null && nodePath.length > 0)
  assert.equal(await runner.which('definitely-not-a-real-executable-xyz'), null)
})

// ---------------------------------------------------------------------------
// archive (system tar)
// ---------------------------------------------------------------------------

test('archive: pack / list / extract round trip', async () => {
  const dir = await tempDir('bh-tar')
  const src = path.join(dir, 'src')
  await ensureDir(path.join(src, 'sub'))
  await fs.writeFile(path.join(src, 'a.txt'), 'alpha', 'utf8')
  await fs.writeFile(path.join(src, 'sub', 'b.txt'), 'beta', 'utf8')
  const archive = path.join(dir, 'pkg.tar')
  const runner = createCommandRunner()
  const tool = createArchiveTool(runner)

  await tool.pack(src, archive)
  const entries = await tool.list(archive)
  assert.ok(entries.some((entry) => entry.endsWith('a.txt')), `entries: ${entries.join(',')}`)
  assert.ok(entries.some((entry) => entry.endsWith('b.txt')))

  const dest = path.join(dir, 'dest')
  await tool.extract(archive, dest)
  assert.equal(await fs.readFile(path.join(dest, 'a.txt'), 'utf8'), 'alpha')
  assert.equal(await fs.readFile(path.join(dest, 'sub', 'b.txt'), 'utf8'), 'beta')

  await assert.rejects(() => tool.list(path.join(dir, 'does-not-exist.tar')), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'local_git')
    return true
  })
})

// ---------------------------------------------------------------------------
// git wrapper
// ---------------------------------------------------------------------------

async function gitCommit(runner: ReturnType<typeof createCommandRunner>, cwd: string, message: string): Promise<void> {
  const result = await runner.run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', '-A'], { cwd })
  assert.equal(result.code, 0, result.stderr)
  const commit = await runner.run(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', message],
    { cwd }
  )
  assert.equal(commit.code, 0, commit.stderr)
}

test('git: isRepo / branches / head / remotes / revListCount', async () => {
  const dir = await tempDir('bh-git')
  const repo = path.join(dir, 'repo')
  const runner = createCommandRunner()
  const git = createGit(runner)

  assert.equal(await git.isRepo(repo), false)
  await git.init(repo)
  assert.equal(await git.isRepo(repo), true)
  assert.equal(await git.headSha(repo), null)

  await fs.writeFile(path.join(repo, 'file.txt'), 'one', 'utf8')
  await gitCommit(runner, repo, 'one')
  const head = await git.headSha(repo)
  assert.ok(head !== null && /^[0-9a-f]{40}$/u.test(head))
  const branch = await git.currentBranch(repo)
  assert.ok(branch !== null)
  assert.equal(await git.revParse(repo, 'HEAD'), head)
  assert.equal(await git.revParse(repo, 'nope'), null)
  assert.equal(await git.catFileExists(repo, 'HEAD'), true)
  assert.equal(await git.catFileExists(repo, 'deadbeef'), false)

  await fs.writeFile(path.join(repo, 'file.txt'), 'two', 'utf8')
  await gitCommit(runner, repo, 'two')
  assert.equal(await git.revListCount(repo, 'HEAD~1..HEAD'), 1)
  assert.equal(await git.revListCount(repo, 'HEAD'), 2)
  const branches = await git.branches(repo)
  assert.equal(branches.length, 1)
  assert.equal(branches[0]?.current, true)

  await git.addRemote(repo, 'origin', 'https://github.com/acme/widgets.git')
  await git.addRemote(repo, 'origin', 'https://github.com/acme/widgets2.git')
  assert.equal(await git.remoteUrl(repo), 'https://github.com/acme/widgets2.git')
  assert.equal(await git.remoteUrl(repo, 'nope'), null)
  assert.deepEqual(
    (await git.remotes(repo)).map((remote) => remote.name),
    ['origin']
  )
})

test('git: bundleCreate / fetchBundle / fetchBundleIntoNewRepo / merge', async () => {
  const dir = await tempDir('bh-git-bundle')
  const runner = createCommandRunner()
  const git = createGit(runner)
  const a = path.join(dir, 'a')
  await git.init(a)
  const branch = (await git.currentBranch(a)) ?? 'master'
  await fs.writeFile(path.join(a, 'common.txt'), 'base', 'utf8')
  await gitCommit(runner, a, 'base')
  const baseSha = await git.headSha(a)
  assert.ok(baseSha !== null)

  // Full bundle → brand new repo with remote-tracking refs (D49).
  const fullBundle = path.join(dir, 'full.bundle')
  await git.bundleCreate(a, fullBundle, `refs/heads/${branch}`)
  const cloneDir = path.join(dir, 'clone')
  await git.fetchBundleIntoNewRepo(cloneDir, fullBundle)
  assert.equal(await git.isRepo(cloneDir), true)
  assert.equal(await git.revParse(cloneDir, `refs/remotes/origin/${branch}`), baseSha)

  // Range bundle into an existing repo.
  const b = path.join(dir, 'b')
  await git.fetchBundleIntoNewRepo(b, fullBundle)
  const bBranch = 'master'
  const checkout = await runner.run('git', ['checkout', '-q', '-B', bBranch, `refs/remotes/origin/${branch}`], { cwd: b })
  assert.equal(checkout.code, 0, checkout.stderr)
  assert.equal(await git.headSha(b), baseSha)

  await fs.writeFile(path.join(a, 'common.txt'), 'from-a', 'utf8')
  await gitCommit(runner, a, 'a-change')
  const newSha = await git.headSha(a)
  assert.ok(newSha !== null)
  const rangeBundle = path.join(dir, 'range.bundle')
  await git.bundleCreate(a, rangeBundle, `${baseSha}..refs/heads/${branch}`)
  await git.fetchBundle(b, rangeBundle, [`refs/heads/${branch}:refs/remotes/origin/${branch}`])
  assert.equal(await git.revParse(b, `refs/remotes/origin/${branch}`), newSha)
  assert.equal(await git.mergeBase(b, baseSha, newSha), baseSha)
  assert.equal(await git.isAncestor(b, baseSha, newSha), true)

  // Merge: fast-forward from the fetched ref.
  const ff = await git.merge(b, `origin/${branch}`)
  assert.equal(ff.code, 0, ff.stderr)
  assert.equal(await git.headSha(b), newSha)

  // Divergent change → git merge reports a conflict (raw outcome, no throw).
  const c = path.join(dir, 'c')
  await git.fetchBundleIntoNewRepo(c, fullBundle)
  const cCheckout = await runner.run('git', ['checkout', '-q', '-B', 'master', `refs/remotes/origin/${branch}`], { cwd: c })
  assert.equal(cCheckout.code, 0, cCheckout.stderr)
  await fs.writeFile(path.join(c, 'common.txt'), 'from-c', 'utf8')
  await gitCommit(runner, c, 'c-change')
  await git.fetchBundle(c, rangeBundle, [`refs/heads/${branch}:refs/remotes/origin/${branch}`])
  const merge = await git.merge(c, `origin/${branch}`)
  assert.equal(merge.code, 1)
  assert.match(`${merge.stdout}${merge.stderr}`, /CONFLICT|Merge conflict/iu)

  await assert.rejects(() => git.bundleCreate(a, path.join(dir, 'nope.bundle'), 'not-a-rev'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'local_git')
    return true
  })
  await assert.rejects(() => git.fetchBundle(b, path.join(dir, 'missing.bundle'), []), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'local_git')
    return true
  })
  assert.equal(await git.lsRemote('not-a-url'), null)
})

test('archive: an explicitly empty entry list produces a valid empty tar', async () => {
  const dir = await tempDir('bh-tar-empty')
  const src = path.join(dir, 'src')
  await ensureDir(path.join(src, '.git'))
  await fs.writeFile(path.join(src, '.git', 'secret'), 'must not leak', 'utf8')
  await fs.writeFile(path.join(src, '.yic'), 'must not leak either', 'utf8')
  const archive = path.join(dir, 'empty.tar')
  const tool = createArchiveTool(createCommandRunner())

  await tool.pack(src, archive, [])
  const entries = await tool.list(archive)
  assert.deepEqual(entries, [])
  const dest = path.join(dir, 'dest')
  await tool.extract(archive, dest)
  assert.deepEqual(await fs.readdir(dest), [])
})
