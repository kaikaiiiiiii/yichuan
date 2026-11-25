/**
 * Platform unit tests: encrypted secret store + per-permission-item PAT manager.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
const ACCOUNT = 'acc-test'
import { createPatManager, UNVERIFIABLE_DETAIL } from '../credentials/patManager'
import { createSecretStore, SECRET_BACKEND_UNAVAILABLE } from '../credentials/secretStore'
import { YichuanError } from '../errors'
import type {
  GithubApi,
  GithubClientFactory,
  GithubClientOptions,
  SecretBackend,
  TokenScopes
} from '../ports'
import { PERMISSION_ITEMS, SECRET_KEYS } from '../types'
import type { GithubUser, PermissionItem, WorkflowRun } from '../types'
import { fixedClock } from '../util/clock'

async function tempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
}

/** Deterministic, reversible "safeStorage" stand-in for tests. */
function fakeBackend(options: { available?: boolean } = {}): SecretBackend & { raw: Map<string, string> } {
  const raw = new Map<string, string>()
  return {
    available: options.available !== false,
    raw,
    encrypt(plaintext: string): string {
      const cipher = Buffer.from(plaintext, 'utf8').toString('base64')
      raw.set(cipher, plaintext)
      return `enc:${cipher}`
    },
    decrypt(stored: string): string {
      if (!stored.startsWith('enc:')) throw new Error('bad ciphertext')
      const plaintext = raw.get(stored.slice(4))
      if (plaintext === undefined) throw new Error('unknown ciphertext')
      return plaintext
    }
  }
}

// ---------------------------------------------------------------------------
// secret store
// ---------------------------------------------------------------------------

test('secretStore: set/get/keys/remove never persist plaintext', async () => {
  const dir = await tempDir('bh-secrets')
  const backend = fakeBackend()
  const store = createSecretStore({ paths: { dataDir: dir }, backend, clock: fixedClock(1_700_000_000_000) })

  await store.set('token-a', 'super-secret-value')
  await store.set('token-b', 'another-secret')
  assert.equal(await store.get('token-a'), 'super-secret-value')
  assert.deepEqual(await store.keys(), ['token-a', 'token-b'])

  const raw = await fs.readFile(path.join(dir, 'secrets.json'), 'utf8')
  assert.ok(!raw.includes('super-secret-value'))
  assert.ok(!raw.includes('another-secret'))
  const parsed = JSON.parse(raw) as { schema: number; items: Record<string, string> }
  assert.equal(parsed.schema, 1)
  assert.ok(parsed.items['token-a']?.startsWith('enc:'))

  await store.remove('token-a')
  assert.equal(await store.get('token-a'), null)
  assert.deepEqual(await store.keys(), ['token-b'])
  assert.equal(await store.get('never-set'), null)

  // Corrupt ciphertext (e.g. from another machine) is reported as missing.
  const file = path.join(dir, 'secrets.json')
  const onDisk = JSON.parse(await fs.readFile(file, 'utf8')) as { schema: number; items: Record<string, string> }
  onDisk.items['token-b'] = 'enc:zzz-not-known'
  await fs.writeFile(file, JSON.stringify(onDisk), 'utf8')
  const store2 = createSecretStore({ paths: { dataDir: dir }, backend, clock: fixedClock(2) })
  assert.equal(await store2.get('token-b'), null)
})

test('secretStore: concurrent writes are serialised into one valid file', async () => {
  const dir = await tempDir('bh-secrets-concurrent')
  const backend = fakeBackend()
  const store = createSecretStore({ paths: { dataDir: dir }, backend, clock: fixedClock(1) })
  await Promise.all(Array.from({ length: 60 }, async (_, index) => store.set(`key-${index}`, `value-${index}`)))
  const keys = await store.keys()
  assert.equal(keys.length, 60)
  assert.equal(await store.get('key-59'), 'value-59')
  const parsed = JSON.parse(await fs.readFile(path.join(dir, 'secrets.json'), 'utf8')) as {
    schema: number
    items: Record<string, string>
  }
  assert.equal(parsed.schema, 1)
  assert.equal(Object.keys(parsed.items).length, 60)
  assert.ok(!JSON.stringify(parsed).includes('value-59'))
  const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('secretStore: unavailable backend never degrades to plaintext', async () => {
  const dir = await tempDir('bh-secrets-unavail')
  const backend = fakeBackend({ available: false })
  const store = createSecretStore({ paths: { dataDir: dir }, backend, clock: fixedClock(1) })
  assert.equal(await store.get('anything'), null)
  assert.deepEqual(await store.keys(), [])
  await assert.rejects(() => store.set('a', 'b'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'not_configured')
    assert.equal(err.message, SECRET_BACKEND_UNAVAILABLE)
    return true
  })
  await assert.rejects(() => store.remove('a'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'not_configured')
    return true
  })
  await assert.rejects(() => fs.access(path.join(dir, 'secrets.json')))
})

// ---------------------------------------------------------------------------
// PAT manager
// ---------------------------------------------------------------------------

