/**
 * `download` kind, APP side (D68).
 *
 * The kind is deliberately generic: fetch one https URL through the relay and
 * write the bytes where the caller asked. The avatar cache is only a caller.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { YichuanError } from '../errors'
import type { TaskRecord } from '../types'
import type { KindContext, ResultPackage } from '../tasks/types'
import { applyDownload, prepareDownload } from '../tasks/kinds/download'

async function tempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
}

function taskWith(options: Record<string, unknown>): TaskRecord {
  return {
    id: '20260101T000000-abcdef',
    kind: 'download',
    transport: 'relay',
    direction: 'downlink',
    objectId: null,
    objectName: 'avatar',
    target: null,
    base: null,
    targetSha: null,
    state: 'applying',
    phase: 'apply',
    createdAt: 0,
    updatedAt: 0,
    dispatchedAt: null,
    finishedAt: null,
    runId: null,
    runUrl: null,
    runStatus: null,
    runConclusion: null,
    package: null,
    od: { in: null, out: null },
    options: options as TaskRecord['options'],
    author: null,
    progress: {},
    error: null,
    attempts: 1,
    lastCheckedAt: null,
    applied: null
  }
}

function resultPackage(dir: string, withStatus = true): ResultPackage {
  return {
    outPath: path.join(dir, 'out.tar'),
    packageDir: dir,
    resultDir: dir,
    status: withStatus ? { txn: 'x' } : null
  } as ResultPackage
}

test('download kind: writes payload/file.bin to the requested destination', async () => {
  const root = await tempDir('yic-dl-apply')
  try {
    const payload = path.join(root, 'payload')
    await fs.mkdir(payload, { recursive: true })
    await fs.writeFile(path.join(payload, 'file.bin'), Buffer.from('avatar-bytes'))

    const destination = path.join(root, 'cache', 'avatars', 'abc.img')
    const outcome = await applyDownload(
      {} as KindContext,
      taskWith({ url: 'https://example.com/a.png', destination }),
      resultPackage(root)
    )
    assert.equal(outcome.state, 'done')
    assert.equal(await fs.readFile(destination, 'utf8'), 'avatar-bytes')
    assert.equal(await fs.readdir(path.dirname(destination)).then((files) => files.length), 1, 'no .part left behind')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('download kind: refuses to run without a destination or a result package', async () => {
  const root = await tempDir('yic-dl-invalid')
  try {
    const noDestination = await applyDownload(
      {} as KindContext,
      taskWith({ url: 'https://example.com/a.png' }),
      resultPackage(root)
    )
    assert.equal(noDestination.state, 'invalid')
    assert.equal(noDestination.error?.class, 'invalid_request')

    const noStatus = await applyDownload(
      {} as KindContext,
      taskWith({ url: 'https://example.com/a.png', destination: path.join(root, 'x.img') }),
      resultPackage(root, false)
    )
    assert.equal(noStatus.state, 'invalid')
    assert.equal(noStatus.error?.class, 'package_corrupt')

    const noFile = await applyDownload(
      {} as KindContext,
      taskWith({ url: 'https://example.com/a.png', destination: path.join(root, 'y.img') }),
      resultPackage(root)
    )
    assert.equal(noFile.state, 'invalid')
    assert.equal(noFile.error?.class, 'package_corrupt')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('download kind: the manifest only accepts https urls', async () => {
  for (const url of ['http://example.com/a.png', 'file:///etc/passwd', '', 'nonsense']) {
    await assert.rejects(
      () => prepareDownload({} as KindContext, taskWith({ url })),
      (error: unknown) => {
        assert.ok(error instanceof YichuanError)
        assert.equal(error.errorClass, 'invalid_request')
        return true
      }
    )
  }
})
