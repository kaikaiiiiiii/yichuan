/**
 * `fetch` apply path with a **real** git: local repos, real bundles, real
 * merge (D49/D52). Apple-side only — the relay/GitHub/OneDrive parts are not
 * involved, so the test proves the local application logic in isolation.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ObjectIndex } from '../ports'
import type { ObjectRecord, TaskRecord } from '../types'
import { createClock } from '../util/clock'
import { createCommandRunner } from '../util/exec'
import { createGit } from '../util/git'
import { applyFetch } from '../tasks/kinds/fetch'
import type { KindContext, ResultPackage, TaskEngineDeps } from '../tasks/types'

const runner = createCommandRunner()
const git = createGit(runner)
const clock = createClock()

const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  recent: () => [],
  file: ''
}

async function gitCmd(cwd: string, ...args: string[]): Promise<string> {
  const result = await runner.run('git', args, { cwd })
  assert.equal(result.code, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

async function makeRepo(dir: string, userName = 'T'): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  await gitCmd(dir, 'init', '-b', 'main')
  await gitCmd(dir, 'config', 'user.name', userName)
  await gitCmd(dir, 'config', 'user.email', `${userName.toLowerCase()}@example.com`)
}

async function commitFile(dir: string, file: string, content: string, message: string): Promise<string> {
  await fs.writeFile(path.join(dir, file), content, 'utf8')
  await gitCmd(dir, 'add', '-A')
  await gitCmd(dir, 'commit', '-m', message)
  return gitCmd(dir, 'rev-parse', 'HEAD')
}

function kindContext(index: ObjectIndex): KindContext {
  const deps = {
    git,
    index,
    clock,
    paths: { packagesDir: path.join(os.tmpdir(), 'yichuan-fetch-test-packages') }
  } as unknown as TaskEngineDeps
  return { deps, clock, logger, appVersion: 'test' }
}

function fetchTask(objectId: string, url: string): TaskRecord {
  return {
    id: '20261120T000000-aaaaaa',
    kind: 'fetch',
    transport: 'relay',
    direction: 'downlink',
    objectId,
    objectName: 'proj',
    target: { owner: 'me', repo: 'proj', url, ref: 'refs/heads/main' },
    base: null,
    targetSha: null,
    state: 'applying',
    phase: 'download',
    createdAt: clock.now(),
    updatedAt: clock.now(),
    dispatchedAt: clock.now(),
    finishedAt: null,
    runId: 1,
    runUrl: null,
    runStatus: 'completed',
    runConclusion: 'success',
    package: null,
    od: { in: null, out: `out/${'20261120T000000-aaaaaa'}.tar` },
    options: {},
    author: null,
    progress: {},
    error: null,
    attempts: 1,
    lastCheckedAt: null,
    applied: null
  }
}

function objectRecord(id: string, repoPath: string, url: string): ObjectRecord {
  return {
    id,
    kind: 'repo',
    transport: 'relay',
    name: 'proj',
    path: repoPath,
    remote: { owner: 'me', repo: 'proj', url },
    target: null,
    bases: {},
    currentBranch: 'main',
    addedAt: clock.now(),
    lastActivityAt: clock.now(),
    lastProbe: null,
    credentialMode: 'account',
    remoteKey: 'me/proj'
  }
}

function fakeIndex(record: ObjectRecord): ObjectIndex {
  return { get: (id: string) => (id === record.id ? record : undefined) } as unknown as ObjectIndex
}

async function seedResultPackage(input: {
  resultDir: string
  bundleSource: string
  sha: string | null
  ok?: boolean
}): Promise<ResultPackage> {
  await fs.mkdir(path.join(input.resultDir, 'payload'), { recursive: true })
  await fs.copyFile(input.bundleSource, path.join(input.resultDir, 'payload', 'bundle.bundle'))
  const nowIso = new Date(clock.now()).toISOString()
  await fs.writeFile(
    path.join(input.resultDir, 'status.json'),
    JSON.stringify({
      txn: '20261120T000000-aaaaaa',
      ok: input.ok ?? true,
      phase: 'done',
      error_class: null,
      message: null,
      sha: input.sha,
      bytes: 1,
      started_at: nowIso,
      finished_at: nowIso
    }),
    'utf8'
  )
  return {
    outPath: 'out/x.tar',
    packageDir: path.dirname(input.resultDir),
    resultDir: input.resultDir,
    status: {
      txn: '20261120T000000-aaaaaa',
      ok: input.ok ?? true,
      phase: 'done',
      error_class: null,
      message: null,
      sha: input.sha,
      bytes: 1,
      started_at: nowIso,
      finished_at: nowIso
    }
  }
}

test('applyFetch: bundle + std remote-tracking refs + current-branch fast-forward (D49/D52)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-fetch-'))
  try {
    const remote = path.join(root, 'remote')
    const local = path.join(root, 'local')
    await makeRepo(remote)
    const sha1 = await commitFile(remote, 'a.txt', 'one', 'c1')
    const sha2 = await commitFile(remote, 'a.txt', 'two', 'c2')
    const sha3 = await commitFile(remote, 'b.txt', 'three', 'c3')

    await gitCmd(root, 'clone', remote, local)
    await gitCmd(local, 'reset', '--hard', sha1)

    const bundle = path.join(root, 'payload.bundle')
    await gitCmd(remote, 'bundle', 'create', bundle, `${sha1}..refs/heads/main`)

    const result = await seedResultPackage({ resultDir: path.join(root, 'result'), bundleSource: bundle, sha: sha3 })
    const record = objectRecord('obj_local', local, 'https://github.com/me/proj.git')
    record.bases['refs/heads/main'] = sha1
    const task = fetchTask(record.id, record.remote?.url as string)
    task.base = sha1

    const outcome = await applyFetch(kindContext(fakeIndex(record)), task, result)
    assert.equal(outcome.state, 'done', JSON.stringify(outcome.error))
    assert.equal(outcome.bases?.['refs/heads/main'], sha3)
    assert.equal(outcome.applied?.merge, 'fast_forward')
    assert.equal(outcome.applied?.conflict, false)
    assert.equal(outcome.applied?.branch, 'main')

    const head = await gitCmd(local, 'rev-parse', 'HEAD')
    assert.equal(head, sha3)
    // Standard remote-tracking ref is updated, exactly like `git fetch`.
    assert.equal(await gitCmd(local, 'rev-parse', 'refs/remotes/origin/main'), sha3)
    void sha2
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('applyFetch: a merge conflict fails the task with merge_conflict (D52, applied.conflict)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-fetch-conflict-'))
  try {
    const remote = path.join(root, 'remote')
    const local = path.join(root, 'local')
    await makeRepo(remote)
    const base = await commitFile(remote, 'a.txt', 'base', 'c1')
    const remoteTip = await commitFile(remote, 'a.txt', 'remote-change', 'c2')

    await gitCmd(root, 'clone', remote, local)
    await gitCmd(local, 'reset', '--hard', base)
    await commitFile(local, 'a.txt', 'local-change', 'local c2')

    const bundle = path.join(root, 'payload.bundle')
    await gitCmd(remote, 'bundle', 'create', bundle, `${base}..refs/heads/main`)

    const result = await seedResultPackage({ resultDir: path.join(root, 'result'), bundleSource: bundle, sha: remoteTip })
    const record = objectRecord('obj_conflict', local, 'https://github.com/me/proj.git')
    record.bases['refs/heads/main'] = base
    const task = fetchTask(record.id, record.remote?.url as string)
    task.base = base

    const outcome = await applyFetch(kindContext(fakeIndex(record)), task, result)
    assert.equal(outcome.state, 'failed')
    assert.equal(outcome.error?.class, 'merge_conflict')
    assert.equal(outcome.error?.action, 'fix_local_repo')
    assert.equal(outcome.applied?.conflict, true)
    assert.equal(outcome.applied?.merge, 'merge')
    // The remote-tracking ref is still updated so a later retry can merge.
    assert.equal(outcome.bases?.['refs/heads/main'], remoteTip)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
