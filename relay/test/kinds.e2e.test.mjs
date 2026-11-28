/**
 * End-to-end tests for the four transfer kinds, driven through the real entry
 * point (`node relay/relay/main.mjs`) with local bare repos as the target and a
 * local fake Graph as the AppFolder.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  GRAPH_TOKEN,
  addRemoteCommit,
  assertCleanStdout,
  buildTaskPackage,
  commitAll,
  createFakeGraph,
  fileUrl,
  git,
  gitOk,
  initBareRepo,
  makeKey,
  makeManifest,
  newTxn,
  readResultPackage,
  refOfBare,
  rm,
  runRelay,
  seal,
  seedRemote,
  sha256,
  tempDir,
  writeFiles
} from './helpers.mjs'
import { RELAY_VERSION } from '../relay/version.mjs'

function uplinkFixture({ root, graph, key, kind, target, base = null, depth = null, options = {}, author = null, payload }) {
  const txn = newTxn()
  const manifest = makeManifest({
    kind,
    txn,
    target,
    base,
    depth,
    author,
    options,
    credential: null,
    od: { token: seal(key, GRAPH_TOKEN), in: `in/${txn}.tar`, out: null },
    package: null
  })
  const inner = { ...manifest, package: null }
  const packageBuffer = buildTaskPackage(root, inner, payload)
  const task = {
    ...manifest,
    package: { name: `${txn}.tar`, size: packageBuffer.length, sha256: sha256(packageBuffer) }
  }
  graph.seed(`in/${txn}.tar`, packageBuffer)
  return { task, txn, packageBuffer }
}

function downlinkFixture({ key, kind, target, base = null, options = {}, credential = null }) {
  const txn = newTxn()
  return makeManifest({
    kind,
    txn,
    target,
    base,
    credential,
    options,
    od: { token: seal(key, GRAPH_TOKEN), in: null, out: `out/${txn}.tar` },
    package: null
  })
}

test('push: applies the bundle with a lease, advances the ref, writes nothing to OD', async (t) => {
  const root = tempDir('yic-e2e-push-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const seed = seedRemote(root)
  const base = seed.sha
  writeFiles(seed.work, { 'b.txt': 'B\n' })
  const tip = commitAll(seed.work, 'B')
  const bundlePath = path.join(root, 'inc.bundle')
  gitOk(seed.work, ['bundle', 'create', bundlePath, `${base}..main`])

  const { task, txn } = uplinkFixture({
    root,
    graph,
    key,
    kind: 'push',
    target: { url: seed.url, ref: 'refs/heads/main' },
    base,
    depth: 2,
    payload: { 'payload/bundle.bundle': fs.readFileSync(bundlePath) }
  })
  const result = await runRelay({ task, key, graphBase: graph.base })
  assert.equal(result.code, 0, `relay failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)

  assert.equal(refOfBare(seed.bare), tip, 'target ref must advance to the pushed commit')
  assert.equal(graph.exists(`out/${txn}.tar`), false, 'uplink must not write a result package')
  assert.equal(graph.requests.some((request) => String(request.path || '').startsWith('out/')), false)
  assert.equal(graph.exists(`in/${txn}.tar`), false, 'D50: the consumed task package must be removed')
  assertCleanStdout(assert, result.stdout, [key, GRAPH_TOKEN, task.od.token, seed.url])
})

test('push: depth hint that misses the base falls back to a full fetch (P7)', async (t) => {
  const root = tempDir('yic-e2e-push-depth-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  // base is the second commit; the bundle only carries the third commit, with
  // base as prerequisite. The remote is then advanced by another writer, so a
  // depth=1 fetch can only see the new tip and misses base entirely.
  const seed = seedRemote(root)
  writeFiles(seed.work, { 'b.txt': 'B\n' })
  commitAll(seed.work, 'B')
  gitOk(seed.work, ['push', '-q', 'origin', 'main:main'])
  const base = refOfBare(seed.bare)
  writeFiles(seed.work, { 'c.txt': 'C\n' })
  commitAll(seed.work, 'C')
  const bundlePath = path.join(root, 'inc.bundle')
  gitOk(seed.work, ['bundle', 'create', bundlePath, `${base}..main`])

  const other = path.join(root, 'other')
  fs.mkdirSync(other, { recursive: true })
  gitOk(other, ['init', '-q', '-b', 'main'])
  gitOk(other, ['fetch', '-q', seed.url, '+refs/heads/main:refs/remotes/origin/main'])
  gitOk(other, ['checkout', '-q', '-B', 'main', 'refs/remotes/origin/main'])
  writeFiles(other, { 'other.txt': 'other writer\n' })
  gitOk(other, ['add', '-A'])
  gitOk(other, ['commit', '-qm', 'other writer'])
  gitOk(other, ['push', '-q', seed.url, 'main:main'])
  const movedTip = refOfBare(seed.bare)

  const { task } = uplinkFixture({
    root,
    graph,
    key,
    kind: 'push',
    target: { url: seed.url, ref: 'refs/heads/main' },
    base,
    depth: 1,
    payload: { 'payload/bundle.bundle': fs.readFileSync(bundlePath) }
  })
  const result = await runRelay({ task, key, graphBase: graph.base })
  // The fallback happened (visible in the log), and the lease then correctly
  // refuses to overwrite the other writer's commit.
  assert.match(result.stdout, /event=depth_fallback/)
  assert.equal(result.code, 1)
  assert.match(result.stdout, /error_class=non_fast_forward/)
  assert.equal(refOfBare(seed.bare), movedTip, 'the other writer’s commit must survive')
  assertCleanStdout(assert, result.stdout, [key, GRAPH_TOKEN, task.od.token, seed.url])
})

test('fetch: produces a bundle that can be fetched back; incremental after that', async (t) => {
  const root = tempDir('yic-e2e-fetch-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const seed = seedRemote(root)
  const firstTip = addRemoteCommit(seed, { 'b.txt': 'B\n' }, 'B')

  const task1 = downlinkFixture({ key, kind: 'fetch', target: { url: seed.url, ref: 'refs/heads/main' } })
  const result1 = await runRelay({ task: task1, key, graphBase: graph.base })
  assert.equal(result1.code, 0, `relay failed\nstdout:\n${result1.stdout}\nstderr:\n${result1.stderr}`)
  const pkg1 = readResultPackage(graph, task1.od.out, root)
  assert.equal(pkg1.status.ok, true)
  assert.equal(pkg1.status.phase, 'done')
  assert.equal(pkg1.status.sha, firstTip)
  assert.equal(pkg1.status.txn, task1.txn)
  const bundle1 = path.join(pkg1.dir, 'payload', 'bundle.bundle')
  assert.ok(fs.existsSync(bundle1), 'result package must carry payload/bundle.bundle')

  const local = path.join(root, 'local')
  fs.mkdirSync(local, { recursive: true })
  gitOk(local, ['init', '-q', '-b', 'main'])
  gitOk(local, ['fetch', '-q', bundle1, '+refs/heads/*:refs/remotes/origin/*'])
  assert.equal(gitOk(local, ['rev-parse', 'refs/remotes/origin/main']), firstTip)

  // Incremental round: base = the tip we already fetched.
  const secondTip = addRemoteCommit(seed, { 'c.txt': 'C\n' }, 'C')
  const task2 = downlinkFixture({
    key,
    kind: 'fetch',
    target: { url: seed.url, ref: 'refs/heads/main' },
    base: firstTip
  })
  const result2 = await runRelay({ task: task2, key, graphBase: graph.base })
  assert.equal(result2.code, 0, `relay failed\nstdout:\n${result2.stdout}\nstderr:\n${result2.stderr}`)
  const pkg2 = readResultPackage(graph, task2.od.out, root)
  assert.equal(pkg2.status.sha, secondTip)
  const bundle2 = path.join(pkg2.dir, 'payload', 'bundle.bundle')
  assert.equal(git(local, ['bundle', 'verify', bundle2]).code, 0, 'incremental bundle must verify against its prerequisite')
  gitOk(local, ['fetch', '-q', bundle2, '+refs/heads/*:refs/remotes/origin/*'])
  assert.equal(gitOk(local, ['rev-parse', 'refs/remotes/origin/main']), secondTip)
  assertCleanStdout(assert, `${result1.stdout}\n${result2.stdout}`, [key, GRAPH_TOKEN, seed.url])
})

test('fetch: target ref that does not exist reports target_not_found in the result package', async (t) => {
  const root = tempDir('yic-e2e-fetch-missing-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const seed = seedRemote(root)
  const task = downlinkFixture({ key, kind: 'fetch', target: { url: seed.url, ref: 'refs/heads/nope' } })
  const result = await runRelay({ task, key, graphBase: graph.base })
  assert.equal(result.code, 1)
  assert.match(result.stdout, /error_class=target_not_found/)
  const pkg = readResultPackage(graph, task.od.out, root)
  assert.equal(pkg.status.ok, false)
  assert.equal(pkg.status.error_class, 'target_not_found')
})

test('fetch: works when KG_GRAPH_BASE is a bare Graph root (APP fake Graph shape)', async (t) => {
  const root = tempDir('yic-e2e-graphroot-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const seed = seedRemote(root)
  const task = downlinkFixture({ key, kind: 'export', target: { url: seed.url, ref: 'refs/heads/main' } })
  const result = await runRelay({ task, key, graphBase: graph.rootBase })
  assert.equal(result.code, 0, `relay failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  const pkg = readResultPackage(graph, task.od.out, root)
  assert.equal(pkg.status.ok, true)
  assert.equal(pkg.status.sha, seed.sha)
})

test('export: payload/files.tar carries the file tree without .git', async (t) => {
  const root = tempDir('yic-e2e-export-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const seed = seedRemote(root, 'target.git', {
    'README.md': 'hello export\n',
    'sub/a.txt': 'file a\n'
  })
  const task = downlinkFixture({ key, kind: 'export', target: { url: seed.url, ref: 'refs/heads/main' } })
  const result = await runRelay({ task, key, graphBase: graph.base })
  assert.equal(result.code, 0, `relay failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  const pkg = readResultPackage(graph, task.od.out, root)
  assert.equal(pkg.status.sha, seed.sha)
  const filesTar = path.join(pkg.dir, 'payload', 'files.tar')
  assert.ok(fs.existsSync(filesTar))
  const outDir = path.join(root, 'exported')
  fs.mkdirSync(outDir, { recursive: true })
  const { execFileSync } = await import('node:child_process')
  execFileSync('tar', ['-xf', filesTar, '-C', outDir], { windowsHide: true })
  assert.equal(fs.readFileSync(path.join(outDir, 'README.md'), 'utf8'), 'hello export\n')
  assert.equal(fs.readFileSync(path.join(outDir, 'sub', 'a.txt'), 'utf8'), 'file a\n')
  assert.equal(fs.existsSync(path.join(outDir, '.git')), false)
})

test('push: canonical https URL + git url.insteadOf + http.extraheader works (APP e2e path)', async (t) => {
  const root = tempDir('yic-e2e-rewrite-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const fakePat = 'ghp_canonical_url_secret'
  const canonical = 'https://github.com/tester/target-relay-rewrite.git'
  const seed = seedRemote(root)
  writeFiles(seed.work, { 'b.txt': 'B\n' })
  const tip = commitAll(seed.work, 'B')
  const bundlePath = path.join(root, 'inc.bundle')
  gitOk(seed.work, ['bundle', 'create', bundlePath, `${seed.sha}..main`])

  const { task } = uplinkFixture({
    root,
    graph,
    key,
    kind: 'push',
    target: { url: canonical, ref: 'refs/heads/main' },
    base: seed.sha,
    depth: 2,
    payload: { 'payload/bundle.bundle': fs.readFileSync(bundlePath) }
  })
  task.credential = seal(key, fakePat)

  // Exactly what the APP's local relay executor provides: rewrite the canonical
  // URL to the local bare repo through git config environment variables.
  const rewriteEnv = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${fileUrl(seed.bare)}.insteadOf`,
    GIT_CONFIG_VALUE_0: canonical
  }
  const result = await runRelay({ task, key, graphBase: graph.base, env: rewriteEnv })
  assert.equal(result.code, 0, `relay failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  assert.equal(refOfBare(seed.bare), tip)
  assert.equal(result.stdout.includes(fakePat), false, 'PAT leaked into stdout')
  assert.equal(result.stdout.includes(canonical), false, 'canonical URL leaked into stdout')
})

test('snapshot: deterministic mirror commit, replay is a no-op, no OD traffic', async (t) => {
  const root = tempDir('yic-e2e-snapshot-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const files = { 'index.html': '<html>snapshot</html>\n', 'assets/app.js': 'console.log(1)\n' }
  const author = { name: 'Big Hub', email: 'yichuan@example.com' }
  const options = { mode: 'mirror', message: 'snapshot test', created_at: '2026-01-01T00:00:00.000Z' }

  const empty1 = path.join(root, 'empty1.git')
  initBareRepo(empty1)
  const first = uplinkFixture({
    root,
    graph,
    key,
    kind: 'snapshot',
    target: { url: fileUrl(empty1), ref: 'refs/heads/main' },
    options,
    author,
    payload: {
      'payload/files/index.html': files['index.html'],
      'payload/files/assets/app.js': files['assets/app.js']
    }
  })
  const run1 = await runRelay({ task: first.task, key, graphBase: graph.base })
  assert.equal(run1.code, 0, `relay failed\nstdout:\n${run1.stdout}\nstderr:\n${run1.stderr}`)
  // Uplink rules: the task package is consumed and deleted, and no result
  // package is ever written (D50 / D60).
  assert.equal(graph.exists(`in/${first.txn}.tar`), false, 'snapshot must consume its task package')
  assert.equal(graph.requests.some((request) => String(request.path || '').startsWith('out/')), false)
  const sha1 = refOfBare(empty1)
  assert.equal(gitOk(empty1, ['rev-list', '--count', 'refs/heads/main']), '1')

  const clone1 = path.join(root, 'clone1')
  gitOk(root, ['clone', '-q', fileUrl(empty1), clone1])
  assert.equal(fs.readFileSync(path.join(clone1, 'index.html'), 'utf8'), files['index.html'])
  assert.equal(fs.readFileSync(path.join(clone1, 'assets', 'app.js'), 'utf8'), files['assets/app.js'])

  // Same input, different task id → identical commit sha (deterministic).
  const empty2 = path.join(root, 'empty2.git')
  initBareRepo(empty2)
  const second = uplinkFixture({
    root,
    graph,
    key,
    kind: 'snapshot',
    target: { url: fileUrl(empty2), ref: 'refs/heads/main' },
    options,
    author,
    payload: {
      'payload/files/index.html': files['index.html'],
      'payload/files/assets/app.js': files['assets/app.js']
    }
  })
  const run2 = await runRelay({ task: second.task, key, graphBase: graph.base })
  assert.equal(run2.code, 0, `relay failed\nstdout:\n${run2.stdout}\nstderr:\n${run2.stderr}`)
  assert.equal(refOfBare(empty2), sha1, 'same snapshot + author + date must yield the same sha')

  // Replaying onto the already-published target adds no commit.
  const replay = uplinkFixture({
    root,
    graph,
    key,
    kind: 'snapshot',
    target: { url: fileUrl(empty1), ref: 'refs/heads/main' },
    base: sha1,
    options,
    author,
    payload: {
      'payload/files/index.html': files['index.html'],
      'payload/files/assets/app.js': files['assets/app.js']
    }
  })
  const run3 = await runRelay({ task: replay.task, key, graphBase: graph.base })
  assert.equal(run3.code, 0, `relay failed\nstdout:\n${run3.stdout}\nstderr:\n${run3.stderr}`)
  assert.equal(refOfBare(empty1), sha1)
  assert.equal(gitOk(empty1, ['rev-list', '--count', 'refs/heads/main']), '1')
  assertCleanStdout(assert, run1.stdout, [key, GRAPH_TOKEN])
})

test('snapshot: mirror removes extra files, overlay keeps them', async (t) => {
  const root = tempDir('yic-e2e-snapshot-modes-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const author = { name: 'Big Hub', email: 'yichuan@example.com' }
  const createdAt = '2026-02-02T00:00:00.000Z'

  const mirrorSeed = seedRemote(root, 'mirror.git', { 'README.md': 'old readme\n' })
  const mirrorTask = uplinkFixture({
    root,
    graph,
    key,
    kind: 'snapshot',
    target: { url: mirrorSeed.url, ref: 'refs/heads/main' },
    options: { mode: 'mirror', message: 'mirror', created_at: createdAt },
    author,
    payload: { 'payload/files/index.html': 'mirrored\n' }
  })
  const mirrorRun = await runRelay({ task: mirrorTask.task, key, graphBase: graph.base })
  assert.equal(mirrorRun.code, 0, `relay failed\nstdout:\n${mirrorRun.stdout}\nstderr:\n${mirrorRun.stderr}`)
  const mirrorClone = path.join(root, 'mirror-clone')
  gitOk(root, ['clone', '-q', mirrorSeed.url, mirrorClone])
  assert.equal(fs.existsSync(path.join(mirrorClone, 'README.md')), false, 'mirror must delete files outside the snapshot')
  assert.equal(fs.readFileSync(path.join(mirrorClone, 'index.html'), 'utf8'), 'mirrored\n')

  const overlaySeed = seedRemote(root, 'overlay.git', { 'README.md': 'keep me\n' })
  const overlayTask = uplinkFixture({
    root,
    graph,
    key,
    kind: 'snapshot',
    target: { url: overlaySeed.url, ref: 'refs/heads/main' },
    options: { mode: 'overlay', message: 'overlay', created_at: createdAt },
    author,
    payload: { 'payload/files/index.html': 'overlaid\n' }
  })
  const overlayRun = await runRelay({ task: overlayTask.task, key, graphBase: graph.base })
  assert.equal(overlayRun.code, 0, `relay failed\nstdout:\n${overlayRun.stdout}\nstderr:\n${overlayRun.stderr}`)
  const overlayClone = path.join(root, 'overlay-clone')
  gitOk(root, ['clone', '-q', overlaySeed.url, overlayClone])
  assert.equal(fs.readFileSync(path.join(overlayClone, 'README.md'), 'utf8'), 'keep me\n')
  assert.equal(fs.readFileSync(path.join(overlayClone, 'index.html'), 'utf8'), 'overlaid\n')
})

test('doctor: writes payload/doctor.json and a status package without a target', async (t) => {
  const root = tempDir('yic-e2e-doctor-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const task = downlinkFixture({ key, kind: 'doctor', target: null })
  const result = await runRelay({ task, key, graphBase: graph.base })
  assert.equal(result.code, 0, `relay failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  const pkg = readResultPackage(graph, task.od.out, root)
  assert.equal(pkg.status.ok, true)
  const doctorPath = path.join(pkg.dir, 'payload', 'doctor.json')
  assert.ok(fs.existsSync(doctorPath))
  const report = JSON.parse(fs.readFileSync(doctorPath, 'utf8'))
  assert.equal(report.manifest_schema, 1)
  assert.equal(report.relay_version, RELAY_VERSION)
  assert.ok(report.node)
  assert.ok(report.git)
  const names = report.checks.map((check) => check.name)
  for (const expected of ['node', 'git', 'tar', 'yic_key', 'schema']) {
    assert.ok(names.includes(expected), `doctor check missing: ${expected}`)
  }
  assert.equal(report.checks.every((check) => check.ok), true, 'all doctor checks should pass in this environment')
  assertCleanStdout(assert, result.stdout, [key, GRAPH_TOKEN, task.od.token])
})
