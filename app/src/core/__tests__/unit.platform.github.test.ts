/**
 * Platform unit tests: GitHub URL parsing + REST client against a local fake
 * GitHub API (no network). The fake implements just enough routing to exercise
 * pagination, error mapping, dispatch, runs, secrets and the Git Data API file
 * upsert — the client's base URL is injected, so the same code path as
 * production runs here.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { test } from 'node:test'
import { YichuanError } from '../errors'
import { createGithubClient } from '../github/client'
import { sealBox } from '../github/sodium'
import { canonicalGitUrl, hostOf, parseGithubRemote, parseRepoSlug } from '../github/url'
import type { GithubApi } from '../ports'

// ---------------------------------------------------------------------------
// URL parsing
// ---------------------------------------------------------------------------

test('github url: parses every remote shape and normalises to https .git', () => {
  const expected = { owner: 'Owner', repo: 'Repo', url: 'https://github.com/Owner/Repo.git' }
  assert.deepEqual(parseGithubRemote('https://github.com/Owner/Repo.git'), expected)
  assert.deepEqual(parseGithubRemote('https://github.com/Owner/Repo'), expected)
  assert.deepEqual(parseGithubRemote('https://github.com/Owner/Repo/'), expected)
  assert.deepEqual(parseGithubRemote('git@github.com:Owner/Repo.git'), expected)
  assert.deepEqual(parseGithubRemote('ssh://git@github.com/Owner/Repo.git'), expected)
  assert.deepEqual(parseGithubRemote('github.com/Owner/Repo'), expected)
  assert.deepEqual(parseGithubRemote('https://www.github.com/Owner/Repo'), expected)

  assert.equal(parseGithubRemote('https://gitlab.com/o/r.git'), null)
  assert.equal(parseGithubRemote('https://github.com/o/r/tree/main'), null)
  assert.equal(parseGithubRemote('https://github.com/only-owner'), null)
  assert.equal(parseGithubRemote('not a url'), null)
  assert.equal(parseGithubRemote(''), null)

  assert.equal(canonicalGitUrl('me', 'proj'), 'https://github.com/me/proj.git')
  assert.equal(canonicalGitUrl('me', 'proj.git'), 'https://github.com/me/proj.git')
  assert.equal(hostOf('git@github.com:a/b.git'), 'github.com')
  assert.equal(hostOf('https://example.com/a/b'), 'example.com')
  assert.equal(hostOf('%%%'), null)
  assert.deepEqual(parseRepoSlug('me/proj'), { owner: 'me', repo: 'proj' })
  assert.equal(parseRepoSlug('bad'), null)
})

// ---------------------------------------------------------------------------
// Fake GitHub server
// ---------------------------------------------------------------------------

interface FakeState {
  token: string
  userHits: number
  requests: Array<{ method: string; path: string; query: string; body: unknown }>
  refs: Map<string, string>
  commits: Map<string, { tree: string; parents: string[]; message: string }>
  trees: Map<string, unknown>
  blobs: Map<string, Buffer>
  files: Map<string, Buffer>
  secretWrites: Array<{ name: string; body: Record<string, unknown> }>
  dispatches: Array<{ workflow: string; body: Record<string, unknown> }>
  repoPages: number[]
  counter: number
  /** Simulates a freshly created repo: ref reads answer 409. */
  emptyRepo: boolean
  secretKeyPair: { publicKey: string }
}

const RUN_JSON = {
  id: 42,
  status: 'completed',
  conclusion: 'success',
  html_url: 'https://github.com/o/r/actions/runs/42',
  created_at: '2026-11-20T10:00:00Z',
  updated_at: '2026-11-20T10:05:00Z',
  run_started_at: '2026-11-20T10:01:00Z',
  event: 'workflow_dispatch',
  name: 'yic',
  display_title: 'yichuan task'
}

const JOB_JSON = {
  id: 7,
  name: 'run',
  status: 'completed',
  conclusion: 'success',
  steps: [
    { name: 'checkout', status: 'completed', conclusion: 'success' },
    { name: 'relay', status: 'completed', conclusion: 'success' }
  ]
}

