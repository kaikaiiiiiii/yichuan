/**
 * Log discipline end-to-end (OPERATIONS.md §8): stdout may only contain the
 * permitted fields, and neither stdout nor the result package's log may leak
 * tokens, sealed blobs or filesystem paths.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  GRAPH_TOKEN,
  assertCleanStdout,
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
  tempDir
} from './helpers.mjs'

const FAKE_PAT = 'ghp_FAKE_target_repo_secret_123'

function downlinkTask({ key, kind, target, credential = null }) {
  const txn = newTxn()
  return makeManifest({
    kind,
    txn,
    target,
    credential,
    od: { token: seal(key, GRAPH_TOKEN), in: null, out: `out/${txn}.tar` }
  })
}

test('successful downlink run prints only the permitted log line', async (t) => {
  const root = tempDir('yic-log-clean-')
  const graph = await createFakeGraph()
  t.after(async () => {
    await graph.close()
    rm(root)
  })
  const key = makeKey()
  const seed = seedRemote(root)
  const task = downlinkTask({
    key,
    kind: 'fetch',
    target: { url: seed.url, ref: 'refs/heads/main' },
    credential: seal(key, FAKE_PAT)
  })
  const result = await runRelay({ task, key, graphBase: graph.base })
  assert.equal(result.code, 0, `relay failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)

  assertCleanStdout(assert, result.stdout, [key, GRAPH_TOKEN, task.od.token, FAKE_PAT])
  assert.equal(result.stdout.includes(seed.url), false)
  assert.equal(result.stdout.includes(seed.bare), false)

  const pkg = readResultPackage(graph, task.od.out, root)
  for (const secret of [key, GRAPH_TOKEN, task.od.token, FAKE_PAT]) {
    assert.equal(pkg.logText.includes(secret), false, 'result log must redact secrets')
  }
  assert.equal(pkg.logText.length > 0, true)
})

test('failed uplink run prints only the class and never writes OD', async (t) => {
  const root = tempDir('yic-log-fail-')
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
    od: { token: seal(key, GRAPH_TOKEN), in: `in/${txn}.tar`, out: null },
    package: null
  })
  const packageBuffer = buildTaskPackage(root, { ...manifest, package: null }, {
    'payload/bundle.bundle': Buffer.from('broken bundle')
  })
  // Corrupt hash: the failure happens after download, inline in the task log.
  const task = { ...manifest, package: { name: `${txn}.tar`, size: packageBuffer.length, sha256: 'f'.repeat(64) } }
  graph.seed(`in/${txn}.tar`, packageBuffer)

  const result = await runRelay({ task, key, graphBase: graph.base })
  assert.equal(result.code, 1)
  assertCleanStdout(assert, result.stdout, [key, GRAPH_TOKEN, task.od.token, seed.url])
  assert.match(result.stdout, /event=fail/)
  assert.match(result.stdout, /error_class=package_corrupt/)
  assert.equal(graph.exists(`out/${txn}.tar`), false)
})
