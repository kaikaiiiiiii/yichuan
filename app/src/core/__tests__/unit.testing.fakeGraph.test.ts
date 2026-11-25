/**
 * Unit tests for the fake Graph (OneDrive AppFolder) server
 * (`core/testing/fakeGraph.ts`): stat/content/Range, children listing,
 * resumable upload sessions (including out-of-order chunks), delete + quota.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFakeGraphServer } from '../testing/fakeGraph'

const APPROOT = '/me/drive/special/approot'

async function getJson(url: string, init?: RequestInit): Promise<{ status: number; body: unknown; headers: Headers }> {
  const response = await fetch(url, init)
  const text = await response.text()
  let body: unknown = text
  try {
    body = text.length > 0 ? (JSON.parse(text) as unknown) : null
  } catch {
    body = text
  }
  return { status: response.status, body, headers: response.headers }
}

async function getBinary(url: string, init?: RequestInit): Promise<{ status: number; body: Buffer; headers: Headers }> {
  const response = await fetch(url, init)
  return { status: response.status, body: Buffer.from(await response.arrayBuffer()), headers: response.headers }
}

test('fake graph: account, drive, approot, children', async () => {
  const graph = await createFakeGraphServer()
  try {
    const me = await getJson(`${graph.url}/me`)
    assert.equal(me.status, 200)
    assert.equal((me.body as { displayName: string }).displayName, 'Test User')

    const drive = await getJson(`${graph.url}/me/drive`)
    assert.equal(drive.status, 200)
    const quota = (drive.body as { quota: { total: number; used: number; remaining: number } }).quota
    assert.equal(quota.total, 5 * 1024 * 1024 * 1024)
    assert.equal(quota.used, 0)

    const approot = await getJson(`${graph.url}${APPROOT}`)
    assert.equal(approot.status, 200)
    assert.equal((approot.body as { id: string }).id, 'approot')
    assert.equal((approot.body as { name: string }).name, 'Yichuan')

    graph.seedFile('in/task.tar', Buffer.from('package-bytes'))
    graph.seedFile('out/result.tar', Buffer.from('result-bytes'))

    const root = await getJson(`${graph.url}${APPROOT}/children`)
    assert.equal(root.status, 200)
    const names = (root.body as { value: Array<{ name: string; folder?: unknown }> }).value.map((item) => item.name)
    assert.deepEqual(names, ['in', 'out'])
    const inFolder = (root.body as { value: Array<{ name: string; folder?: unknown }> }).value.find((item) => item.name === 'in')
    assert.ok(inFolder)
    assert.ok(inFolder.folder)

    const inChildren = await getJson(`${graph.url}${APPROOT}:/in:/children`)
    assert.equal(inChildren.status, 200)
    const files = (inChildren.body as { value: Array<{ name: string; size: number }> }).value
    assert.equal(files.length, 1)
    assert.equal(files[0]?.name, 'task.tar')
    assert.equal(files[0]?.size, 'package-bytes'.length)
  } finally {
    await graph.close()
  }
})

test('fake graph: stat/content + Range download', async () => {
  const graph = await createFakeGraphServer()
  try {
    const content = Buffer.from('0123456789')
    graph.seedFile('in/a.tar', content)

    const item = await getJson(`${graph.url}${APPROOT}:/in/a.tar:`)
    assert.equal(item.status, 200)
    assert.equal((item.body as { size: number }).size, 10)
    assert.equal((item.body as { name: string }).name, 'a.tar')

    const full = await getBinary(`${graph.url}${APPROOT}:/in/a.tar:/content`)
    assert.equal(full.status, 200)
    assert.deepEqual(full.body, content)

    const ranged = await getBinary(`${graph.url}${APPROOT}:/in/a.tar:/content`, { headers: { Range: 'bytes=2-5' } })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.headers.get('content-range'), 'bytes 2-5/10')
    assert.equal(ranged.body.toString('utf8'), '2345')

    const missing = await getJson(`${graph.url}${APPROOT}:/in/nope.tar:`)
    assert.equal(missing.status, 404)
    assert.equal((missing.body as { error: { code: string } }).error.code, 'itemNotFound')
  } finally {
    await graph.close()
  }
})

test('fake graph: resumable upload session accepts out-of-order chunks', async () => {
  const graph = await createFakeGraphServer()
  try {
    const created = await getJson(`${graph.url}${APPROOT}:/in/b.tar:/createUploadSession`, { method: 'POST', body: '{}' })
    assert.equal(created.status, 200)
    const uploadUrl = (created.body as { uploadUrl: string }).uploadUrl
    assert.equal(uploadUrl.startsWith(graph.url), true)

    const whole = Buffer.from('0123456789')
    // Out of order: second half first.
    const first = await getJson(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Range': 'bytes 5-9/10', 'Content-Type': 'application/octet-stream' },
      body: whole.subarray(5)
    })
    assert.equal(first.status, 202)
    assert.deepEqual((first.body as { nextExpectedRanges: string[] }).nextExpectedRanges, ['0-4'])
    assert.equal(graph.state.files.has('in/b.tar'), false)

    const second = await getJson(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Range': 'bytes 0-4/10', 'Content-Type': 'application/octet-stream' },
      body: whole.subarray(0, 5)
    })
    assert.equal(second.status, 201)
    assert.equal((second.body as { size: number }).size, 10)
    assert.deepEqual(graph.state.files.get('in/b.tar'), whole)
    assert.equal(graph.state.quotaUsed(), 10)

    const downloaded = await getBinary(`${graph.url}${APPROOT}:/in/b.tar:/content`)
    assert.deepEqual(downloaded.body, whole)
  } finally {
    await graph.close()
  }
})

test('fake graph: small upload, folder creation, delete + quota', async () => {
  const graph = await createFakeGraphServer({ quotaTotal: 1024 })
  try {
    const put = await getJson(`${graph.url}${APPROOT}:/out/x.tar:/content`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('xyz')
    })
    assert.equal(put.status, 201)
    assert.equal((put.body as { size: number }).size, 3)
    assert.equal(graph.state.quotaUsed(), 3)

    const folder = await getJson(`${graph.url}${APPROOT}/children`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'inbox', folder: {} })
    })
    assert.equal(folder.status, 201)
    assert.equal(graph.state.folders.has('inbox'), true)

    const removed = await fetch(`${graph.url}${APPROOT}:/out/x.tar:`, { method: 'DELETE' })
    assert.equal(removed.status, 204)
    assert.equal(graph.state.files.has('out/x.tar'), false)
    assert.deepEqual(graph.deleted, ['out/x.tar'])
    assert.equal(graph.state.quotaUsed(), 0)

    const removedAgain = await fetch(`${graph.url}${APPROOT}:/out/x.tar:`, { method: 'DELETE' })
    assert.equal(removedAgain.status, 404)

    // Folder delete is recursive.
    graph.seedFile('inbox/nested/a.txt', Buffer.from('A'))
    graph.seedFile('inbox/b.txt', Buffer.from('B'))
    const removedFolder = await fetch(`${graph.url}${APPROOT}:/inbox:`, { method: 'DELETE' })
    assert.equal(removedFolder.status, 204)
    assert.equal(graph.state.quotaUsed(), 0)
    assert.ok(graph.deleted.includes('inbox/nested/a.txt'))
  } finally {
    await graph.close()
  }
})