function jsonResponse(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers })
  response.end(text)
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks)
}

function repoJson(fullName: string, isPrivate = false): Record<string, unknown> {
  const [owner, name] = fullName.split('/')
  return {
    owner: { login: owner },
    name,
    full_name: fullName,
    private: isPrivate,
    default_branch: 'main',
    html_url: `https://github.com/${fullName}`,
    clone_url: `https://github.com/${fullName}.git`,
    description: 'demo repository',
    homepage: `https://example.com/${name}`,
    language: 'TypeScript',
    stargazers_count: 7,
    forks_count: 3,
    open_issues_count: 2,
    size: 2048,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-20T00:00:00Z',
    pushed_at: '2026-11-19T00:00:00Z',
    topics: ['demo', 'yichuan'],
    license: { spdx_id: 'MIT', name: 'MIT License' },
    archived: false,
    fork: false,
    permissions: { push: true, pull: true, admin: false }
  }
}

function startFakeGithub(): Promise<{ base: string; state: FakeState; close: () => Promise<void> }> {
  const state: FakeState = {
    token: 'good',
    userHits: 0,
    requests: [],
    refs: new Map(),
    commits: new Map(),
    trees: new Map(),
    blobs: new Map(),
    files: new Map(),
    secretWrites: [],
    dispatches: [],
    repoPages: [],
    counter: 0,
    emptyRepo: false,
    secretKeyPair: {
      // Fixed X25519 public key (from the crypto test vector) — the fake never
      // decrypts, it only checks the client sends a plausible sealed value.
      publicKey: 'j0DFrbaPJWJK5bIU6nZ6bslNgp09e14a0bpvPiE4KF8='
    }
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = request.method ?? 'GET'
    const rawBody = await readBody(request)
    let parsedBody: unknown = null
    if (rawBody.length > 0) {
      try {
        parsedBody = JSON.parse(rawBody.toString('utf8'))
      } catch {
        parsedBody = rawBody.toString('utf8')
      }
    }
    state.requests.push({ method, path: pathname, query: url.search, body: parsedBody })

    const auth = request.headers.authorization
    const token = auth !== undefined && auth.startsWith('Bearer ') ? auth.slice(7) : null
    if (token === null) {
      jsonResponse(response, 401, { message: 'Requires authentication' })
      return
    }
    if (token === 'ratelimit') {
      jsonResponse(response, 403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' })
      return
    }
    if (token === 'bad') {
      jsonResponse(response, 401, { message: 'Bad credentials' })
      return
    }

    const segments = pathname.split('/').filter((segment) => segment.length > 0)

    // GET /user
    if (method === 'GET' && pathname === '/user') {
      state.userHits += 1
      if (token === 'fail-once' && state.userHits === 1) {
        jsonResponse(response, 500, { message: 'temporary' })
        return
      }
      const scopeHeaders: Record<string, string> = token === 'fine' ? {} : { 'x-oauth-scopes': 'repo, workflow' }
      jsonResponse(response, 200, { login: 'octocat', id: 1, name: 'The Octocat' }, scopeHeaders)
      return
    }

    // GET /user/repos (pagination: 100 + 2)
    if (method === 'GET' && pathname === '/user/repos') {
      const page = Number(url.searchParams.get('page') ?? '1')
      state.repoPages.push(page)
      const repos =
        page === 1
          ? Array.from({ length: 100 }, (_, index) => repoJson(`octocat/repo-${index}`))
          : page === 2
            ? [repoJson('octocat/extra-a'), repoJson('octocat/extra-b', true)]
            : []
      jsonResponse(response, 200, repos)
      return
    }

    // POST /user/repos
    if (method === 'POST' && pathname === '/user/repos') {
      const body = (parsedBody ?? {}) as Record<string, unknown>
      if (body.name === 'taken') {
        jsonResponse(response, 422, { message: 'Repository creation failed: name already exists' })
        return
      }
      jsonResponse(response, 201, repoJson(`octocat/${String(body.name)}`, body.private === true))
      return
    }

    // /repos/:owner/:repo...
    if (segments[0] === 'repos' && segments.length >= 3) {
      const owner = segments[1] ?? ''
      const repo = segments[2] ?? ''
      if (owner === 'ratelimited') {
        jsonResponse(response, 403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' })
        return
      }
      if (repo === 'missing') {
        jsonResponse(response, 404, { message: 'Not Found' })
        return
      }
      const rest = segments.slice(3)
      const fullName = `${owner}/${repo}`

      if (rest.length === 0 && method === 'GET') {
        jsonResponse(response, 200, repoJson(fullName))
        return
      }
      if (rest.length === 0 && method === 'DELETE') {
        response.writeHead(204)
        response.end()
        return
      }

      // --- refs ---------------------------------------------------------
      if (rest[0] === 'git' && rest[1] === 'refs' && rest.length === 2 && method === 'GET') {
        const refs = [...state.refs.entries()].map(([name, sha]) => ({ ref: `refs/${name}`, object: { sha } }))
        jsonResponse(response, 200, refs)
        return
      }
      if (rest[0] === 'git' && rest[1] === 'ref' && rest.length === 3 && method === 'GET') {
        const refName = decodeURIComponent(rest[2] ?? '')
        const sha = state.refs.get(refName)
        if (sha === undefined) {
          if (state.emptyRepo) {
            jsonResponse(response, 409, { message: 'Git Repository is empty.' })
            return
          }
          jsonResponse(response, 404, { message: 'Not Found' })
          return
        }
        jsonResponse(response, 200, { ref: `refs/${refName}`, object: { sha } })
        return
      }
      if (rest[0] === 'git' && rest[1] === 'refs' && rest.length === 3 && method === 'DELETE') {
        const refName = decodeURIComponent(rest[2] ?? '')
        if (!state.refs.has(refName)) {
          jsonResponse(response, 404, { message: 'Not Found' })
          return
        }
        state.refs.delete(refName)
        response.writeHead(204)
        response.end()
        return
      }
      if (rest[0] === 'git' && rest[1] === 'refs' && rest.length === 3 && method === 'PATCH') {
        const refName = decodeURIComponent(rest[2] ?? '')
        const body = (parsedBody ?? {}) as Record<string, unknown>
        state.refs.set(refName, String(body.sha))
        jsonResponse(response, 200, { ref: `refs/${refName}`, object: { sha: body.sha } })
        return
      }
      if (rest[0] === 'git' && rest[1] === 'refs' && rest.length === 2 && method === 'POST') {
        const body = (parsedBody ?? {}) as Record<string, unknown>
        const fullRef = String(body.ref)
        state.refs.set(fullRef.replace(/^refs\//u, ''), String(body.sha))
        jsonResponse(response, 201, { ref: fullRef, object: { sha: body.sha } })
        return
      }
      if (rest[0] === 'git' && rest[1] === 'commits' && rest.length === 3 && method === 'GET') {
        const commit = state.commits.get(rest[2] ?? '')
        if (commit === undefined) {
          jsonResponse(response, 404, { message: 'Not Found' })
          return
        }
        jsonResponse(response, 200, { sha: rest[2], tree: { sha: commit.tree }, parents: commit.parents.map((sha) => ({ sha })) })
        return
      }
      if (rest[0] === 'git' && rest[1] === 'blobs' && method === 'POST') {
        const body = (parsedBody ?? {}) as Record<string, unknown>
        const sha = `blob-${++state.counter}`
        state.blobs.set(sha, Buffer.from(String(body.content), 'base64'))
        jsonResponse(response, 201, { sha })
        return
      }
      if (rest[0] === 'git' && rest[1] === 'trees' && method === 'POST') {
        const sha = `tree-${++state.counter}`
        state.trees.set(sha, parsedBody)
        jsonResponse(response, 201, { sha })
        return
      }
      if (rest[0] === 'git' && rest[1] === 'commits' && method === 'POST') {
        const body = (parsedBody ?? {}) as Record<string, unknown>
        const sha = `commit-${++state.counter}`
        state.commits.set(sha, {
          tree: String(body.tree),
          parents: Array.isArray(body.parents) ? body.parents.map((parent) => String(parent)) : [],
          message: String(body.message)
        })
        jsonResponse(response, 201, { sha })
        return
      }

      // --- actions ------------------------------------------------------
      if (rest[0] === 'actions' && rest[1] === 'workflows' && rest[3] === 'dispatches' && method === 'POST') {
        const workflow = decodeURIComponent(rest[2] ?? '')
        state.dispatches.push({ workflow, body: (parsedBody ?? {}) as Record<string, unknown> })
        if (workflow === 'empty.yml') {
          response.writeHead(204)
          response.end()
          return
        }
        jsonResponse(response, 201, { workflow_run_id: 42, run_url: 'https://github.com/o/r/actions/runs/42' })
        return
      }
      if (rest[0] === 'actions' && rest[1] === 'runs' && rest.length === 2 && method === 'GET') {
        jsonResponse(response, 200, { total_count: 1, workflow_runs: [RUN_JSON] })
        return
      }
      if (rest[0] === 'actions' && rest[1] === 'runs' && rest.length === 3 && method === 'GET') {
        jsonResponse(response, 200, RUN_JSON)
        return
      }
      if (rest[0] === 'actions' && rest[1] === 'runs' && rest[3] === 'jobs' && method === 'GET') {
        jsonResponse(response, 200, { total_count: 1, jobs: [JOB_JSON] })
        return
      }
      if (rest[0] === 'actions' && rest[1] === 'runs' && rest[3] === 'logs' && method === 'GET') {
        response.writeHead(302, { Location: '/storage/logs.zip' })
        response.end()
        return
      }
      if (rest[0] === 'actions' && rest[1] === 'secrets' && rest[2] === 'public-key' && method === 'GET') {
        jsonResponse(response, 200, { key_id: 'kid-1', key: state.secretKeyPair.publicKey })
        return
      }
      if (rest[0] === 'actions' && rest[1] === 'secrets' && rest.length === 3 && method === 'PUT') {
        state.secretWrites.push({ name: decodeURIComponent(rest[2] ?? ''), body: (parsedBody ?? {}) as Record<string, unknown> })
        response.writeHead(201)
        response.end()
        return
      }

      // --- contents -----------------------------------------------------
      if (rest[0] === 'contents' && method === 'PUT') {
        // The only way to make the first commit in an empty repo.
        const filePath = rest.slice(1).map((segment) => decodeURIComponent(segment)).join('/')
        const body = (parsedBody ?? {}) as Record<string, unknown>
        state.files.set(filePath, Buffer.from(String(body.content ?? ''), 'base64'))
        const branch = typeof body.branch === 'string' && body.branch.length > 0 ? body.branch : 'main'
        const sha = 'commit-' + String(++state.counter)
        state.refs.set('heads/' + branch, sha)
        state.commits.set(sha, { tree: 'tree-bootstrap', parents: [], message: String(body.message ?? '') })
        state.emptyRepo = false
        jsonResponse(response, 201, { commit: { sha }, content: { path: filePath } })
        return
      }
      if (rest[0] === 'contents' && method === 'GET') {
        const filePath = rest.slice(1).map((segment) => decodeURIComponent(segment)).join('/')
        if (filePath.length === 0) {
          jsonResponse(response, 200, [])
          return
        }
        const content = state.files.get(filePath)
        if (content === undefined) {
          jsonResponse(response, 404, { message: 'Not Found' })
          return
        }
        jsonResponse(response, 200, {
          sha: 'file-sha',
          encoding: 'base64',
          content: content.toString('base64')
        })
        return
      }
    }

    // Redirect target for workflow logs.
    if (method === 'GET' && pathname === '/storage/logs.zip') {
      const zip = Buffer.from('PK\u0003\u0004fake-zip-bytes')
      response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zip.length })
      response.end(zip)
      return
    }

    jsonResponse(response, 404, { message: `no fake route for ${method} ${pathname}` })
  }

  const server: Server = createServer((request, response) => {
    void handle(request, response).catch((err: unknown) => {
      if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'text/plain' })
      response.end(err instanceof Error ? err.stack ?? err.message : String(err))
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve({
        base: `http://127.0.0.1:${port}`,
        state,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections()
            server.close(() => done())
          })
      })
    })
  })
}

