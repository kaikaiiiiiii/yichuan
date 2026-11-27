/**
 * Unit tests for the generic test doubles (`fakeClock`, `fakeOpener`,
 * `fakeSecretBackend`) and the temp-dir helper (`createTempPaths`) — including
 * that the JSONL logger really writes under the temp `logDir` and that
 * `cleanup()` removes the whole tree.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'
import type { AppPaths } from '../ports'
import { createLogger } from '../util/logger'
import { createFakeClock } from '../testing/fakeClock'
import { createFakeOpener } from '../testing/fakeOpener'
import {
  createFakeSecretBackend,
  createMemorySecretBackend,
  createMemorySecretStore
} from '../testing/fakeSecretBackend'
import { createTempPaths } from '../testing/tempPaths'

test('temp paths: full AppPaths, log dir and recursive cleanup', async () => {
  const temp = await createTempPaths('yichuan-unit-')
  try {
    const paths: AppPaths = temp.paths
    assert.equal(paths.dataDir, temp.root)
    assert.equal(paths.configFile, path.join(temp.root, 'config.json'))
    assert.equal(paths.indexFile, path.join(temp.root, 'index.json'))
    assert.equal(paths.tasksFile, path.join(temp.root, 'tasks.json'))
    assert.equal(paths.databaseFile, path.join(temp.root, 'yichuan.db'))
    assert.equal(paths.serviceFile, path.join(temp.root, 'service.json'))
    assert.equal(paths.packagesDir, path.join(temp.root, 'packages'))
    assert.equal(paths.logFile, path.join(paths.logDir, 'app.jsonl'))
    assert.equal(paths.relayTemplateDir.endsWith('relay'), true)

    const logStat = await fs.stat(paths.logDir)
    assert.equal(logStat.isDirectory(), true)
    const packagesStat = await fs.stat(paths.packagesDir)
    assert.equal(packagesStat.isDirectory(), true)

    // The JSONL logger writes under the temp logDir and keeps the file there.
    const clock = createFakeClock(1_700_000_000_000)
    const logger = createLogger({ file: paths.logFile, clock })
    logger.info('unit', 'first', { n: 1 })
    logger.warn('unit', 'second')
    await new Promise((resolve) => setTimeout(resolve, 150))
    const text = await fs.readFile(paths.logFile, 'utf8')
    const lines = text.split('\n').filter((line) => line.length > 0)
    assert.equal(lines.length, 2)
    const first = JSON.parse(lines[0] as string) as { at: number; level: string; category: string; message: string; data?: { n: number } }
    assert.equal(first.at, 1_700_000_000_000)
    assert.equal(first.level, 'info')
    assert.equal(first.message, 'first')
    assert.deepEqual(first.data, { n: 1 })
    assert.equal(logger.recent(1).length, 1)
    assert.equal(logger.recent(1)[0]?.message, 'second')

    await fs.writeFile(path.join(paths.packagesDir, 'scratch.bin'), Buffer.from('x'))
  } finally {
    await temp.cleanup()
  }
  await assert.rejects(() => fs.stat(temp.root), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
})

test('fake clock: now/iso/advance/set', () => {
  const clock = createFakeClock(0)
  assert.equal(clock.now(), 0)
  assert.equal(clock.iso(), '1970-01-01T00:00:00.000Z')
  assert.equal(clock.advance(1500), 1500)
  assert.equal(clock.now(), 1500)
  assert.equal(clock.ms, 1500)
  clock.set(86_400_000)
  assert.equal(clock.iso(), '1970-01-02T00:00:00.000Z')
})

test('fake opener: records URLs and runs the onOpen hook', async () => {
  const seen: string[] = []
  const opener = createFakeOpener({ onOpen: (url) => void seen.push(`hook:${url}`) })
  await opener.open('https://login.example/authorize?state=s1')
  await opener.open('https://login.example/authorize?state=s2')
  assert.deepEqual(opener.opened, ['https://login.example/authorize?state=s1', 'https://login.example/authorize?state=s2'])
  assert.equal(opener.last(), 'https://login.example/authorize?state=s2')
  assert.equal(seen.length, 2)

  opener.failNextWith = new Error('no browser')
  await assert.rejects(() => opener.open('https://login.example/again'), /no browser/)
  assert.equal(opener.opened.length, 2)
})

test('fake secret backend: reversible, no plaintext on disk, memory variant', () => {
  const backend = createFakeSecretBackend('unit-test-key')
  assert.equal(backend.available, true)
  const plaintext = 'ghp_secret_token_value_1234567890'
  const stored = backend.encrypt(plaintext)
  assert.notEqual(stored, plaintext)
  assert.equal(stored.includes(plaintext), false)
  assert.equal(backend.decrypt(stored), plaintext)
  // Random-looking input still round-trips.
  const unicode = '令牌-🔐-value'
  assert.equal(backend.decrypt(backend.encrypt(unicode)), unicode)

  const memory = createMemorySecretBackend()
  const token = memory.encrypt('another-secret')
  assert.equal(token.includes('another-secret'), false)
  assert.equal(memory.decrypt(token), 'another-secret')
  assert.deepEqual(memory.peek(), ['another-secret'])
})

test('memory secret store: get/set/remove/keys', async () => {
  const store = createMemorySecretStore()
  assert.equal(await store.get('github.pat.repo.push'), null)
  await store.set('github.pat.repo.push', 'test-pat')
  await store.set('relay.yicKey', 'yic-key')
  assert.equal(await store.get('github.pat.repo.push'), 'test-pat')
  assert.deepEqual((await store.keys()).sort(), ['github.pat.repo.push', 'relay.yicKey'])
  await store.remove('relay.yicKey')
  assert.equal(await store.get('relay.yicKey'), null)
  assert.deepEqual(await store.keys(), ['github.pat.repo.push'])
})
