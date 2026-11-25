/**
 * `.yic/publish` is a line-oriented directory-owned file. It must round-trip
 * without reflowing unrelated lines and stay git-friendly.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import {
  formatPublishFile,
  parsePublishFile,
  readPublishFile,
  writePublishFile
} from '../objects/publishFile'

test('.yic/publish: parse and format the three documented lines', () => {
  const parsed = parsePublishFile(
    '# managed by yichuan\nremote: https://github.com/me/site.git\nbranch: gh-pages\nlastUpdate: 2026-11-25T08:00:00.000Z\n'
  )
  assert.equal(parsed.remote, 'https://github.com/me/site.git')
  assert.equal(parsed.branch, 'gh-pages')
  assert.equal(parsed.lastUpdate, Date.parse('2026-11-25T08:00:00.000Z'))

  const text = formatPublishFile({ remote: parsed.remote, branch: parsed.branch }, Date.parse('2026-11-25T09:00:00.000Z'))
  assert.equal(
    text,
    'remote: https://github.com/me/site.git\nbranch: gh-pages\nlastUpdate: 2026-11-25T09:00:00.000Z\n'
  )
})

test('.yic/publish: write creates the publish file and the self-ignoring .gitignore', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-yic-'))
  try {
    await writePublishFile(root, { remote: 'git@github.com:me/site.git', branch: 'main' })
    const publish = await fs.readFile(path.join(root, '.yic', 'publish'), 'utf8')
    assert.match(publish, /^remote: git@github\.com:me\/site\.git\nbranch: main\nlastUpdate: /u)
    assert.equal(await fs.readFile(path.join(root, '.yic', '.gitignore'), 'utf8'), '*\n')
    const reread = await readPublishFile(root)
    assert.equal(reread?.remote, 'git@github.com:me/site.git')
    assert.equal(reread?.branch, 'main')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