function clientFor(base: string, token = 'good'): GithubApi {
  return createGithubClient({ token, apiBase: base })
}

// ---------------------------------------------------------------------------
// Client behaviour
// ---------------------------------------------------------------------------

test('github client: identity, scopes and 5-page-capped repo listing', async (t) => {
  const fake = await startFakeGithub()
  t.after(() => fake.close())
  const client = clientFor(fake.base)

  const user = await client.getAuthenticatedUser()
  assert.equal(user.login, 'octocat')
  assert.equal(user.name, 'The Octocat')

  const scopes = await client.getTokenScopes()
  assert.deepEqual(scopes.scopes, ['repo', 'workflow'])
  assert.equal(scopes.authenticated, true)

  const repos = await client.listOwnerRepos()
  assert.equal(repos.length, 102)
  assert.equal(repos[0]?.fullName, 'octocat/repo-0')
  assert.equal(repos[0]?.description, 'demo repository')
  assert.equal(repos[0]?.language, 'TypeScript')
  assert.equal(repos[0]?.stars, 7)
  assert.equal(repos[0]?.forks, 3)
  assert.equal(repos[0]?.openIssues, 2)
  assert.equal(repos[0]?.sizeKb, 2048)
  assert.equal(repos[0]?.license, 'MIT')
  assert.deepEqual(repos[0]?.topics, ['demo', 'yichuan'])
  assert.ok(repos[0]?.createdAt)
  assert.ok(repos[0]?.updatedAt)
  assert.ok(repos[0]?.pushedAt)
  assert.equal(repos[101]?.private, true)
  assert.deepEqual(fake.state.repoPages, [1, 2])

  // Fine-grained token: no scope header → null (P10 branch).
  const fineClient = clientFor(fake.base, 'fine')
  const fineScopes = await fineClient.getTokenScopes()
  assert.equal(fineScopes.scopes, null)
  assert.equal(fineScopes.authenticated, true)
})

