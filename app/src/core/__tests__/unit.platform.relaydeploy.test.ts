/**
 * Platform unit tests: relay template loader + deployer (fake GitHub/secret
 * store). Also loads the *real* `relay/` directory when the relay developer has
 * produced it, so template drift is caught without copying files.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { BighubError } from '../errors'
import { openBox } from '../github/sodium'
import type {
  GithubApi,
  GithubClientFactory,
  GithubClientOptions,
  Logger,
  PatManager,
  RelayTemplate,
  RelayTemplateLoader,
  SecretStore
} from '../ports'
import { createRelayDeployer } from '../relaydeploy/deployer'
import { createTemplateLoader } from '../relaydeploy/template'
import { SECRET_KEYS } from '../types'
import type { PermissionItem, RelaySummary } from '../types'
import { fixedClock } from '../util/clock'
import { ensureDir } from '../util/json'

async function tempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

const WORKFLOW_YML = 'name: kg\non:\n  workflow_dispatch:\n    inputs:\n      task:\n        required: true\n'

async function makeTemplate(base: string): Promise<void> {
  await ensureDir(path.join(base, '.github', 'workflows'))
  await ensureDir(path.join(base, 'relay', 'kinds'))
  await ensureDir(path.join(base, 'relay', 'test'))
  await ensureDir(path.join(base, 'node_modules'))
  await fs.writeFile(path.join(base, '.github', 'workflows', 'kg.yml'), WORKFLOW_YML, 'utf8')
  await fs.writeFile(
    path.join(base, 'relay', 'version.mjs'),
    'export const RELAY_VERSION = 3\nexport const MANIFEST_SCHEMA = 1\n',
    'utf8'
  )
  await fs.writeFile(path.join(base, 'relay', 'main.mjs'), 'export const main = 1\n', 'utf8')
  await fs.writeFile(path.join(base, 'relay', 'kinds', 'doctor.mjs'), 'export const doctor = 1\n', 'utf8')
  // Must all be excluded:
  await fs.writeFile(path.join(base, 'relay', 'main.test.mjs'), 'test\n', 'utf8')
  await fs.writeFile(path.join(base, 'relay', 'test', 'foo.mjs'), 'test\n', 'utf8')
  await fs.writeFile(path.join(base, 'node_modules', 'dep.mjs'), 'dep\n', 'utf8')
}

// ---------------------------------------------------------------------------
// Template loader
// ---------------------------------------------------------------------------

test('template loader: reads the dev template tree, excludes tests/node_modules', async (t) => {
  const dir = await tempDir('bh-template')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const devDir = path.join(dir, 'relay')
  await makeTemplate(devDir)

  const loader = createTemplateLoader({ devDir })
  const template = await loader.load()
  assert.equal(template.version, 3)
  assert.equal(template.schema, 1)
  assert.deepEqual(
    template.files.map((file) => file.path),
    ['.github/workflows/kg.yml', 'relay/kinds/doctor.mjs', 'relay/main.mjs', 'relay/version.mjs']
  )
  const workflow = template.files.find((file) => file.path === '.github/workflows/kg.yml')
  assert.equal(workflow?.content.toString('utf8'), WORKFLOW_YML)
  assert.equal(workflow?.executable, true)
  // Cached: repeated load returns the same object.
  assert.equal(await loader.load(), template)
})

test('template loader: resources/relay-template fallback and missing-template error', async (t) => {
  const dir = await tempDir('bh-template-res')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const resourcesDir = path.join(dir, 'resources')
  await makeTemplate(path.join(resourcesDir, 'relay-template'))

  const loader = createTemplateLoader({ devDir: path.join(dir, 'does-not-exist'), resourcesDir })
  const template = await loader.load()
  assert.equal(template.version, 3)
  assert.ok(template.files.length > 0)

  const missing = createTemplateLoader({ devDir: path.join(dir, 'nope'), resourcesDir: path.join(dir, 'also-nope') })
  await assert.rejects(() => missing.load(), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.equal(err.errorClass, 'not_configured')
    assert.match(err.message, /替身模板/u)
    return true
  })
})

test('template loader: loads the real repository relay/ template when present', async (t) => {
  const realRelayDir = path.resolve(__dirname, '..', '..', '..', 'relay')
  const versionFile = path.join(realRelayDir, 'relay', 'version.mjs')
  if (!(await pathExists(versionFile))) {
    t.skip(`real relay template not present yet: ${versionFile}`)
    return
  }
  const loader = createTemplateLoader({ devDir: realRelayDir })
  const template = await loader.load()
  assert.ok(template.version > 0, 'RELAY_VERSION parsed from relay/version.mjs')
  assert.ok(template.schema > 0, 'MANIFEST_SCHEMA parsed from relay/version.mjs')
  assert.ok(template.files.some((file) => file.path === '.github/workflows/kg.yml'))
  assert.ok(template.files.some((file) => file.path === 'relay/main.mjs'))
  assert.ok(template.files.every((file) => !file.path.includes('node_modules') && !file.path.endsWith('.test.mjs')))
})

// ---------------------------------------------------------------------------
// Deployer fakes
// ---------------------------------------------------------------------------

const SEALED_PK = 'j0DFrbaPJWJK5bIU6nZ6bslNgp09e14a0bpvPiE4KF8='
const SEALED_SK = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='

const TEMPLATE: RelayTemplate = {
  version: 3,
  schema: 1,
  files: [
    { path: '.github/workflows/kg.yml', content: Buffer.from(WORKFLOW_YML), executable: true },
    { path: 'relay/version.mjs', content: Buffer.from('export const RELAY_VERSION = 3\nexport const MANIFEST_SCHEMA = 1\n') },
    { path: 'relay/main.mjs', content: Buffer.from('export const main = 1\n') }
  ]
}

interface FakeState {
  repos: Map<string, { private: boolean; htmlUrl: string; defaultBranch?: string }>
  createCalls: Array<Record<string, unknown>>
  upsertCalls: Array<{ owner: string; repo: string; branch: string; files: Array<{ path: string; mode?: string }>; message: string }>
  secretWrites: Array<{ name: string; sealed: string }>
  refs: Array<{ ref: string; sha: string; type: 'branch' | 'tag' }>
  files: Map<string, Buffer>
  commitCounter: number
}

function makeFakeGithubFactory(state: FakeState): GithubClientFactory {
  return (options: GithubClientOptions): GithubApi => {
    void options.token
    const repoKey = (owner: string, repo: string): string => `${owner}/${repo}`
    const client = {
      token: options.token,
      async getAuthenticatedUser() {
        return { login: 'octocat', id: 1, name: null, avatarUrl: null }
      },
      async getTokenScopes() {
        return { scopes: ['repo'], acceptedScopes: null, authenticated: true }
      },
      async getRepo(owner: string, repo: string) {
        const found = state.repos.get(repoKey(owner, repo))
        if (found === undefined) throw new BighubError('target_not_found', 'repo missing')
        return {
          owner,
          name: repo,
          fullName: repoKey(owner, repo),
          private: found.private,
          defaultBranch: found.defaultBranch ?? 'main',
          htmlUrl: found.htmlUrl,
          cloneUrl: `${found.htmlUrl}.git`,
          permissions: null
        }
      },
      async createRepo(input: { name: string; private: boolean }) {
        state.createCalls.push({ name: input.name, private: input.private })
        state.repos.set(repoKey('octocat', input.name), {
          private: input.private,
          htmlUrl: `https://github.com/octocat/${input.name}`
        })
        return {
          owner: 'octocat',
          name: input.name,
          fullName: `octocat/${input.name}`,
          private: input.private,
          defaultBranch: 'main',
          htmlUrl: `https://github.com/octocat/${input.name}`,
          cloneUrl: `https://github.com/octocat/${input.name}.git`,
          permissions: null
        }
      },
      async upsertFiles(owner: string, repo: string, branch: string, files: Array<{ path: string; mode?: string }>, message: string) {
        state.upsertCalls.push({ owner, repo, branch, files, message })
        state.commitCounter += 1
        return { commitSha: `commit-${state.commitCounter}` }
      },
      async getRepoSecretPublicKey() {
        return { keyId: 'kid-1', key: SEALED_PK }
      },
      async putRepoSecret(_owner: string, _repo: string, name: string, sealed: string) {
        state.secretWrites.push({ name, sealed })
      },
      async listRefs() {
        return state.refs
      },
      async getFile(_owner: string, _repo: string, filePath: string) {
        const content = state.files.get(filePath)
        return content === undefined ? null : { sha: 'file-sha', content }
      }
    }
    return client as unknown as GithubApi
  }
}

function makeFakeSecrets(store: Map<string, string>): SecretStore {
  return {
    async get(key) {
      return store.get(key) ?? null
    },
    async set(key, value) {
      store.set(key, value)
    },
    async remove(key) {
      store.delete(key)
    },
    async keys() {
      return [...store.keys()].sort()
    }
  }
}

function makeFakePatManager(store: Map<string, string>, missing?: PermissionItem): PatManager {
  const resolve = async (item: PermissionItem): Promise<string | null> => {
    if (missing !== undefined && item === missing) return null
    const key = SECRET_KEYS.patFor(item)
    return store.get(key) ?? `pat-${item}`
  }
  return {
    submit: async () => {
      throw new Error('not used')
    },
    resolve,
    report: async () => ({ checkedAt: 0, states: [], user: null }),
    statuses: async () => [],
    removeAll: async () => undefined,
    invalidate: async () => undefined
  }
}

interface DeployerHarness {
  deployer: ReturnType<typeof createRelayDeployer>
  state: FakeState
  secrets: Map<string, string>
  savedPins: Array<Record<string, unknown>>
  pin: { owner: string | null; repo: string | null; branch: string; visibility: 'public' | 'private' }
}

function makeHarness(options: { pin?: Partial<DeployerHarness['pin']>; missingPat?: PermissionItem; templateLoader?: RelayTemplateLoader } = {}): DeployerHarness {
  const state: FakeState = {
    repos: new Map(),
    createCalls: [],
    upsertCalls: [],
    secretWrites: [],
    refs: [],
    files: new Map(),
    commitCounter: 0
  }
  const secrets = new Map<string, string>()
  const savedPins: Array<Record<string, unknown>> = []
  const pin: DeployerHarness['pin'] = {
    owner: options.pin?.owner ?? null,
    repo: options.pin?.repo ?? null,
    branch: options.pin?.branch ?? 'main',
    visibility: options.pin?.visibility ?? 'public'
  }
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    recent: () => [],
    file: 'memory'
  }
  const deployer = createRelayDeployer({
    templateLoader: options.templateLoader ?? { load: async () => TEMPLATE },
    githubFactory: makeFakeGithubFactory(state),
    patManager: makeFakePatManager(secrets, options.missingPat),
    secrets: makeFakeSecrets(secrets),
    getApiBase: () => 'http://127.0.0.1:1',
    getPin: () => pin,
    savePin: async (saved) => {
      savedPins.push({ ...saved })
      pin.owner = saved.owner
      pin.repo = saved.repo
      pin.branch = saved.branch
      pin.visibility = saved.visibility
    },
    getRelayOwnerDefault: async () => 'octocat',
    clock: fixedClock(1_700_000_000_000),
    logger
  })
  return { deployer, state, secrets, savedPins, pin }
}

// ---------------------------------------------------------------------------
// Deployer tests
// ---------------------------------------------------------------------------

test('relay deployer: relayKey generated once and kept in the secret store', async () => {
  const harness = makeHarness()
  const key = await harness.deployer.relayKey()
  assert.equal(Buffer.from(key, 'base64').length, 32)
  assert.equal(await harness.deployer.relayKey(), key)
  assert.equal(harness.secrets.get(SECRET_KEYS.relayKey), key)
})

test('relay deployer: deploy creates repo, injects template, writes sealed KG_KEY, saves pin', async () => {
  const harness = makeHarness()
  const result = await harness.deployer.deploy()

  assert.equal(result.owner, 'octocat')
  assert.equal(result.repo, 'bighub-relay')
  assert.equal(result.branch, 'main')
  assert.equal(result.commitSha, 'commit-1')
  assert.equal(result.repoUrl, 'https://github.com/octocat/bighub-relay')
  assert.equal(result.createdAt, 1_700_000_000_000)

  assert.equal(harness.state.createCalls.length, 1)
  assert.equal(harness.state.createCalls[0]?.name, 'bighub-relay')
  assert.equal(harness.state.createCalls[0]?.private, false)

  const upsert = harness.state.upsertCalls[0]
  assert.equal(upsert?.branch, 'main')
  assert.ok(upsert?.files.some((file) => file.path === '.github/workflows/kg.yml'))
  assert.match(upsert?.message ?? '', /v3/u)
  assert.ok(!(upsert?.message ?? '').includes('pat-'), 'commit message must not leak PATs')

  assert.equal(harness.state.secretWrites.length, 1)
  assert.equal(harness.state.secretWrites[0]?.name, 'KG_KEY')
  const relayKey = harness.secrets.get(SECRET_KEYS.relayKey)
  assert.ok(relayKey !== undefined)
  const opened = openBox(SEALED_SK, harness.state.secretWrites[0]?.sealed ?? '')
  assert.equal(opened.toString('utf8'), relayKey, 'KG_KEY sealed with libsodium sealed box')

  assert.equal(harness.savedPins.length, 1)
  assert.deepEqual(harness.savedPins[0], {
    owner: 'octocat',
    repo: 'bighub-relay',
    branch: 'main',
    visibility: 'public',
    version: 3,
    schema: 1,
    commit: 'commit-1',
    deployedAt: 1_700_000_000_000
  })
})

test('relay deployer: reuses an existing repo and honours visibility/repo overrides', async () => {
  const existing = makeHarness()
  existing.state.repos.set('octocat/bighub-relay', { private: false, htmlUrl: 'https://github.com/octocat/bighub-relay' })
  await existing.deployer.deploy()
  assert.equal(existing.state.createCalls.length, 0, 'existing repo reused')
  assert.equal(existing.state.upsertCalls.length, 1)

  const fresh = makeHarness()
  const result = await fresh.deployer.deploy({ repo: 'custom-relay', visibility: 'private', owner: 'someuser' })
  assert.equal(result.owner, 'someuser')
  assert.equal(result.repo, 'custom-relay')
  assert.equal(fresh.state.createCalls[0]?.private, true)
  assert.equal(fresh.pin.visibility, 'private')
})

test('relay deployer: an existing repo deploys to its real default branch (master repo)', async () => {
  const harness = makeHarness()
  // Repos created by older builds were auto-initialised on `master`; pushing
  // the workflow to a non-default `main` would make workflow_dispatch fail.
  harness.state.repos.set('octocat/bighub-relay', {
    private: false,
    htmlUrl: 'https://github.com/octocat/bighub-relay',
    defaultBranch: 'master'
  })
  const result = await harness.deployer.deploy()
  assert.equal(result.branch, 'master')
  assert.equal(harness.state.upsertCalls[0]?.branch, 'master')
  assert.equal(harness.savedPins[0]?.branch, 'master')
})

test('relay deployer: missing permission is a clear not_configured error', async () => {
  const harness = makeHarness({ missingPat: 'relay.secret' })
  await assert.rejects(() => harness.deployer.deploy(), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.equal(err.errorClass, 'not_configured')
    assert.match(err.message, /权限/u)
    return true
  })
})

test('relay deployer: upgrade re-injects without creating a repo; requires a pin', async () => {
  const harness = makeHarness({ pin: { owner: 'octocat', repo: 'bighub-relay' } })
  harness.state.repos.set('octocat/bighub-relay', { private: false, htmlUrl: 'https://github.com/octocat/bighub-relay' })
  const result = await harness.deployer.upgrade()
  assert.equal(result.commitSha, 'commit-1')
  assert.equal(harness.state.createCalls.length, 0)
  assert.equal(harness.state.upsertCalls.length, 1)
  assert.equal(harness.savedPins[0]?.commit, 'commit-1')

  const empty = makeHarness()
  await assert.rejects(() => empty.deployer.upgrade(), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.equal(err.errorClass, 'not_configured')
    return true
  })
})

test('relay deployer: status reads live version/schema/commit from GitHub', async () => {
  const harness = makeHarness({ pin: { owner: 'octocat', repo: 'bighub-relay' } })
  harness.state.repos.set('octocat/bighub-relay', { private: false, htmlUrl: 'https://github.com/octocat/bighub-relay' })
  harness.state.refs = [{ ref: 'refs/heads/main', sha: 'sha-live', type: 'branch' }]
  harness.state.files.set(
    'relay/version.mjs',
    Buffer.from('export const RELAY_VERSION = 4\nexport const MANIFEST_SCHEMA = 2\n')
  )

  const summary: RelaySummary = await harness.deployer.status()
  assert.equal(summary.configured, true)
  assert.equal(summary.owner, 'octocat')
  assert.equal(summary.repo, 'bighub-relay')
  assert.equal(summary.version, 4)
  assert.equal(summary.schema, 2)
  assert.equal(summary.deployedCommit, 'sha-live')
  assert.equal(summary.repoUrl, 'https://github.com/octocat/bighub-relay')
  assert.equal(summary.visibility, 'public')

  const unconfigured = makeHarness()
  const emptyStatus = await unconfigured.deployer.status()
  assert.equal(emptyStatus.configured, false)
  assert.equal(emptyStatus.owner, null)
})
