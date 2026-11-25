/**
 * Unit tests for the fake GitHub server (`core/testing/fakeGithub.ts`).
 *
 * The property that matters for the e2e push loop: refs of a registered bare
 * repo are read from real git every time, so pushing to the bare repo changes
 * what the API reports. Everything else here exercises the REST shapes the
 * GitHub client consumes.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createFakeGithubServer } from '../testing/fakeGithub'
import type { FakeDispatchContext, FakeGithubServer } from '../testing/fakeGithub'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  }).trim()
}

interface BareFixture {
  root: string
  work: string
  barePath: string
  mainSha: string
}

/** Create a bare repo with one `main` commit, plus a working clone. */
async function makeBareRepo(prefix = 'fakegh-'): Promise<BareFixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const work = path.join(root, 'work')
  const barePath = path.join(root, 'bare.git')
  await fs.mkdir(work, { recursive: true })
  git(root, ['init', '-q', '-b', 'main', work])
  git(work, ['config', 'user.name', 'Test'])
  git(work, ['config', 'user.email', 'test@example.com'])
  await fs.writeFile(path.join(work, 'a.txt'), 'A', 'utf8')
  git(work, ['add', '-A'])
  git(work, ['commit', '-qm', 'A'])
  git(root, ['init', '-q', '--bare', '-b', 'main', barePath])
  git(work, ['remote', 'add', 'origin', pathToFileURL(barePath).href])
  git(work, ['push', '-q', 'origin', 'main'])
  return { root, work, barePath, mainSha: git(barePath, ['rev-parse', 'refs/heads/main']) }
}

interface JsonResponse {
  status: number
  body: unknown
  contentType: string
}

async function getJson(url: string, init?: RequestInit): Promise<JsonResponse> {
  const response = await fetch(url, init)
  const contentType = response.headers.get('content-type') ?? ''
  const text = await response.text()
  let body: unknown = text
  try {
    body = text.length > 0 ? (JSON.parse(text) as unknown) : null
  } catch {
    body = text
  }
  return { status: response.status, body, contentType }
}

async function postJson(url: string, value: unknown, method = 'POST'): Promise<JsonResponse> {
  return getJson(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value)
  })
}

async function until<T>(probe: () => T | null | undefined | false, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = probe()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('condition not met before timeout')
}

test('fake github: user, token recording and repo CRUD', async () => {
  const server: FakeGithubServer = await createFakeGithubServer()
  try {
    const user = await getJson(`${server.url}/user`, { headers: { Authorization: 'Bearer pat-runtime-token' } })
    assert.equal(user.status, 200)
    assert.equal((user.body as { login: string }).login, 'tester')
    assert.deepEqual(server.state.tokens, ['pat-runtime-token'])
    assert.equal(user.contentType.includes('application/json'), true)

    const created = await postJson(`${server.url}/user/repos`, { name: 'relay', private: true, auto_init: false })
    assert.equal(created.status, 201)
    const repo = created.body as { full_name: string; private: boolean; clone_url: string; default_branch: string }
    assert.equal(repo.full_name, 'tester/relay')
    assert.equal(repo.private, true)
    assert.equal(repo.clone_url, 'https://github.com/tester/relay.git')

    const listed = await getJson(`${server.url}/user/repos?per_page=100&page=1`)
    assert.equal(listed.status, 200)
    assert.equal(Array.isArray(listed.body), true)
    assert.equal((listed.body as unknown[]).length, 1)

    const fetched = await getJson(`${server.url}/repos/tester/relay`)
    assert.equal(fetched.status, 200)
    assert.equal((fetched.body as { full_name: string }).full_name, 'tester/relay')

    const deleted = await fetch(`${server.url}/repos/tester/relay`, { method: 'DELETE' })
    assert.equal(deleted.status, 204)
    const missing = await getJson(`${server.url}/repos/tester/relay`)
    assert.equal(missing.status, 404)
  } finally {
    await server.close()
  }
})