test('github client: error taxonomy (401 / 404 / 403 rate limit / 422)', async (t) => {
  const fake = await startFakeGithub()
  t.after(() => fake.close())

  await assert.rejects(() => clientFor(fake.base, 'bad').getAuthenticatedUser(), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'auth')
    return true
  })
  await assert.rejects(() => clientFor(fake.base).getRepo('octocat', 'missing'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'target_not_found')
    return true
  })
  await assert.rejects(() => clientFor(fake.base).getRepo('ratelimited', 'x'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'network')
    assert.match(err.message, /频繁|rate/iu)
    return true
  })
  await assert.rejects(
    () => clientFor(fake.base).createRepo({ name: 'taken', private: false }),
    (err: unknown) => {
      assert.ok(err instanceof YichuanError)
      assert.equal(err.errorClass, 'invalid_request')
      return true
    }
  )
})

test('github client: GET retries on 5xx then succeeds', async (t) => {
  const fake = await startFakeGithub()
  t.after(() => fake.close())
  const client = clientFor(fake.base, 'fail-once')
  const user = await client.getAuthenticatedUser()
  assert.equal(user.login, 'octocat')
  assert.equal(fake.state.userHits, 2)
})

test('github client: refs list/get/delete and dispatch with run id', async (t) => {
  const fake = await startFakeGithub()
  t.after(() => fake.close())
  fake.state.refs.set('heads/main', 'sha-main')
  fake.state.refs.set('tags/v1', 'sha-tag')
  const client = clientFor(fake.base)

  const refs = await client.listRefs('o', 'r')
  assert.deepEqual(refs, [
    { ref: 'refs/heads/main', sha: 'sha-main', type: 'branch' },
    { ref: 'refs/tags/v1', sha: 'sha-tag', type: 'tag' }
  ])
  assert.equal(await client.getRef('o', 'r', 'main'), 'sha-main')
  assert.equal(await client.getRef('o', 'r', 'refs/heads/main'), 'sha-main')
  assert.equal(await client.getRef('o', 'r', 'nope'), null)

  const dispatch = await client.dispatchWorkflow('o', 'r', {
    workflowFile: 'yic.yml',
    inputs: { task: '{}' },
    expectedRef: 'refs/heads/main'
  })
  assert.equal(dispatch.runId, 42)
  assert.equal(dispatch.runUrl, 'https://github.com/o/r/actions/runs/42')
  assert.deepEqual(fake.state.dispatches[0]?.body, {
    ref: 'refs/heads/main',
    inputs: { task: '{}' },
    return_run_details: true
  })

  const empty = await client.dispatchWorkflow('o', 'r', { workflowFile: 'empty.yml', inputs: {} })
  assert.equal(empty.runId, null)
  assert.equal(empty.runUrl, null)

  await client.deleteRef('o', 'r', 'refs/heads/main')
  assert.equal(fake.state.refs.has('heads/main'), false)
  await assert.rejects(() => client.deleteRef('o', 'r', 'refs/heads/main'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'ref_not_found')
    return true
  })
})

