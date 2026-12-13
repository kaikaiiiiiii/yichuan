/**
 * Object index + task store + GUI.md §8 badge derivation.
 * All tests use temp dirs and (where possible) injected fakes.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { GitPort } from '../ports'
import type { ObjectRecord, ProbeResult } from '../types'
import { createPaths } from '../util/paths'
import { createClock } from '../util/clock'
import { remoteLabel, sanitizeRemoteUrl } from '../objects/inspector'
import { createObjectIndex, normalizeLocalPath } from '../objects/store'
import { createTaskStore, TASK_HISTORY_LIMIT } from '../tasks/store'
import { openAppDatabase } from '../db/database'
import { buildBranchStatuses, computeBranchStatuses, deriveBadge } from '../objects/inspector'
import type { TaskRecord } from '../types'

const clock = createClock()

async function tempPaths(): Promise<{ dir: string; paths: ReturnType<typeof createPaths>; cleanup: () => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-store-'))
  return {
    dir,
    paths: createPaths({ dataDir: dir }),
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
}

function objectRecord(overrides: Partial<ObjectRecord> = {}): ObjectRecord {
  const now = clock.now()
  return {
    id: `obj_${Math.random().toString(36).slice(2)}`,
    kind: 'repo',
    transport: 'relay',
    name: 'repo',
    path: path.join(os.tmpdir(), 'yichuan-fake-repo'),
    remote: { owner: 'me', repo: 'proj', url: 'https://github.com/me/proj.git' },
    target: null,
    bases: {},
    currentBranch: 'main',
    addedAt: now,
    lastActivityAt: now,
    lastProbe: null,
    credentialMode: 'account',
    remoteKey: 'me/proj',
    ...overrides
  }
}

function taskRecord(id: string, state: TaskRecord['state'], createdAt: number, kind: TaskRecord['kind'] = 'push'): TaskRecord {
  return {
    id,
    kind,
    transport: 'relay',
    direction: kind === 'push' || kind === 'snapshot' ? 'uplink' : 'downlink',
    objectId: 'obj_1',
    objectName: 'proj',
    target: { owner: 'me', repo: 'proj', url: 'https://github.com/me/proj.git', ref: 'refs/heads/main' },
    base: null,
    targetSha: null,
    state,
    phase: 'prepare',
    createdAt,
    updatedAt: createdAt,
    dispatchedAt: null,
    finishedAt: null,
    runId: null,
    runUrl: null,
    runStatus: null,
    runConclusion: null,
    package: null,
    od: { in: null, out: null },
    options: {},
    author: null,
    progress: {},
    error: null,
    attempts: 0,
    lastCheckedAt: null,
    applied: null
  }
}

// ---------------------------------------------------------------------------
// Object index
// ---------------------------------------------------------------------------

test('object index: add / dedupe / find / persist / remove', async () => {
  const { paths, cleanup } = await tempPaths()
  try {
    const index = createObjectIndex(paths, clock)
    await index.load()
    assert.equal(index.list().length, 0)

    const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-repo-'))
    try {
      const record = objectRecord({
        path: repoPath,
        remotes: [{ name: 'origin', url: 'https://github.com/me/proj.git', githubFullName: 'me/proj' }],
        target: { owner: 'me', repo: 'site', url: 'https://github.com/me/site.git', ref: 'refs/heads/gh-pages' }
      })
      await index.add(record)
      assert.equal(index.list().length, 1)

      // Same path (with a trailing separator) is the same object.
      await assert.rejects(
        index.add(objectRecord({ path: repoPath + path.sep })),
        (error: unknown) => String(error).includes('已登记')
      )
      // Same remote, different local path: a repo object may exist once.
      const otherPath = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-repo2-'))
      try {
        await assert.rejects(
          index.add(objectRecord({ path: otherPath })),
          (error: unknown) => String(error).includes('已登记')
        )
      } finally {
        await fs.rm(otherPath, { recursive: true, force: true })
      }

      assert.equal(index.findByPath(repoPath)?.id, record.id)
      assert.equal(index.findByPath(repoPath + path.sep)?.id, record.id)
      assert.equal(index.findByRemote('ME', 'Proj')?.id, record.id)
      assert.equal(index.findByRemote('other', 'proj'), undefined)

      await index.update(record.id, { name: 'renamed', bases: { 'refs/heads/main': 'a'.repeat(40) } })
      assert.equal(index.get(record.id)?.name, 'renamed')

      // Reload from disk.
      const reloaded = createObjectIndex(paths, clock)
      await reloaded.load()
      assert.equal(reloaded.list().length, 1)
      assert.equal(reloaded.get(record.id)?.bases['refs/heads/main'], 'a'.repeat(40))
      // D105: basic attributes survive a restart, so start-up never has to
      // re-inspect every library to show kind / remote / branch / target.
      const restored = reloaded.get(record.id)
      assert.equal(restored?.kind, 'repo')
      assert.equal(restored?.name, 'renamed')
      assert.equal(restored?.remote?.owner, 'me')
      assert.equal(restored?.currentBranch, 'main')
      assert.equal(restored?.remotes?.[0]?.githubFullName, 'me/proj')
      assert.equal(restored?.target?.ref, 'refs/heads/gh-pages')

      await reloaded.touch(record.id, 42)
      assert.equal(reloaded.get(record.id)?.lastActivityAt, 42)

      await reloaded.remove(record.id)
      assert.equal(reloaded.list().length, 0)
      assert.equal(normalizeLocalPath(repoPath), normalizeLocalPath(repoPath + path.sep))
      reloaded.close()
    } finally {
      await fs.rm(repoPath, { recursive: true, force: true })
    }
    index.close()
  } finally {
    await cleanup()
  }
})

test('object index: corrupt file is backed up as .bad and loads empty', async () => {
  const { paths, cleanup } = await tempPaths()
  try {
    await fs.mkdir(path.dirname(paths.indexFile), { recursive: true })
    await fs.writeFile(paths.indexFile, '{ this is not json', 'utf8')
    const index = createObjectIndex(paths, clock)
    await index.load()
    assert.deepEqual(index.list(), [])
    const backup = await fs.stat(`${paths.indexFile}.bad`).catch(() => null)
    assert.ok(backup, 'index.json.bad should exist')
    index.close()
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------
// Task store (D59)
// ---------------------------------------------------------------------------

test('task store: trim keeps the newest 999 done tasks and never trims failed/in-flight', async () => {
  const { paths, cleanup } = await tempPaths()
  try {
    const store = createTaskStore(paths, clock)
    await store.load()

    const baseTime = 1_700_000_000_000
    const doneCount = TASK_HISTORY_LIMIT + 6
    let cursor = 0
    for (; cursor < doneCount; cursor += 1) {
      await store.add(taskRecord(`20261120T0000${String(cursor).padStart(2, '0')}-aaaaaa`, 'done', baseTime + cursor))
    }
    const failedIds = ['fail-1', 'fail-2']
    for (const id of failedIds) await store.add(taskRecord(id, 'failed', baseTime - 100))
    const invalidIds = ['invalid-1']
    for (const id of invalidIds) await store.add(taskRecord(id, 'invalid', baseTime - 200))
    const activeIds = ['draft-1', 'dispatched-1']
    await store.add(taskRecord('draft-1', 'draft', baseTime - 300))
    await store.add(taskRecord('dispatched-1', 'dispatched', baseTime - 400))

    await store.trim()
    const tasks = store.list()
    const done = tasks.filter((task) => task.state === 'done')
    assert.equal(done.length, TASK_HISTORY_LIMIT)
    // Newest records survive: the six oldest done tasks are gone.
    assert.equal(done[done.length - 1]?.createdAt, baseTime + 6)
    assert.equal(tasks.filter((task) => task.state === 'failed').length, 2)
    assert.equal(tasks.filter((task) => task.state === 'invalid').length, 1)
    assert.ok(tasks.some((task) => task.id === 'draft-1'))
    assert.ok(tasks.some((task) => task.id === 'dispatched-1'))

    // Persisted state matches.
    const reloaded = createTaskStore(paths, clock)
    await reloaded.load()
    assert.equal(reloaded.list().filter((task) => task.state === 'done').length, TASK_HISTORY_LIMIT)
    assert.equal(reloaded.get('fail-1')?.state, 'failed')
    reloaded.close()
    store.close()
  } finally {
    await cleanup()
  }
})

test('task store: structural corruption backs up and starts empty', async () => {
  const { paths, cleanup } = await tempPaths()
  try {
    await fs.mkdir(path.dirname(paths.tasksFile), { recursive: true })
    await fs.writeFile(paths.tasksFile, JSON.stringify({ schema: 1, tasks: 'nope' }), 'utf8')
    const store = createTaskStore(paths, clock)
    await store.load()
    assert.deepEqual(store.list(), [])
    assert.ok(await fs.stat(`${paths.tasksFile}.bad`).catch(() => null))
    store.close()
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------
// Branch status / badge (GUI.md §8)
// ---------------------------------------------------------------------------

interface FakeGitOptions {
  localBranches: Array<{ name: string; sha: string; current: boolean }>
  /** D70: explicit local→remote mappings. */
  upstreams?: Array<{ name: string; remote: string; branch: string }>
  knownCommits?: Set<string>
  /** ancestor pairs [ancestor, descendant] */
  ancestors?: Array<[string, string]>
  counts?: Record<string, number>
}

