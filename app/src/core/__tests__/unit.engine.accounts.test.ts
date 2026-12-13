/**
 * Multi-account behaviour (D66).
 *
 * One human, several GitHub logins. Accounts exist to isolate three things —
 * PATs, the relay repo and the cached remote list — while local libraries stay
 * global. These tests drive the service API the settings screen uses.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createE2eHarness, until } from '../testing/harness'
import { SECRET_KEYS } from '../types'
import type { AccountView } from '../types'
import { createSecretStore } from '../credentials/secretStore'

const PREFIX = 'acc-'

test('accounts: add creates an empty slot and makes it active', async () => {
  const h = await createE2eHarness()
  try {
    const before: AccountView[] = await h.service.listAccounts()
    assert.equal(before.length, 1, 'the harness starts with one account')

    const after: AccountView[] = await h.service.addAccount('二号')
    assert.equal(after.length, 2)
    const added = after.find((account: AccountView) => account.label === '二号')
    assert.ok(added !== undefined)
    assert.ok(added.id.startsWith(PREFIX))
    assert.equal(added.login, null, 'a fresh account has no login until a PAT is probed')
    assert.equal(added.hasPat, false)
    assert.equal(added.active, true)
    assert.equal(after.filter((account: AccountView) => account.active).length, 1, 'exactly one account is active')

    const snapshot = await h.service.snapshot()
    assert.equal(snapshot.github.activeAccountId, added.id)
    assert.equal(snapshot.github.user, null, 'the active identity follows the account')
  } finally {
    await h.cleanup()
  }
})

test('accounts: PATs are namespaced per account and never leak across', async () => {
  const h = await createE2eHarness()
  try {
    const first = (await h.service.listAccounts())[0]
    assert.ok(first !== undefined)

    const accounts: AccountView[] = await h.service.addAccount()
    const second = accounts.find((account: AccountView) => account.id !== first.id)
    assert.ok(second !== undefined)

    await h.service.submitPat('ghp_second_account_token')
    // The new token is stored under the new account only.
    const fresh = createSecretStore({ paths: { dataDir: h.paths.dataDir }, backend: h.secretBackend, clock: h.clock })
    const keys = await fresh.keys()
    assert.ok(keys.includes(SECRET_KEYS.patFor(second.id, 'github.read')))
    assert.equal(
      await fresh.get(SECRET_KEYS.patFor(first.id, 'github.read')),
      'test-pat',
      'the first account keeps its own token'
    )

    // Switching back restores the first identity and its probe result.
    await h.service.switchAccount(first.id)
    // D106: the first snapshot serves the persisted report; the live probe lands
    // in the background, so wait for it instead of assuming a synchronous probe.
    const snapshot = await until(async () => {
      const current = await h.service.snapshot()
      return current.github.user?.login === 'tester' ? current : null
    })
    const restored = snapshot.github.accounts.find((account: AccountView) => account.id === first.id)
    assert.equal(restored?.hasPat, true)
  } finally {
    await h.cleanup()
  }
})

test('accounts: rename changes the display name but not the login', async () => {
  const h = await createE2eHarness()
  try {
    const first = (await h.service.listAccounts())[0]
    assert.ok(first !== undefined)
    const renamed: AccountView[] = await h.service.renameAccount(first.id, '  主力账号  ')
    const target = renamed.find((account: AccountView) => account.id === first.id)
    assert.equal(target?.label, '主力账号')
    assert.equal(target?.displayName, '主力账号')
    assert.equal(target?.login, 'tester', 'the login always comes from the PAT probe')

    // An empty name falls back to the login.
    const cleared: AccountView[] = await h.service.renameAccount(first.id, '   ')
    assert.equal(cleared.find((account: AccountView) => account.id === first.id)?.displayName, 'tester')
  } finally {
    await h.cleanup()
  }
})

test('accounts: removing an account drops its secrets and moves the active pointer', async () => {
  const h = await createE2eHarness()
  try {
    const first = (await h.service.listAccounts())[0]
    assert.ok(first !== undefined)
    const accounts: AccountView[] = await h.service.addAccount('临时')
    const second = accounts.find((account: AccountView) => account.id !== first.id)
    assert.ok(second !== undefined)
    await h.service.submitPat('ghp_temporary')
    const before = createSecretStore({ paths: { dataDir: h.paths.dataDir }, backend: h.secretBackend, clock: h.clock })
    assert.ok((await before.keys()).includes(SECRET_KEYS.patFor(second.id, 'github.read')))

    const remaining: AccountView[] = await h.service.removeAccount(second.id)
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0]?.id, first.id)
    assert.equal(remaining[0]?.active, true, 'the surviving account becomes active')

    const fresh = createSecretStore({ paths: { dataDir: h.paths.dataDir }, backend: h.secretBackend, clock: h.clock })
    const keys = await fresh.keys()
    assert.equal(
      keys.some((key: string) => key.startsWith(SECRET_KEYS.patPrefixFor(second.id))),
      false,
      'the removed account leaves no PAT behind'
    )
    assert.equal(keys.includes(SECRET_KEYS.relayKeyFor(second.id)), false)
  } finally {
    await h.cleanup()
  }
})

test('accounts: switching to an unknown id is rejected', async () => {
  const h = await createE2eHarness()
  try {
    await assert.rejects(() => h.service.switchAccount('acc-missing'), /不存在/u)
  } finally {
    await h.cleanup()
  }
})

test('accounts: the persisted last-check time does not change when switching away', async () => {
  const h = await createE2eHarness()
  try {
    const first = (await h.service.listAccounts())[0]
    assert.ok(first !== undefined)
    const sixDaysAgo = h.clock.now() - 6 * 24 * 60 * 60_000
    const config = await h.configStore.load()
    await h.configStore.save({
      ...config,
      github: {
        ...config.github,
        accounts: config.github.accounts.map((account) =>
          account.id === first.id ? { ...account, lastCheckedAt: sixDaysAgo } : account
        )
      }
    })

    // Opening the active account schedules the live probe; the persisted value is
    // served first (D106), so wait for the background probe to land.
    await until(async () => {
      const current = await h.service.snapshot()
      const account = current.github.accounts.find((entry) => entry.id === first.id)
      return (account?.lastCheckedAt ?? 0) > sixDaysAgo
    })
    const firstSnapshot = await h.service.snapshot()
    const activeFirst = firstSnapshot.github.accounts.find((account) => account.id === first.id)
    assert.ok(activeFirst?.lastCheckedAt && activeFirst.lastCheckedAt > sixDaysAgo)

    // Switch to another account. The first account must keep the new value,
    // not fall back to the stale stored one.
    await h.service.addAccount('second')
    const secondSnapshot = await h.service.snapshot()
    const inactiveFirst = secondSnapshot.github.accounts.find((account) => account.id === first.id)
    assert.equal(inactiveFirst?.lastCheckedAt, activeFirst.lastCheckedAt)

    await h.service.switchAccount(first.id)
    const switchedBack = await h.service.snapshot()
    const activeAgain = switchedBack.github.accounts.find((account) => account.id === first.id)
    assert.equal(activeAgain?.lastCheckedAt, activeFirst.lastCheckedAt)
  } finally {
    await h.cleanup()
  }
})

test('accounts: a snapshot racing with account creation never files the probe under the new account', async () => {
  const h = await createE2eHarness()
  try {
    // A cold probe (the first snapshot of a PAT never probed in this process)
    // awaits the network. Adding an account in that window used to make the
    // service infer the target account from "who is active now".
    const racingSnapshot = h.service.snapshot()
    const adding = h.service.addAccount('second')
    const [, views] = await Promise.all([racingSnapshot, adding])

    const second = views.find((account) => account.label === 'second')
    assert.ok(second !== undefined)
    assert.equal(second.login, null, 'a fresh account must not inherit the other account login')
    assert.equal(second.hasPat, false)
    assert.equal(second.lastCheckedAt, null, 'a fresh account must not inherit the other account check time')
    assert.equal(
      second.permissions.some((state) => state.covered),
      false,
      'a fresh account must not inherit the other account permissions'
    )

    // The write must not have landed on disk either.
    const stored = await h.configStore.load()
    const storedSecond = stored.github.accounts.find((account) => account.id === second.id)
    assert.ok(storedSecond !== undefined)
    assert.equal(storedSecond.user, null)
    assert.equal(storedSecond.lastCheckedAt, null)
    assert.equal(storedSecond.permissions.some((state) => state.covered), false)

    // The active account still has no identity, so the sidebar stays honest.
    const after = await h.service.snapshot()
    assert.equal(after.github.user, null)
    assert.equal(after.configured.github, false)
  } finally {
    await h.cleanup()
  }
})