test('github client: workflow runs / jobs / log zip', async (t) => {
  const fake = await startFakeGithub()
  t.after(() => fake.close())
  const client = clientFor(fake.base)

  const runs = await client.listWorkflowRuns('o', 'r', { event: 'workflow_dispatch', createdAfter: Date.UTC(2026, 10, 20) })
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0], {
    id: 42,
    status: 'completed',
    conclusion: 'success',
    htmlUrl: 'https://github.com/o/r/actions/runs/42',
    createdAt: Date.UTC(2026, 10, 20, 10, 0, 0),
    updatedAt: Date.UTC(2026, 10, 20, 10, 5, 0),
    runStartedAt: Date.UTC(2026, 10, 20, 10, 1, 0),
    event: 'workflow_dispatch',
    name: 'yic',
    displayTitle: 'yichuan task'
  })

  const run = await client.getWorkflowRun('o', 'r', 42)
  assert.equal(run.id, 42)
  const jobs = await client.getWorkflowRunJobs('o', 'r', 42)
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0]?.steps.length, 2)
  assert.equal(jobs[0]?.steps[1]?.name, 'relay')

  const logs = await client.downloadWorkflowRunLogs('o', 'r', 42)
  assert.ok(logs.length > 0)
  assert.equal(logs.subarray(0, 2).toString('latin1'), 'PK')
})