function fakeGit(options: FakeGitOptions): GitPort {
  return {
    branches: async () => options.localBranches,
    upstreams: async () => options.upstreams ?? [],
    setUpstream: async () => undefined,
    catFileExists: async (_path: string, rev: string) => options.knownCommits?.has(rev) ?? false,
    isAncestor: async (_path: string, ancestor: string, descendant: string) =>
      options.ancestors?.some(([a, d]) => a === ancestor && d === descendant) ?? false,
    revListCount: async (_path: string, range: string) => options.counts?.[range] ?? 0
  } as unknown as GitPort
}

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)

test('branch status: equal / ahead / behind(unknown locally) / diverged / remote-only / local-only', async () => {
  const object = objectRecord({
    bases: { 'refs/heads/main': A, 'refs/heads/dev': B },
    currentBranch: 'main'
  })

  const equalGit = fakeGit({
    localBranches: [{ name: 'main', sha: A, current: true }],
    knownCommits: new Set([A]),
    ancestors: [[A, A]]
  })
  const equal = await buildBranchStatuses({ object, git: equalGit, remoteRefs: { 'refs/heads/main': A } })
  const mainEqual = equal.find((branch) => branch.ref === 'refs/heads/main')
  assert.equal(mainEqual?.relation, 'equal')
  assert.equal(mainEqual?.ahead, 0)
  assert.equal(mainEqual?.isCurrent, true)
  assert.equal(deriveBadge(object, { at: 1, ok: true, error: null, branches: equal }, []), 'equal')

  const aheadGit = fakeGit({
    localBranches: [{ name: 'main', sha: B, current: true }],
    knownCommits: new Set([A, B]),
    ancestors: [[A, B]],
    counts: { [`${A}..${B}`]: 3 }
  })
  const ahead = await buildBranchStatuses({ object, git: aheadGit, remoteRefs: { 'refs/heads/main': A } })
  const mainAhead = ahead.find((branch) => branch.ref === 'refs/heads/main')
  assert.equal(mainAhead?.relation, 'ahead')
  assert.equal(mainAhead?.ahead, 3)
  assert.equal(deriveBadge(object, { at: 1, ok: true, error: null, branches: ahead }, []), 'ahead')

  // Remote sha is not present locally: cannot distinguish behind from diverged.
  const behindGit = fakeGit({
    localBranches: [{ name: 'main', sha: B, current: true }],
    knownCommits: new Set([B])
  })
  const behind = await buildBranchStatuses({ object, git: behindGit, remoteRefs: { 'refs/heads/main': C } })
  const mainBehind = behind.find((branch) => branch.ref === 'refs/heads/main')
  assert.equal(mainBehind?.relation, 'behind')
  assert.equal(mainBehind?.ahead, null)
  assert.equal(mainBehind?.hasRemoteUpdate, true)
  assert.equal(deriveBadge(object, { at: 1, ok: true, error: null, branches: behind }, []), 'remote_update')

  const divergedGit = fakeGit({
    localBranches: [{ name: 'main', sha: B, current: true }],
    knownCommits: new Set([A, B, C]),
    ancestors: [],
    counts: { [`${C}..${B}`]: 2 }
  })
  const diverged = await buildBranchStatuses({ object, git: divergedGit, remoteRefs: { 'refs/heads/main': C } })
  const mainDiverged = diverged.find((branch) => branch.ref === 'refs/heads/main')
  assert.equal(mainDiverged?.relation, 'diverged')
  assert.equal(mainDiverged?.ahead, 2)
  assert.equal(mainDiverged?.hasRemoteUpdate, true)
  assert.equal(deriveBadge(object, { at: 1, ok: true, error: null, branches: diverged }, []), 'diverged')

  // Remote-only and local-only branches are reported too.
  const mixed = await buildBranchStatuses({
    object,
    git: fakeGit({
      localBranches: [{ name: 'feature', sha: B, current: false }],
      knownCommits: new Set([B])
    }),
    remoteRefs: { 'refs/heads/main': A }
  })
  const remoteOnly = mixed.find((branch) => branch.ref === 'refs/heads/main')
  assert.equal(remoteOnly?.remoteOnly, true)
  assert.equal(remoteOnly?.relation, 'behind')
  const localOnly = mixed.find((branch) => branch.ref === 'refs/heads/feature')
  assert.equal(localOnly?.localOnly, true)
  assert.equal(localOnly?.relation, 'ahead')
})