interface FakeBehaviour {
  user: GithubUser
  scopes: TokenScopes
  authError?: YichuanError
  listWorkflowRuns?: () => Promise<WorkflowRun[]>
  getFile?: () => Promise<{ sha: string; content: Buffer } | null>
  calls?: string[]
}

const OCTOCAT: GithubUser = { login: 'octocat', id: 1, name: 'The Octocat', avatarUrl: null }

function makeGithubFactory(behaviours: Map<string, FakeBehaviour>): GithubClientFactory {
  return (options: GithubClientOptions): GithubApi => {
    const behaviour = behaviours.get(options.token)
    const calls = behaviour?.calls ?? []
    const client = {
      token: options.token,
      async getAuthenticatedUser(): Promise<GithubUser> {
        calls.push('getAuthenticatedUser')
        if (!behaviour) throw new YichuanError('auth', 'bad token')
        if (behaviour.authError) throw behaviour.authError
        return behaviour.user
      },
      async getTokenScopes(): Promise<TokenScopes> {
        calls.push('getTokenScopes')
        if (!behaviour) throw new YichuanError('auth', 'bad token')
        return behaviour.scopes
      },
      async listWorkflowRuns(): Promise<WorkflowRun[]> {
        calls.push('listWorkflowRuns')
        if (behaviour?.listWorkflowRuns) return behaviour.listWorkflowRuns()
        throw new YichuanError('auth', 'no actions read')
      },
      async getFile(): Promise<{ sha: string; content: Buffer } | null> {
        calls.push('getFile')
        if (behaviour?.getFile) return behaviour.getFile()
        throw new YichuanError('auth', 'no contents read')
      }
    }
    return client as unknown as GithubApi
  }
}

function classicBehaviour(scopes: string[]): FakeBehaviour {
  return {
    user: OCTOCAT,
    scopes: { scopes, acceptedScopes: null, authenticated: true },
    calls: []
  }
}

function managerFor(behaviours: Map<string, FakeBehaviour>, secretsMap: Map<string, string>, probeRepos?: Array<{ owner: string; repo: string }>) {
  const secrets = {
    async get(key: string) {
      return secretsMap.get(key) ?? null
    },
    async set(key: string, value: string) {
      secretsMap.set(key, value)
    },
    async remove(key: string) {
      secretsMap.delete(key)
    },
    async keys() {
      return [...secretsMap.keys()].sort()
    }
  }
  return createPatManager({
    accountId: ACCOUNT,
    secrets,
    githubFactory: makeGithubFactory(behaviours),
    clock: fixedClock(1_700_000_000_000),
    getApiBase: () => 'http://127.0.0.1:1',
    getProbeRepos: probeRepos === undefined ? undefined : async () => probeRepos
  })
}

function coveredState(states: Array<{ item: string; covered: boolean }>, item: string): boolean {
  return states.find((state) => state.item === item)?.covered === true
}

test('patManager: classic PAT scope mapping + per-item storage', async () => {
  const secrets = new Map<string, string>()
  const behaviours = new Map<string, FakeBehaviour>([['classic', classicBehaviour(['repo', 'delete_repo', 'workflow'])]])
  const manager = managerFor(behaviours, secrets)

  const report = await manager.submit('classic')
  assert.equal(report.user?.login, 'octocat')
  assert.equal(report.states.length, PERMISSION_ITEMS.length)
  assert.equal(report.checkedAt, 1_700_000_000_000)
  for (const item of PERMISSION_ITEMS) {
    assert.equal(coveredState(report.states, item), true, `${item} should be covered`)
    assert.equal(await manager.resolve(item), 'classic')
  }
  assert.deepEqual(
    [...secrets.keys()].sort(),
    PERMISSION_ITEMS.map((item) => SECRET_KEYS.patFor(ACCOUNT, item)).sort()
  )

  // Default submission is a single PAT shared by every item; an explicit
  // per-item submission overrides only that row.
  const fineSecrets = new Map<string, string>()
  const fineManager = managerFor(
    new Map([['classic', classicBehaviour(['repo'])]]),
    fineSecrets
  )
  const first = await fineManager.submit('classic')
  assert.equal(coveredState(first.states, 'repo.pull'), true)
  assert.ok(first.states.every((state) => state.checkedAt === 1_700_000_000_000))
  assert.equal(fineSecrets.size, PERMISSION_ITEMS.length, 'the default PAT backs every permission item')
  const second = await fineManager.submit('classic', 'repo.pull')
  assert.equal(coveredState(second.states, 'repo.pull'), true)
  assert.equal(second.states.find((state) => state.item === 'repo.pull')?.checkedAt, 1_700_000_000_000)
  assert.equal(fineSecrets.get(SECRET_KEYS.patFor(ACCOUNT, 'repo.pull')), 'classic')
  assert.equal(fineSecrets.size, PERMISSION_ITEMS.length, 'per-item submit does not remove the other keys')
})