test('github client: repo secret public key + sealed secret write', async (t) => {
  const fake = await startFakeGithub()
  t.after(() => fake.close())
  const client = clientFor(fake.base)

  const publicKey = await client.getRepoSecretPublicKey('o', 'r')
  assert.equal(publicKey.keyId, 'kid-1')
  assert.equal(publicKey.key, fake.state.secretKeyPair.publicKey)

  const sealed = sealBox(publicKey.key, 'relay-key-material')
  await client.putRepoSecret('o', 'r', 'YIC_KEY', sealed)
  assert.equal(fake.state.secretWrites.length, 1)
  assert.equal(fake.state.secretWrites[0]?.name, 'YIC_KEY')
  assert.equal(fake.state.secretWrites[0]?.body.key_id, 'kid-1')
  assert.equal(fake.state.secretWrites[0]?.body.encrypted_value, sealed)
})

test('github client: upsertFiles creates the ref on an empty repo and updates it later', async (t) => {
  const fake = await startFakeGithub()
  t.after(() => fake.close())
  const client = clientFor(fake.base)

  const files = [
    { path: '.github/workflows/yic.yml', content: 'name: yic\n' },
    { path: 'relay/main.mjs', content: Buffer.from('export const x = 1\n'), mode: '100755' as const }
  ]
  const first = await client.upsertFiles('o', 'r', 'main', files, 'yichuan relay v3')
  assert.equal(first.commitSha, 'commit-5', 'bootstrap → 2 blobs → tree → commit')

  const firstTree = [...fake.state.trees.values()][0] as { base_tree?: string; tree: Array<{ path: string; mode: string }> }
  assert.equal(firstTree.base_tree, 'tree-bootstrap', 'the bootstrap commit supplies the base tree')
  assert.equal(firstTree.tree[0]?.path, '.github/workflows/yic.yml')
  assert.equal(firstTree.tree[1]?.mode, '100755')
  assert.equal(fake.state.refs.get('heads/main'), 'commit-5')
  const firstCommit = fake.state.commits.get('commit-5')
  // An empty repo first gets a bootstrap commit through the Contents API; the
  // template commit sits on top of it and drops the bootstrap file.
  assert.deepEqual(firstCommit?.parents, ['commit-1'])
  assert.equal(firstCommit?.message, 'yichuan relay v3')
  const blob = fake.state.blobs.get('blob-2')
  assert.equal(blob?.toString('utf8'), 'name: yic\n')

  // Second upsert: branch exists → commit parent + base_tree + PATCH ref.
  const second = await client.upsertFiles('o', 'r', 'main', [{ path: 'relay/version.mjs', content: 'v4' }], 'yichuan relay v4')
  assert.equal(second.commitSha, 'commit-8')
  assert.equal(fake.state.refs.get('heads/main'), 'commit-8')
  const secondCommit = fake.state.commits.get('commit-8')
  assert.deepEqual(secondCommit?.parents, ['commit-5'])
  const secondTrees = [...fake.state.trees.values()] as Array<{ base_tree?: string }>
  assert.equal(secondTrees[1]?.base_tree, firstCommit?.tree)
})

