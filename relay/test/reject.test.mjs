/**
 * Rejection policy tests (OPERATIONS.md §9, D5):
 * unknown schema / unknown kind / corrupt package.
 *
 * Downlink rejections must still deliver a small status package so the APP can
 * report `unsupported_*`; uplink rejections must not write OD at all (D60).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  GRAPH_TOKEN,
  buildTaskPackage,
  createFakeGraph,
  makeKey,
  makeManifest,
  newTxn,
  readResultPackage,
  rm,
  runRelay,
  seal,
  seedRemote,
  sha256,
  tempDir
} from './helpers.mjs'

const RESULT_PHASES = ['download', 'exec', 'upload', 'done']

test('schema=999 is rejected as unsupported_schema and still writes a status package', async (t) => {
  const root = tempDir('yic-reject-schema-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const txn = newTxn()
  const task = makeManifest({
    schema: 999,
    kind: 'fetch',
    txn,
    od: { token: seal(key, GRAPH_TOKEN), in: null, out: `out/${txn}.tar` }
  })
  const result = await runRelay({ task, key, graphBase: graph.base })
  assert.equal(result.code, 1)
  assert.match(result.stdout, /error_class=unsupported_schema/)
  const pkg = readResultPackage(graph, task.od.out, root)
  assert.equal(pkg.status.txn, txn)
  assert.equal(pkg.status.ok, false)
  assert.equal(pkg.status.error_class, 'unsupported_schema')
  assert.ok(RESULT_PHASES.includes(pkg.status.phase))
  assert.match(pkg.logText, /unsupported_schema/)
  assert.equal(pkg.status.sha, null)
})

test('unknown kind is rejected as unsupported_kind and still writes a status package', async (t) => {
  const root = tempDir('yic-reject-kind-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const txn = newTxn()
  const task = makeManifest({
    kind: 'frobnicate',
    txn,
    od: { token: seal(key, GRAPH_TOKEN), in: null, out: `out/${txn}.tar` }
  })
  const result = await runRelay({ task, key, graphBase: graph.base })
  assert.equal(result.code, 1)
  assert.match(result.stdout, /error_class=unsupported_kind/)
  const pkg = readResultPackage(graph, task.od.out, root)
  assert.equal(pkg.status.ok, false)
  assert.equal(pkg.status.error_class, 'unsupported_kind')
})

test('a package whose sha256 does not match is rejected as package_corrupt (no OD write)', async (t) => {
  const root = tempDir('yic-reject-corrupt-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const seed = seedRemote(root)
  const txn = newTxn()
  const manifest = makeManifest({
    kind: 'push',
    txn,
    target: { url: seed.url, ref: 'refs/heads/main' },
    base: seed.sha,
    depth: 2,
    credential: null,
    od: { token: seal(key, GRAPH_TOKEN), in: `in/${txn}.tar`, out: null },
    package: { name: `${txn}.tar`, size: 0, sha256: '0'.repeat(64) }
  })
  const packageBuffer = buildTaskPackage(root, { ...manifest, package: null }, {
    'payload/bundle.bundle': Buffer.from('not a real bundle, hash check fails first')
  })
  manifest.package = { name: `${txn}.tar`, size: packageBuffer.length, sha256: '0'.repeat(64) }
  graph.seed(`in/${txn}.tar`, packageBuffer)

  const result = await runRelay({ task: manifest, key, graphBase: graph.base })
  assert.equal(result.code, 1)
  assert.match(result.stdout, /error_class=package_corrupt/)
  assert.equal(graph.exists(`out/${txn}.tar`), false, 'uplink rejection must not write OD')
  assert.equal(graph.exists(`in/${txn}.tar`), true, 'an unvalidated package is left for the APP to clean up')
})

test('a package whose manifest.json disagrees with YIC_TASK is package_corrupt', async (t) => {
  const root = tempDir('yic-reject-inner-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const seed = seedRemote(root)
  const txn = newTxn()
  const otherTxn = newTxn()
  const manifest = makeManifest({
    kind: 'push',
    txn,
    target: { url: seed.url, ref: 'refs/heads/main' },
    base: seed.sha,
    depth: 2,
    od: { token: seal(key, GRAPH_TOKEN), in: `in/${txn}.tar`, out: null },
    package: null
  })
  const packageBuffer = buildTaskPackage(root, { ...manifest, txn: otherTxn, package: null }, {
    'payload/bundle.bundle': Buffer.from('irrelevant')
  })
  const task = { ...manifest, package: { name: `${txn}.tar`, size: packageBuffer.length, sha256: sha256(packageBuffer) } }
  graph.seed(`in/${txn}.tar`, packageBuffer)

  const result = await runRelay({ task, key, graphBase: graph.base })
  assert.equal(result.code, 1)
  assert.match(result.stdout, /error_class=package_corrupt/)
})

test('a downlink task with a corrupt YIC_TASK structure fails without inventing a package', async (t) => {
  const root = tempDir('yic-reject-structure-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const txn = newTxn()
  const task = makeManifest({
    kind: 'fetch',
    txn,
    od: { token: seal(key, GRAPH_TOKEN), in: null, out: `out/${txn}.tar` }
    // no target on purpose
  })
  const result = await runRelay({ task, key, graphBase: graph.base })
  assert.equal(result.code, 1)
  assert.match(result.stdout, /error_class=internal/)
  const pkg = readResultPackage(graph, task.od.out, root)
  assert.equal(pkg.status.ok, false)
  assert.equal(pkg.status.error_class, 'internal')
  assert.ok(fs.existsSync(path.join(pkg.dir, 'status.json')))
})
