/**
 * D88: startup auto-scan registers every first-level workspace directory and
 * marks it as new; opening it clears that persistent flag.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { createE2eHarness } from '../testing/harness'

test('workspace auto-scan: adds new first-level dirs with a persistent 新增 flag', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-auto-scan-'))
  let h: Awaited<ReturnType<typeof createE2eHarness>> | null = null
  try {
    await fs.mkdir(path.join(root, 'plain-dir'), { recursive: true })
    await fs.mkdir(path.join(root, 'publish-dir', '.yic'), { recursive: true })
    await fs.writeFile(
      path.join(root, 'publish-dir', '.yic', 'publish'),
      'remote: https://github.com/tester/site.git\nbranch: gh-pages\n'
    )

    h = await createE2eHarness({ appWorkspaceRoot: root })
    const snapshot = await h.service.snapshot()
    const plain = snapshot.objects.find((object) => object.name === 'plain-dir')
    const publish = snapshot.objects.find((object) => object.name === 'publish-dir')
    assert.ok(plain, 'startup scan added the plain directory')
    assert.ok(publish, 'startup scan added the publish directory')
    assert.equal(plain.kind, 'dir')
    assert.equal(plain.target, null)
    assert.equal(publish.target?.ref, 'refs/heads/gh-pages')
    assert.equal(plain.isNew, true, 'auto-added objects carry the badge flag')
    assert.equal(publish.isNew, true)

    await h.service.markObjectSeen(plain.id)
    const after = await h.service.snapshot()
    assert.notEqual(after.objects.find((object) => object.id === plain.id)?.isNew, true)
    assert.equal(
      after.objects.find((object) => object.id === publish.id)?.isNew,
      true,
      'clearing one card does not clear the others'
    )
  } finally {
    await h?.cleanup()
    await fs.rm(root, { recursive: true, force: true })
  }
})
