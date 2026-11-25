/**
 * v1 → v2 credential migration (D66).
 *
 * The old layout kept every PAT in one flat namespace and the relay key under a
 * fixed name; accounts namespace both. Losing these on upgrade would silently
 * sign the user out, so the move is covered by its own test.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { migrateLegacySecrets } from '../credentials/legacyMigration'
import type { SecretStore } from '../ports'
import { PERMISSION_ITEMS, SECRET_KEYS } from '../types'

function memoryStore(initial: Record<string, string> = {}): SecretStore {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    async get(key) {
      return map.get(key) ?? null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    },
    async keys() {
      return [...map.keys()].sort()
    }
  }
}

test('legacy migration: moves PATs and the relay key under the account', async () => {
  const store = memoryStore({
    [`${SECRET_KEYS.legacyPatPrefix}github.read`]: 'classic-read',
    [`${SECRET_KEYS.legacyPatPrefix}repo.push`]: 'classic-push',
    [SECRET_KEYS.legacyRelayKey]: 'relay-key-32-bytes',
    [SECRET_KEYS.onedriveTokens]: 'od-tokens'
  })
  const result = await migrateLegacySecrets(store, 'acc-legacy')
  assert.deepEqual(result, { pats: 2, relay: true })

  assert.equal(await store.get(SECRET_KEYS.patFor('acc-legacy', 'github.read')), 'classic-read')
  assert.equal(await store.get(SECRET_KEYS.patFor('acc-legacy', 'repo.push')), 'classic-push')
  assert.equal(await store.get(SECRET_KEYS.relayKeyFor('acc-legacy')), 'relay-key-32-bytes')

  const keys = await store.keys()
  assert.equal(
    keys.some((key) => key.startsWith(SECRET_KEYS.legacyPatPrefix)),
    false,
    'no flat PAT keys survive'
  )
  assert.equal(keys.includes(SECRET_KEYS.legacyRelayKey), false)
  assert.equal(keys.includes(SECRET_KEYS.onedriveTokens), true, 'OneDrive tokens are untouched')
})

test('legacy migration: is a no-op on a clean store (and on a second run)', async () => {
  const clean = memoryStore()
  assert.deepEqual(await migrateLegacySecrets(clean, 'acc-1'), { pats: 0, relay: false })

  const store = memoryStore({ [`${SECRET_KEYS.legacyPatPrefix}repo.pull`]: 'pull-token' })
  const first = await migrateLegacySecrets(store, 'acc-1')
  assert.equal(first.pats, 1)
  const second = await migrateLegacySecrets(store, 'acc-1')
  assert.deepEqual(second, { pats: 0, relay: false }, 'the second run finds nothing left to move')
  assert.equal(await store.get(SECRET_KEYS.patFor('acc-1', 'repo.pull')), 'pull-token')
})

test('legacy migration: every permission item can be carried over', async () => {
  const initial: Record<string, string> = {}
  for (const item of PERMISSION_ITEMS) initial[`${SECRET_KEYS.legacyPatPrefix}${item}`] = `pat-${item}`
  const store = memoryStore(initial)
  const result = await migrateLegacySecrets(store, 'acc-1')
  assert.equal(result.pats, PERMISSION_ITEMS.length)
  for (const item of PERMISSION_ITEMS) {
    assert.equal(await store.get(SECRET_KEYS.patFor('acc-1', item)), `pat-${item}`)
  }
})
