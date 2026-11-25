/**
 * Graph client tests against a local fake Graph (node:http):
 * upload sessions with >2 chunks, ranged download + retry, 404-safe delete.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

import { createOdClient, DOWNLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES } from '../relay/od.mjs'
import { createFakeGraph, GRAPH_TOKEN, rm, sha256, tempDir } from './helpers.mjs'

async function withGraph(fn) {
  const graph = await createFakeGraph()
  try {
    await fn(graph)
  } finally {
    await graph.close()
  }
}

test('uploadFile uses an upload session with multiple 320KiB-multiple chunks', async () => {
  await withGraph(async (graph) => {
    const client = createOdClient({ token: GRAPH_TOKEN, graphBase: graph.base })
    const payload = randomBytes(UPLOAD_CHUNK_BYTES * 2 + 1234) // > 2 chunks
    const result = await client.uploadFile('in/big.bin', payload)
    assert.equal(result.bytes, payload.length)

    const uploaded = graph.read('in/big.bin')
    assert.ok(uploaded, 'file should exist in the AppFolder')
    assert.equal(uploaded.length, payload.length)
    assert.equal(sha256(uploaded), sha256(payload))

    // The parent folder was created idempotently before the session started.
    assert.equal(graph.exists('in'), true)

    const putChunks = graph.requests.filter((request) => request.uploadChunk)
    assert.ok(putChunks.length >= 3, `expected >=3 chunk PUTs, got ${putChunks.length}`)
    for (const request of putChunks) {
      assert.equal(request.auth, false, 'upload-session PUT must not send Authorization')
    }
    const sessionRequests = graph.requests.filter((request) => request.pathname.endsWith('/createUploadSession'))
    assert.equal(sessionRequests.length, 1)
  })
})

test('uploadFile accepts a local file path and reports its byte size', async () => {
  await withGraph(async (graph) => {
    const root = tempDir('yic-od-')
    try {
      const local = path.join(root, 'package.tar')
      fs.writeFileSync(local, randomBytes(700 * 1024))
      const client = createOdClient({ token: GRAPH_TOKEN, graphBase: graph.base })
      const result = await client.uploadFile('out/result.tar', local)
      assert.equal(result.bytes, 700 * 1024)
      assert.equal(sha256(graph.read('out/result.tar')), sha256(fs.readFileSync(local)))
    } finally {
      rm(root)
    }
  })
})

test('downloadToFile uses contiguous Range segments and verifies total bytes', async () => {
  await withGraph(async (graph) => {
    const root = tempDir('yic-od-')
    try {
      const payload = randomBytes(DOWNLOAD_CHUNK_BYTES * 2 + 999)
      graph.seed('in/payload.bin', payload)
      const client = createOdClient({ token: GRAPH_TOKEN, graphBase: graph.base })
      const dest = path.join(root, 'downloaded.bin')
      const result = await client.downloadToFile('in/payload.bin', dest)
      assert.equal(result.bytes, payload.length)
      assert.equal(sha256(fs.readFileSync(dest)), sha256(payload))

      const ranged = graph.requests.filter((request) => request.range && request.pathname.endsWith('/content'))
      assert.ok(ranged.length >= 3, `expected >=3 range GETs, got ${ranged.length}`)
      let expectedStart = 0
      for (const request of ranged) {
        const match = request.range.match(/^bytes=(\d+)-(\d+)$/)
        assert.ok(match, `unexpected Range header: ${request.range}`)
        assert.equal(Number(match[1]), expectedStart, 'ranges must be contiguous')
        expectedStart = Number(match[2]) + 1
      }
      assert.equal(expectedStart, payload.length)
    } finally {
      rm(root)
    }
  })
})

test('downloadToFile retries a failed segment (resumable download)', async () => {
  await withGraph(async (graph) => {
    const root = tempDir('yic-od-')
    try {
      const payload = randomBytes(DOWNLOAD_CHUNK_BYTES + 4096)
      graph.seed('in/retry.bin', payload)
      graph.failNext({ method: 'GET', match: '/content', status: 500, times: 1 })
      const client = createOdClient({ token: GRAPH_TOKEN, graphBase: graph.base })
      const dest = path.join(root, 'retry.bin')
      const result = await client.downloadToFile('in/retry.bin', dest, { retries: 3 })
      assert.equal(result.bytes, payload.length)
      assert.equal(sha256(fs.readFileSync(dest)), sha256(payload))
    } finally {
      rm(root)
    }
  })
})

test('stat returns size/folder metadata and null for a missing item', async () => {
  await withGraph(async (graph) => {
    graph.seedFolder('in')
    graph.seed('out/x.tar', Buffer.from('12345'))
    const client = createOdClient({ token: GRAPH_TOKEN, graphBase: graph.base })
    const info = await client.stat('out/x.tar')
    assert.equal(info.size, 5)
    assert.equal(info.folder, false)
    const folder = await client.stat('in')
    assert.equal(folder.folder, true)
    assert.equal(await client.stat('out/missing.tar'), null)
  })
})

test('deleteItem treats 404 as success and removes existing items', async () => {
  await withGraph(async (graph) => {
    graph.seed('in/x.tar', Buffer.from('x'))
    const client = createOdClient({ token: GRAPH_TOKEN, graphBase: graph.base })
    assert.equal(await client.deleteItem('in/x.tar'), true)
    assert.equal(graph.exists('in/x.tar'), false)
    // Second delete: 404 is not an error (D50 cleanup is idempotent).
    assert.equal(await client.deleteItem('in/x.tar'), true)
  })
})

test('ensureFolder creates nested folders idempotently', async () => {
  await withGraph(async (graph) => {
    const client = createOdClient({ token: GRAPH_TOKEN, graphBase: graph.base })
    await client.ensureFolder('in')
    await client.ensureFolder('out')
    await client.ensureFolder('in')
    assert.equal(graph.exists('in'), true)
    assert.equal(graph.exists('out'), true)
  })
})

test('Graph failures surface as od_error', async () => {
  await withGraph(async (graph) => {
    const client = createOdClient({ token: GRAPH_TOKEN, graphBase: graph.base })
    graph.failNext({ method: 'GET', match: 'out/missing.tar', status: 500, times: 1 })
    await assert.rejects(client.stat('out/missing.tar'), (error) => error.errorClass === 'od_error')
    const wrongToken = createOdClient({ token: 'wrong-token', graphBase: graph.base })
    await assert.rejects(wrongToken.stat('in'), (error) => error.errorClass === 'od_error')
  })
})

test('uploadFile pads the last chunk and reports byte counts', async () => {
  await withGraph(async (graph) => {
    const client = createOdClient({ token: GRAPH_TOKEN, graphBase: graph.base })
    const payload = randomBytes(UPLOAD_CHUNK_BYTES + 1)
    await client.uploadFile('in/edge.bin', payload)
    assert.equal(sha256(graph.read('in/edge.bin')), sha256(payload))
    const ranges = graph.requests
      .filter((request) => request.uploadChunk)
      .map((request) => request.pathname)
    assert.equal(ranges.length, 2)
  })
})
