/**
 * Platform unit tests: config defaults + atomic store / migration / validation.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { ADVANCED_DEFAULTS, defaultAccount, defaultConfig, ONEDRIVE_DEFAULTS, PROXY_DEFAULTS } from '../config/defaults'
import { chromiumProxyFor } from '../config/proxy'
import { BUILTIN_OD_CLIENT_ID } from '../config/builtin'
import { LEGACY_ACCOUNT_ID } from '../credentials/accountId'
import { createConfigStore, validateConfig } from '../config/store'
import { YichuanError } from '../errors'
import { fixedClock } from '../util/clock'

async function tempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
}

test('config defaults: API/OneDrive/relay/advanced values', () => {
  const config = defaultConfig()
  assert.equal(config.schema, 1)
  assert.equal(config.github.apiBase, 'https://api.github.com')
  assert.deepEqual(config.github.accounts, [], 'a fresh install starts with no account')
  assert.equal(config.github.activeAccountId, null)
  assert.equal(config.onedrive.tenant, ONEDRIVE_DEFAULTS.tenant)
  assert.equal(config.onedrive.graphBase, 'https://graph.microsoft.com/v1.0')
  assert.equal(config.onedrive.loginBase, 'https://login.microsoftonline.com')
  assert.deepEqual(config.advanced, { ...ADVANCED_DEFAULTS })
  assert.equal(config.advanced.maxConcurrentTasks, 10)
  assert.equal(config.notifications.enabled, true)

  const overridden = defaultConfig({ apiBase: 'http://127.0.0.1:1234' })
  assert.equal(overridden.github.apiBase, 'http://127.0.0.1:1234')
})

test('config defaults: OneDrive client id is hard-coded, not read from env', () => {
  const previous = process.env.YICHUAN_OD_CLIENT_ID
  process.env.YICHUAN_OD_CLIENT_ID = 'client-abc'
  try {
    assert.equal(defaultConfig().onedrive.clientId, BUILTIN_OD_CLIENT_ID)
  } finally {
    if (previous === undefined) delete process.env.YICHUAN_OD_CLIENT_ID
    else process.env.YICHUAN_OD_CLIENT_ID = previous
  }
  assert.equal(defaultConfig().onedrive.clientId, BUILTIN_OD_CLIENT_ID)
})

test('config store: a persisted clientId is overwritten by the built-in app id', async () => {
  const dir = await tempDir('yichuan-cfg-builtin')
  const file = path.join(dir, 'config.json')
  await fs.writeFile(file, JSON.stringify({ schema: 1, onedrive: { clientId: 'user-supplied' } }), 'utf8')
  try {
    const store = createConfigStore({ configFile: file }, fixedClock(1))
    const config = await store.load()
    assert.equal(config.onedrive.clientId, BUILTIN_OD_CLIENT_ID)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('config store: load creates defaults, save is atomic, update deep-merges', async () => {
  const dir = await tempDir('bh-config')
  const file = path.join(dir, 'config.json')
  const store = createConfigStore({ configFile: file }, fixedClock(1_700_000_000_000))

  const loaded = await store.load()
  assert.equal(loaded.schema, 1)
  assert.equal(store.get().github.accounts.length, 0)
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), loaded)

  const updated = await store.update({
    advanced: { pollIntervalMs: 1234, maxConcurrentTasks: 4 },
    workspace: { roots: ['C:\\work'] }
  })
  assert.equal(updated.advanced.pollIntervalMs, 1234)
  assert.equal(updated.advanced.maxConcurrentTasks, 4)
  // Untouched siblings survive the deep merge.
  assert.equal(updated.advanced.uploadChunkSize, ADVANCED_DEFAULTS.uploadChunkSize)
  assert.deepEqual(updated.workspace.roots, ['C:\\work'])
  assert.equal(store.get().advanced.pollIntervalMs, 1234)
  const onDisk = JSON.parse(await fs.readFile(file, 'utf8')) as { advanced: { pollIntervalMs: number } }
  assert.equal(onDisk.advanced.pollIntervalMs, 1234)

  // Arrays are replaced wholesale (accounts included).
  const account = defaultAccount('acc-1', 'me')
  account.permissions = [{ item: 'github.read', covered: true, checkedAt: 5, detail: 'ok' }]
  const withAccount = await store.update({ github: { accounts: [account], activeAccountId: 'acc-1' } })
  assert.equal(withAccount.github.accounts.length, 1)
  assert.equal(withAccount.github.activeAccountId, 'acc-1')
  assert.equal(withAccount.github.accounts[0]?.permissions[0]?.covered, true)

  // No temp files left behind.
  const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('config store: rejects invalid values with invalid_request', async () => {
  const dir = await tempDir('bh-config-invalid')
  const store = createConfigStore({ configFile: path.join(dir, 'config.json') }, fixedClock(1))
  await store.load()

  await assert.rejects(() => store.update({ advanced: { pollIntervalMs: 0 } }), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'invalid_request')
    return true
  })
  await assert.rejects(
    () => store.update({ github: { accounts: [{ ...defaultAccount('acc-1'), relay: { ...defaultAccount('acc-1').relay, branch: '  ' } }] } }),
    (err: unknown) => {
      assert.ok(err instanceof YichuanError)
      assert.equal(err.errorClass, 'invalid_request')
      return true
    }
  )
  await assert.rejects(() => store.update({ github: { activeAccountId: 'nope' } }), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'invalid_request')
    return true
  })
  await assert.rejects(() => store.update({ advanced: { uploadChunkSize: 1000 } }), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'invalid_request')
    return true
  })
  await assert.rejects(() => store.update({ advanced: { maxConcurrentTasks: 0 } }), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'invalid_request')
    return true
  })
  await assert.rejects(() => store.update({ advanced: { maxConcurrentTasks: 101 } }), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'invalid_request')
    return true
  })

  const broken = defaultConfig()
  broken.advanced.httpPort = 70000
  assert.throws(() => validateConfig(broken), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'invalid_request')
    return true
  })
})

test('config store: corrupt file falls back to defaults and backs up', async () => {
  const dir = await tempDir('bh-config-corrupt')
  const file = path.join(dir, 'config.json')
  await fs.writeFile(file, '{broken json', 'utf8')
  const store = createConfigStore({ configFile: file }, fixedClock(1))
  const config = await store.load()
  assert.equal(config.github.accounts.length, 0)
  const backup = await fs.readFile(`${file}.bad`, 'utf8')
  assert.equal(backup, '{broken json')
})

test('config store: migrates a v1 single-account file into one account (D66)', async () => {
  const dir = await tempDir('bh-config-partial')
  const file = path.join(dir, 'config.json')
  await fs.writeFile(
    file,
    JSON.stringify({
      schema: 1,
      github: {
        user: { login: 'tester', id: 1, name: 'Tester', avatarUrl: null },
        permissions: [{ item: 'github.read', covered: true, checkedAt: 1, detail: null }]
      },
      relay: { branch: 'trunk' }
    }),
    'utf8'
  )
  const store = createConfigStore({ configFile: file }, fixedClock(1))
  const config = await store.load()
  assert.equal(config.github.accounts.length, 1, 'the single v1 identity becomes account #1')
  const account = config.github.accounts[0]
  assert.ok(account !== undefined)
  assert.equal(account.id, LEGACY_ACCOUNT_ID)
  assert.equal(account.user?.login, 'tester')
  assert.equal(account.relay.branch, 'trunk')
  assert.equal(account.relay.visibility, 'public')
  assert.deepEqual(config.github.activeAccountId, account.id)
  assert.equal(account.permissions.length, 9, 'permission rows normalised to every item')
  assert.equal((config as unknown as Record<string, unknown>).relay, undefined, 'top-level relay is gone')
  assert.equal(config.advanced.pollIntervalMs, ADVANCED_DEFAULTS.pollIntervalMs)
})

test('config store: concurrent updates are serialised (no lost updates)', async () => {
  const dir = await tempDir('bh-config-concurrent')
  const file = path.join(dir, 'config.json')
  const store = createConfigStore({ configFile: file }, fixedClock(1))
  await store.load()

  // Alternate between two independent keys: without a serialised
  // read-merge-write cycle one of the two last values can be lost.
  await Promise.all(
    Array.from({ length: 40 }, async (_, index) => {
      if (index % 2 === 0) {
        await store.update({ github: { apiBase: `http://api-${index}` } })
      } else {
        await store.update({ workspace: { roots: [`C:\\work-${index}`] } })
      }
    })
  )
  const config = store.get()
  assert.equal(config.github.apiBase, 'http://api-38')
  assert.deepEqual(config.workspace.roots, ['C:\\work-39'])
  const onDisk = JSON.parse(await fs.readFile(file, 'utf8')) as {
    github: { apiBase: string }
    workspace: { roots: string[] }
  }
  assert.equal(onDisk.github.apiBase, 'http://api-38')
  assert.deepEqual(onDisk.workspace.roots, ['C:\\work-39'])
  const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp') || name.endsWith('.bad'))
  assert.deepEqual(leftovers, [])
})

test('config store: future schema is refused instead of rewritten', async () => {
  const dir = await tempDir('bh-config-schema')
  const file = path.join(dir, 'config.json')
  await fs.writeFile(file, JSON.stringify({ schema: 99 }), 'utf8')
  const store = createConfigStore({ configFile: file }, fixedClock(1))
  await assert.rejects(() => store.load(), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'unsupported')
    return true
  })
})

test('config defaults: proxy follows the system until the user chooses otherwise (D109)', () => {
  const config = defaultConfig()
  assert.deepEqual(config.proxy, PROXY_DEFAULTS)
  assert.equal(config.proxy.mode, 'system')
})

test('config store: a config written before D109 loads with the default proxy', async () => {
  const dir = await tempDir('bh-config-proxy-legacy')
  const file = path.join(dir, 'config.json')
  await fs.writeFile(file, JSON.stringify({ schema: 1, notifications: { enabled: false } }), 'utf8')
  const store = createConfigStore({ configFile: file }, fixedClock(1))
  const loaded = await store.load()
  assert.deepEqual(loaded.proxy, PROXY_DEFAULTS)
  assert.equal(loaded.notifications.enabled, false)
})

test('config validation: proxy mode and port are checked (D109)', () => {
  const expectDetail = (action: () => void, pattern: RegExp): void => {
    assert.throws(action, (err: unknown) => {
      assert.ok(err instanceof YichuanError)
      assert.match(String((err as YichuanError).detail), pattern)
      return true
    })
  }
  const bad = defaultConfig()
  bad.proxy = { mode: 'pac' as never, host: '', port: 0 }
  expectDetail(() => validateConfig(bad), /proxy\.mode/u)

  const badPort = defaultConfig()
  badPort.proxy = { mode: 'manual', host: '127.0.0.1', port: 70000 }
  expectDetail(() => validateConfig(badPort), /proxy\.port/u)

  const ok = defaultConfig()
  ok.proxy = { mode: 'manual', host: '127.0.0.1', port: 7890 }
  assert.doesNotThrow(() => validateConfig(ok))
})

test('proxy mapping: system / direct / manual, incomplete manual falls back to system (D109)', () => {
  assert.deepEqual(chromiumProxyFor({ mode: 'system', host: '', port: 0 }), { mode: 'system' })
  assert.deepEqual(chromiumProxyFor({ mode: 'direct', host: '', port: 0 }), { mode: 'direct' })
  assert.deepEqual(chromiumProxyFor({ mode: 'manual', host: '127.0.0.1', port: 7890 }), {
    mode: 'fixed_servers',
    proxyRules: '127.0.0.1:7890'
  })
  assert.deepEqual(chromiumProxyFor({ mode: 'manual', host: '  ', port: 7890 }), { mode: 'system' })
  assert.deepEqual(chromiumProxyFor({ mode: 'manual', host: 'proxy.local', port: 0 }), { mode: 'system' })
  assert.deepEqual(chromiumProxyFor(undefined), { mode: 'system' })
})