test('badge: syncing wins; missing/failed probe is unknown; dir objects use their target ref', async () => {
  const probe: ProbeResult = {
    at: 1,
    ok: true,
    error: null,
    branches: [
      {
        ref: 'refs/heads/main',
        name: 'main',
        localSha: A,
        remoteSha: B,
        relation: 'behind',
        ahead: null,
        hasRemoteUpdate: true,
        isCurrent: true,
        remoteOnly: false,
        localOnly: false,
        upstream: null
      }
    ]
  }
  const object = objectRecord({ bases: { 'refs/heads/main': B } })
  assert.equal(deriveBadge(object, probe, ['task-1']), 'syncing')
  assert.equal(deriveBadge(object, null, []), 'unknown')
  assert.equal(deriveBadge(object, { at: 1, ok: false, error: 'boom', branches: [] }, []), 'unknown')

  const dirObject = objectRecord({
    kind: 'dir',
    transport: 'relay',
    remote: null,
    target: { owner: 'me', repo: 'site', url: 'https://github.com/me/site.git', ref: 'refs/heads/gh-pages' },
    bases: { 'refs/heads/gh-pages': C }
  })
  const dirProbe: ProbeResult = {
    at: 1,
    ok: true,
    error: null,
    branches: [
      {
        ref: 'refs/heads/gh-pages',
        name: 'gh-pages',
        localSha: null,
        remoteSha: C,
        relation: 'equal',
        ahead: 0,
        hasRemoteUpdate: false,
        isCurrent: false,
        remoteOnly: true,
        localOnly: false,
        upstream: null
      }
    ]
  }
  assert.equal(deriveBadge(dirObject, dirProbe, []), 'equal')

  // Cached branch statuses (no fresh probe) behave like a probe result.
  const cached = await computeBranchStatuses({
    object,
    git: fakeGit({ localBranches: [{ name: 'main', sha: A, current: true }], knownCommits: new Set([A, B]) })
  })
  assert.equal(cached.length, 1)
})

