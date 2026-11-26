/**
 * D82: "refresh local library" is a filesystem existence check, not a scan.
 * Missing directories are removed from the index; remote-only registration and
 * existing directories stay.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'
import { createE2eHarness } from '../testing/harness'

test('e2e local refresh: prunes missing directories and keeps existing/remote entries', { timeout: 30_000 }, async () => {
  const h = await createE2eHarness()
  try {
    const repo = await h.makeLocalRepo('refresh-keep')
    const kept = await h.service.addDirectory({ path: repo.dir })

    const goneDir = path.join(h.root, 'refresh-gone')
    await fs.mkdir(goneDir, { recursive: true })
    const gone = await h.service.addDirectory({ path: goneDir })

    const remoteOnly = await h.service.addRemoteRepo('tester', 'remote-only')

    await fs.rm(goneDir, { recursive: true, force: true })
    const result = await h.service.pruneMissingObjects()
    assert.deepEqual(result.removed.map((entry) => entry.id), [gone.id])
    assert.deepEqual(result.failed, [])

    const snapshot = await h.service.snapshot()
    const ids = snapshot.objects.map((object) => object.id)
    assert.ok(ids.includes(kept.id))
    assert.ok(ids.includes(remoteOnly.id))
    assert.equal(ids.includes(gone.id), false)

    // Second run is a harmless no-op.
    assert.deepEqual((await h.service.pruneMissingObjects()).removed, [])
  } finally {
    await h.cleanup()
  }
})