test('patManager: resolve falls back to the github.read PAT', async () => {
  const secrets = new Map<string, string>()
  const manager = managerFor(new Map([['read-pat', classicBehaviour(['repo'])]]), secrets)
  await manager.submit('read-pat', 'github.read')
  await manager.submit('read-pat', 'repo.push')
  assert.equal(await manager.resolve('repo.push'), 'read-pat')
  assert.equal(await manager.resolve('repo.delete'), 'read-pat', 'falls back to github.read')
  secrets.delete(SECRET_KEYS.patFor(ACCOUNT, 'github.read'))
  assert.equal(await manager.resolve('repo.delete'), null)
})

test('patManager: fine-grained PAT probes reads and marks writes unverifiable', async () => {
  const secrets = new Map<string, string>()
  const behaviours = new Map<string, FakeBehaviour>([
    [
      'fine',
      {
        user: OCTOCAT,
        scopes: { scopes: null, acceptedScopes: null, authenticated: true },
        calls: [],
        listWorkflowRuns: async () => [],
        getFile: async () => null
      }
    ]
  ])
  const manager = managerFor(behaviours, secrets, [{ owner: 'octocat', repo: 'hello-world' }])
  const report = await manager.submit('fine')
  assert.equal(coveredState(report.states, 'github.read'), true)
  assert.equal(coveredState(report.states, 'repo.dispatch'), true)
  assert.equal(coveredState(report.states, 'repo.pull'), true)
  for (const item of ['repo.push', 'repo.create', 'repo.delete', 'branch.delete', 'relay.secret', 'relay.manage'] as const) {
    const state = report.states.find((entry) => entry.item === item)
    assert.equal(state?.covered, false, `${item} must not be guessed`)
    assert.equal(state?.detail, UNVERIFIABLE_DETAIL)
  }
  // Even unverifiable rows are backed by the default PAT (one PAT by default),
  // while the report keeps them marked as unverified rather than guessed.
  for (const item of PERMISSION_ITEMS) {
    assert.equal(secrets.get(SECRET_KEYS.patFor(ACCOUNT, item)), 'fine', `${item} is backed by the default PAT`)
    assert.equal(await manager.resolve(item), 'fine', `${item} resolves to the default PAT`)
  }
  // The probe used the first repo and only read endpoints.
  const calls = behaviours.get('fine')?.calls ?? []
  assert.ok(calls.includes('listWorkflowRuns'))
  assert.ok(calls.includes('getFile'))

  // A per-item override replaces just that row.
  const overrideSecrets = new Map<string, string>()
  const overrideManager = managerFor(behaviours, overrideSecrets, [{ owner: 'octocat', repo: 'hello-world' }])
  await overrideManager.submit('fine', 'repo.push')
  assert.equal(overrideSecrets.get(SECRET_KEYS.patFor(ACCOUNT, 'repo.push')), 'fine')
  assert.equal(overrideSecrets.size, 1, 'explicit submit touches only the requested item')
})

test('patManager: invalid PAT reported as auth; report(refresh) re-probes', async () => {
  const secrets = new Map<string, string>()
  const behaviours = new Map<string, FakeBehaviour>([['good', classicBehaviour(['repo'])]])
  const manager = managerFor(behaviours, secrets)
  await manager.submit('good')
  const refreshCountBefore = (behaviours.get('good')?.calls ?? []).filter((call) => call === 'getAuthenticatedUser').length
  await manager.report(true)
  const refreshCountAfter = (behaviours.get('good')?.calls ?? []).filter((call) => call === 'getAuthenticatedUser').length
  assert.equal(refreshCountAfter, refreshCountBefore + 1)

  await assert.rejects(() => manager.submit('unknown'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'auth')
    return true
  })
})

test('patManager: idempotent removeAll + invalidate drops dead PATs', async () => {
  const secrets = new Map<string, string>()
  const behaviours = new Map<string, FakeBehaviour>([
    ['pat-a', classicBehaviour(['repo'])],
    ['pat-b', classicBehaviour(['repo'])]
  ])
  const manager = managerFor(behaviours, secrets)
  await manager.submit('pat-a', 'repo.push')
  await manager.submit('pat-b', 'repo.pull')
  assert.equal(secrets.size, 2)

  // pat-b stops authenticating: invalidate removes just that key.
  behaviours.set('pat-b', {
    user: OCTOCAT,
    scopes: { scopes: null, acceptedScopes: null, authenticated: false },
    authError: new YichuanError('auth', 'revoked')
  })
  await manager.invalidate('repo.pull')
  assert.equal(secrets.has(SECRET_KEYS.patFor(ACCOUNT, 'repo.pull')), false)
  assert.equal(secrets.has(SECRET_KEYS.patFor(ACCOUNT, 'repo.push')), true)
  const statuses = await manager.statuses()
  assert.equal(statuses.find((state) => state.item === 'repo.pull')?.covered, false)

  await manager.removeAll()
  assert.equal(secrets.size, 0)
  assert.ok((await manager.statuses()).every((state) => state.covered === false))
  assert.equal(await manager.resolve('repo.push'), null)
})