test('remote urls: credentials are stripped before display or persistence (D73)', () => {
  assert.equal(
    sanitizeRemoteUrl('http://kaikai:secret@pi.local:3000/kaikai/hide-blog.git'),
    'http://pi.local:3000/kaikai/hide-blog.git'
  )
  assert.equal(sanitizeRemoteUrl('git@github.com:me/repo.git'), 'git@github.com:me/repo.git')
  assert.equal(sanitizeRemoteUrl('https://github.com/me/repo.git'), 'https://github.com/me/repo.git')
  assert.equal(remoteLabel('http://kaikai:secret@pi.local:3000/kaikai/hide-blog.git'), 'pi.local:3000/kaikai/hide-blog')
  assert.equal(remoteLabel('git@github.com:me/repo.git'), 'github.com/me/repo')
  assert.equal(remoteLabel(''), '')
})

test('sqlite migration: imports legacy index.json and tasks.json once', async () => {
  const { paths, cleanup } = await tempPaths()
  const db = openAppDatabase(paths.databaseFile)
  try {
    const object = objectRecord({ path: path.join(paths.dataDir, 'legacy-object') })
    await fs.writeFile(paths.indexFile, JSON.stringify({ schema: 2, objects: [object] }), 'utf8')
    await fs.writeFile(
      paths.tasksFile,
      JSON.stringify({ schema: 1, tasks: [taskRecord('legacy-task', 'done', 1_700_000_000_000)] }),
      'utf8'
    )

    const index = createObjectIndex(paths, clock, { database: db })
    await index.load()
    const store = createTaskStore(paths, clock, { database: db })
    await store.load()

    assert.equal(index.get(object.id)?.path, object.path)
    assert.equal(store.get('legacy-task')?.state, 'done')
    assert.ok(await fs.stat(`${paths.indexFile}.migrated`).catch(() => null))
    assert.ok(await fs.stat(`${paths.tasksFile}.migrated`).catch(() => null))
  } finally {
    db.close()
    await cleanup()
  }
})

test('task store: configurable retention and clearCompleted only remove done history', async () => {
  const { paths, cleanup } = await tempPaths()
  try {
    const store = createTaskStore(paths, clock)
    await store.load()
    const base = 1_700_000_000_000
    for (let i = 0; i < 5; i += 1) {
      await store.add(taskRecord(`done-${i}`, 'done', base + i))
    }
    await store.add(taskRecord('failed-keep', 'failed', base - 1))
    await store.add(taskRecord('draft-keep', 'draft', base - 2))

    await store.trim(2)
    assert.deepEqual(
      store.list().filter((task) => task.state === 'done').map((task) => task.id),
      ['done-4', 'done-3']
    )

    assert.equal(await store.clearCompleted(), 2)
    assert.equal(store.list().filter((task) => task.state === 'done').length, 0)
    assert.equal(store.get('failed-keep')?.state, 'failed')
    assert.equal(store.get('draft-keep')?.state, 'draft')
    store.close()
  } finally {
    await cleanup()
  }
})