test('github client: getFile returns content, null for 404 and directories', async (t) => {
  const fake = await startFakeGithub()
  t.after(() => fake.close())
  fake.state.files.set('relay/version.mjs', Buffer.from('export const RELAY_VERSION = 3\n'))
  const client = clientFor(fake.base)

  const file = await client.getFile('o', 'r', 'relay/version.mjs', 'main')
  assert.equal(file?.sha, 'file-sha')
  assert.equal(file?.content.toString('utf8'), 'export const RELAY_VERSION = 3\n')
  assert.equal(await client.getFile('o', 'r', 'relay/nope.mjs'), null)
  assert.equal(await client.getFile('o', 'r', ''), null)
})

test('github client: a freshly created empty repo answers 409 on ref reads and still accepts the first push', async (t) => {
  const fake = await startFakeGithub()
  t.after(() => fake.close())
  // GitHub returns 409 "Git Repository is empty." until the first commit lands.
  fake.state.emptyRepo = true
  const client = clientFor(fake.base)

  const result = await client.upsertFiles(
    'o',
    'r',
    'main',
    [{ path: 'relay/main.mjs', content: 'export const x = 1\n' }],
    'yichuan relay v1'
  )
  assert.match(result.commitSha, /^commit-\d+$/u)
  assert.ok(fake.state.files.has('.yichuan-bootstrap'), 'the empty repo is bootstrapped through the Contents API')
  assert.equal(
    fake.state.refs.get('heads/main'),
    result.commitSha,
    'the branch ends up on the template commit, not the bootstrap one'
  )
})

test('github client: replace mode sends no base_tree, so a bootstrap file cannot survive', async (t) => {
  const fake = await startFakeGithub()
  t.after(() => fake.close())
  fake.state.emptyRepo = true
  const client = clientFor(fake.base)

  await client.upsertFiles('o', 'r', 'main', [{ path: 'relay/main.mjs', content: 'x' }], 'relay', { replace: true })
  const tree = [...fake.state.trees.values()][0] as { base_tree?: string }
  assert.equal(tree.base_tree, undefined, 'replace mode rebuilds the tree from scratch (D64)')
})
test('github client: uses the injected fetch, so API calls can go through a proxy (D109)', async () => {
  const calls: string[] = []
  const fakeFetch = (async (input: string | URL | Request) => {
    calls.push(String(input))
    return new Response(JSON.stringify({ login: 'proxied-user', id: 7 }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as typeof fetch
  const client = createGithubClient({
    token: 't',
    apiBase: 'https://api.github.com',
    fetch: fakeFetch
  })
  const user = await client.getAuthenticatedUser()
  assert.equal(user.login, 'proxied-user')
  assert.equal(calls.length, 1)
  assert.ok(calls[0]?.endsWith('/user'))
})
