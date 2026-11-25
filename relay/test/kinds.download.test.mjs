/**
 * `download` kind (D68).
 *
 * The kind itself is unit-tested with a stubbed global `fetch` (no sockets, no
 * TLS); the manifest-level rules — `download` needs no git target, `http://` is
 * refused — are covered by the existing entry-point tests.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import * as download from '../relay/kinds/download.mjs'
import { RelayError } from '../relay/log.mjs'
import { tempDir, rm } from './helpers.mjs'

async function withFetch(stub, run) {
  const original = globalThis.fetch
  globalThis.fetch = stub
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

async function withPayloadDir(run) {
  const dir = await tempDir('yic-download-')
  try {
    return await run(dir)
  } finally {
    await rm(dir)
  }
}

const ctxFor = (url, payloadDir) => ({ manifest: { kind: 'download', options: { url } }, payloadDir, workDir: payloadDir })

test('download kind: writes the fetched bytes to payload/file.bin', async () => {
  await withPayloadDir(async (dir) => {
    const body = Buffer.from('PNGDATA-1234')
    const result = await withFetch(
      async (url) => {
        assert.equal(url, 'https://avatars.githubusercontent.com/u/1?v=4')
        return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } })
      },
      () => download.run(ctxFor('https://avatars.githubusercontent.com/u/1?v=4', dir))
    )
    assert.equal(result.bytes, body.length)
    assert.deepEqual(fs.readFileSync(path.join(dir, 'file.bin')), body)
  })
})

test('download kind: refuses non-https urls without calling fetch', async () => {
  await withPayloadDir(async (dir) => {
    let called = false
    const stub = async () => {
      called = true
      return new Response(Buffer.from('x'), { status: 200 })
    }
    for (const url of ['http://example.com/a.png', 'ftp://example.com/a', 'file:///etc/passwd', '', 'not a url']) {
      await withFetch(stub, async () => {
        await assert.rejects(() => download.run(ctxFor(url, dir)), (error) => {
          assert.ok(error instanceof RelayError)
          assert.equal(error.errorClass, 'internal')
          return true
        })
      })
    }
    assert.equal(called, false, 'no network request for a rejected url')
  })
})

test('download kind: HTTP errors, empty bodies and oversized files are failures', async () => {
  await withPayloadDir(async (dir) => {
    await withFetch(
      async () => new Response('nope', { status: 404 }),
      async () => {
        await assert.rejects(() => download.run(ctxFor('https://example.com/a.png', dir)), (error) => {
          assert.equal(error.errorClass, 'target_not_found')
          return true
        })
      }
    )
    await withFetch(
      async () => new Response(Buffer.alloc(0), { status: 200 }),
      async () => {
        await assert.rejects(() => download.run(ctxFor('https://example.com/a.png', dir)), (error) => {
          assert.equal(error.errorClass, 'target_not_found')
          return true
        })
      }
    )
    await withFetch(
      async () =>
        new Response(Buffer.from('small'), {
          status: 200,
          headers: { 'content-length': String(5 * 1024 * 1024 * 1024) }
        }),
      async () => {
        await assert.rejects(() => download.run(ctxFor('https://example.com/big.bin', dir)), (error) => {
          assert.equal(error.errorClass, 'internal')
          return true
        })
      }
    )
    assert.equal(fs.existsSync(path.join(dir, 'file.bin')), false, 'nothing is written on failure')
  })
})