test('fake github: registered bare repo refs are live git truth', async () => {
  const fixture = await makeBareRepo()
  const server = await createFakeGithubServer()
  try {
    server.addBareRepo('tester', 'target-1', fixture.barePath)
    const repo = server.repos.get('tester/target-1')
    assert.ok(repo)
    assert.equal(repo.barePath, fixture.barePath)

    const list = await getJson(`${server.url}/repos/tester/target-1/git/refs`)
    assert.equal(list.status, 200)
    const refs = list.body as Array<{ ref: string; object: { sha: string; type: string } }>
    assert.equal(refs.length, 1)
    assert.equal(refs[0]?.ref, 'refs/heads/main')
    assert.equal(refs[0]?.object.sha, fixture.mainSha)
    assert.equal(refs[0]?.object.type, 'commit')

    const single = await getJson(`${server.url}/repos/tester/target-1/git/ref/heads/main`)
    assert.equal(single.status, 200)
    assert.equal((single.body as { object: { sha: string } }).object.sha, fixture.mainSha)

    // A real git push to the bare repo must change what the API reports.
    await fs.writeFile(path.join(fixture.work, 'b.txt'), 'B', 'utf8')
    git(fixture.work, ['add', '-A'])
    git(fixture.work, ['commit', '-qm', 'B'])
    git(fixture.work, ['push', '-q', 'origin', 'main'])
    const newSha = git(fixture.barePath, ['rev-parse', 'refs/heads/main'])
    assert.notEqual(newSha, fixture.mainSha)
    const afterPush = await getJson(`${server.url}/repos/tester/target-1/git/ref/heads/main`)
    assert.equal((afterPush.body as { object: { sha: string } }).object.sha, newSha)

    // Missing ref → 404 (the client maps this to null).
    const missing = await getJson(`${server.url}/repos/tester/target-1/git/ref/heads/nope`)
    assert.equal(missing.status, 404)

    // Delete branch goes through real git too.
    const del = await fetch(`${server.url}/repos/tester/target-1/git/refs/heads/main`, { method: 'DELETE' })
    assert.equal(del.status, 204)
    const afterDelete = git(fixture.barePath, ['for-each-ref', '--format=%(refname)', 'refs/heads'])
    assert.equal(afterDelete, '')
  } finally {
    await server.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('fake github: dispatch, run lookup, jobs and logs', async () => {
  const contexts: FakeDispatchContext[] = []
  const server = await createFakeGithubServer({
    onDispatch: (ctx) => {
      contexts.push(ctx)
      // Mark the run complete like the real relay exit code would.
      setTimeout(() => server.setRun(ctx.runId, { status: 'completed', conclusion: 'success', runStartedAt: Date.now() }), 30)
    }
  })
  try {
    await postJson(`${server.url}/user/repos`, { name: 'yichuan-relay', private: true, auto_init: true })
    const manifest = { schema: 1, txn: '20260101T000000-abcdef', kind: 'push', target: { url: 'https://github.com/tester/target-1.git', ref: 'refs/heads/main' } }
    const dispatched = await postJson(`${server.url}/repos/tester/yichuan-relay/actions/workflows/yic.yml/dispatches`, {
      ref: 'main',
      inputs: { task: JSON.stringify(manifest) }
    })
    assert.equal(dispatched.status, 201)
    const runId = (dispatched.body as { workflow_run_id: number }).workflow_run_id
    assert.equal(typeof runId, 'number')

    const ctx = await until(() => contexts[0])
    assert.equal(ctx.runId, runId)
    assert.equal(ctx.owner, 'tester')
    assert.equal(ctx.repo, 'yichuan-relay')
    assert.equal(ctx.workflowFile, 'yic.yml')
    assert.deepEqual(JSON.parse(ctx.manifestJson ?? '{}'), manifest)
    assert.equal(server.registrations.length, 1)

    const queued = await getJson(`${server.url}/repos/tester/yichuan-relay/actions/runs/${runId}`)
    assert.equal(queued.status, 200)
    assert.equal((queued.body as { status: string }).status, 'queued')

    await until(() => (server.state.runs.get(runId)?.status === 'completed' ? true : false))
    const completed = await getJson(`${server.url}/repos/tester/yichuan-relay/actions/runs/${runId}`)
    assert.equal((completed.body as { status: string }).status, 'completed')
    assert.equal((completed.body as { conclusion: string }).conclusion, 'success')
    assert.equal(typeof (completed.body as { created_at: string }).created_at, 'string')

    const runList = await getJson(
      `${server.url}/repos/tester/yichuan-relay/actions/runs?event=workflow_dispatch&per_page=10&created=${encodeURIComponent(
        `>=${new Date(Date.now() - 60_000).toISOString()}`
      )}`
    )
    assert.equal(runList.status, 200)
    const runs = runList.body as { total_count: number; workflow_runs: Array<{ id: number }> }
    assert.equal(runs.workflow_runs.some((run) => run.id === runId), true)

    const jobs = await getJson(`${server.url}/repos/tester/yichuan-relay/actions/runs/${runId}/jobs`)
    assert.equal(jobs.status, 200)
    const jobList = jobs.body as { jobs: Array<{ status: string; conclusion: string }> }
    assert.equal(jobList.jobs.length, 1)
    assert.equal(jobList.jobs[0]?.conclusion, 'success')

    // Logs are a 302 to the zip endpoint; fetch follows it.
    const logs = await fetch(`${server.url}/repos/tester/yichuan-relay/actions/runs/${runId}/logs`)
    assert.equal(logs.status, 200)
    const zip = Buffer.from(await logs.arrayBuffer())
    assert.deepEqual([...zip.subarray(0, 2)], [0x50, 0x4b])
  } finally {
    await server.close()
  }
})

test('fake github: git data API upsert is readable through the contents API', async () => {
  const server = await createFakeGithubServer()
  try {
    await postJson(`${server.url}/user/repos`, { name: 'deploy', private: false, auto_init: true })
    const refs = await getJson(`${server.url}/repos/tester/deploy/git/refs`)
    const head = (refs.body as Array<{ ref: string; object: { sha: string } }>).find((ref) => ref.ref === 'refs/heads/main')
    assert.ok(head)
    const commit = await getJson(`${server.url}/repos/tester/deploy/git/commits/${head.object.sha}`)
    const treeSha = (commit.body as { tree: { sha: string } }).tree.sha
    assert.equal(typeof treeSha, 'string')

    const blob = await postJson(`${server.url}/repos/tester/deploy/git/blobs`, {
      content: Buffer.from('export const answer = 42\n', 'utf8').toString('base64'),
      encoding: 'base64'
    })
    assert.equal(blob.status, 201)
    const blobSha = (blob.body as { sha: string }).sha

    const tree = await postJson(`${server.url}/repos/tester/deploy/git/trees`, {
      base_tree: treeSha,
      tree: [{ path: 'relay/main.mjs', mode: '100644', type: 'blob', sha: blobSha }]
    })
    assert.equal(tree.status, 201)
    const newTreeSha = (tree.body as { sha: string }).sha

    const newCommit = await postJson(`${server.url}/repos/tester/deploy/git/commits`, {
      message: 'inject relay',
      tree: newTreeSha,
      parents: [head.object.sha],
      author: { name: 'Yichuan', email: 'yichuan@example.com', date: new Date().toISOString() }
    })
    assert.equal(newCommit.status, 201)
    const commitSha = (newCommit.body as { sha: string }).sha

    const patched = await postJson(`${server.url}/repos/tester/deploy/git/refs/heads/main`, { sha: commitSha, force: true }, 'PATCH')
    assert.equal(patched.status, 200)

    const file = await getJson(`${server.url}/repos/tester/deploy/contents/relay/main.mjs`)
    assert.equal(file.status, 200)
    const content = Buffer.from((file.body as { content: string }).content, 'base64').toString('utf8')
    assert.equal(content, 'export const answer = 42\n')

    const missing = await getJson(`${server.url}/repos/tester/deploy/contents/relay/nope.mjs`)
    assert.equal(missing.status, 404)
  } finally {
    await server.close()
  }
})

test('fake github: actions secrets public key and storage', async () => {
  const server = await createFakeGithubServer()
  try {
    await postJson(`${server.url}/user/repos`, { name: 'target-2', private: false })
    const key = await getJson(`${server.url}/repos/tester/target-2/actions/secrets/public-key`)
    assert.equal(key.status, 200)
    const keyBody = key.body as { key_id: string; key: string }
    assert.equal(keyBody.key_id, 'k')
    assert.equal(Buffer.from(keyBody.key, 'base64').length, 32)

    const put = await getJson(`${server.url}/repos/tester/target-2/actions/secrets/YIC_KEY`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ encrypted_value: 'sealed-base64', key_id: keyBody.key_id })
    })
    assert.ok(put.status < 300)
    assert.equal(server.state.secrets.get('tester/target-2')?.get('YIC_KEY'), 'sealed-base64')
  } finally {
    await server.close()
  }
})
