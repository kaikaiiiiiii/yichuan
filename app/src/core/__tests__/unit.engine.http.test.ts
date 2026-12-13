/**
 * Local loopback HTTP API: ping, token gate, routes and error shape
 * (DESIGN §2.1 / D20 / P12).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { YichuanService } from '../api'
import type { AppSnapshot, DoctorReport, ObjectRecord, TaskRecord } from '../types'
import { createClock } from '../util/clock'
import { createLocalHttpServer } from '../services/httpServer'

const clock = createClock()

function objectRecord(id: string): ObjectRecord {
  return {
    id,
    kind: 'repo',
    transport: 'relay',
    name: 'proj',
    path: 'C:\\work\\proj',
    remote: { owner: 'me', repo: 'proj', url: 'https://github.com/me/proj.git' },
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

function taskRecord(id: string): TaskRecord {
  return {
    id,
    kind: 'push',
    transport: 'relay',
    direction: 'uplink',
    objectId: null,
    objectName: 'proj',
    target: null,
    base: null,
    targetSha: null,
    state: 'draft',
    phase: 'prepare',
    createdAt: clock.now(),
    updatedAt: clock.now(),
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

interface FakeServiceState {
  objects: ObjectRecord[]
  tasks: TaskRecord[]
  removed: string[]
  addRepoCalls: number
  createdRequests: unknown[]
  retried: string[]
}

function fakeSnapshot(state: FakeServiceState): AppSnapshot {
  return {
    app: { version: '0.0.0-test', startedAt: clock.now(), dataDir: 'C:\\data', httpUrl: 'http://127.0.0.1:1' },
    configured: { github: false, onedrive: false, relay: false, workspace: false },
    github: { accounts: [], activeAccountId: null, user: null, autoRefreshRepos: false, remoteRepos: null },
    notifications: { enabled: true },
    taskConcurrency: 10,
    taskHistoryLimit: 999,
    onedrive: { account: null, authorizedAt: null },
    proxy: { mode: 'system', host: '', port: 0 },
    relay: {
      configured: false,
      owner: null,
      repo: null,
      visibility: null,
      version: null,
      schema: null,
      deployedAt: null,
      deployedCommit: null,
      lastSelfCheck: null,
      repoUrl: null
    },
    relayDeployments: [],
    relaySelfChecks: [],
    workspace: { roots: [], validRoots: [] },
    objects: state.objects as AppSnapshot['objects'],
    tasks: state.tasks,
    quota: null,
    credentials: { github: [], onedrive: { authorized: false, account: null, expiresAt: null }, relayKey: false },
    lastRefreshAt: null,
    busy: []
  }
}

function fakeService(state: FakeServiceState): YichuanService {
  const service = {
    snapshot: async () => fakeSnapshot(state),
    listObjects: async () => state.objects,
    addRepo: async (request: { path: string }) => {
      state.addRepoCalls += 1
      const record = objectRecord(`obj_${state.objects.length + 1}`)
      record.path = request.path
      state.objects.push(record)
      return record
    },
    addDir: async () => {
      const record = objectRecord('obj_dir')
      record.kind = 'dir'
      state.objects.push(record)
      return record
    },
    removeObject: async (id: string) => {
      state.removed.push(id)
      state.objects = state.objects.filter((object) => object.id !== id)
    },
    probeObject: async (id: string) => ({
      object: state.objects.find((object) => object.id === id) ?? objectRecord(id),
      probe: { at: clock.now(), ok: true, error: null, branches: [] }
    }),
    listTasks: async () => state.tasks,
    createTask: async (request: unknown) => {
      state.createdRequests.push(request)
      const task = taskRecord(`20261120T000000-${String(state.tasks.length).padStart(6, 'a')}`)
      state.tasks.push(task)
      return task
    },
    getTask: async (id: string) => state.tasks.find((task) => task.id === id) ?? null,
    retryTask: async (id: string) => {
      state.retried.push(id)
      return taskRecord(`${id}-retry`)
    },
    runDoctor: async (): Promise<DoctorReport> => ({
      at: clock.now(),
      ok: true,
      sections: [{ name: 'git', ok: true, detail: 'ok', action: 'none' }]
    })
  }
  return service as unknown as YichuanService
}

async function withServer(
  run: (input: { baseUrl: string; token: string; state: FakeServiceState }) => Promise<void>
): Promise<void> {
  const state: FakeServiceState = { objects: [], tasks: [], removed: [], addRepoCalls: 0, createdRequests: [], retried: [] }
  const token = 'deadbeefdeadbeefdeadbeefdeadbeef'
  const server = createLocalHttpServer({
    service: fakeService(state),
    token,
    port: 0,
    clock,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      recent: () => [],
      file: ''
    }
  })
  const started = await server.start()
  try {
    await run({ baseUrl: started.url, token, state })
  } finally {
    await server.stop()
  }
}

function headers(token?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(token ? { 'x-yichuan-token': token } : {})
  }
}

test('http: GET /api/ping is unauthenticated; every other route requires the token', async () => {
  await withServer(async ({ baseUrl, token }) => {
    const ping = await fetch(`${baseUrl}/api/ping`)
    assert.equal(ping.status, 200)
    const pingBody = (await ping.json()) as { name: string; version: string; pid: number; startedAt: number }
    assert.equal(pingBody.name, 'yichuan')
    assert.equal(typeof pingBody.version, 'string')
    assert.equal(pingBody.pid, process.pid)
    assert.equal(typeof pingBody.startedAt, 'number')

    const unauthorized = await fetch(`${baseUrl}/api/status`)
    assert.equal(unauthorized.status, 401)
    const unauthorizedBody = (await unauthorized.json()) as { ok: boolean; error: { class: string } }
    assert.equal(unauthorizedBody.ok, false)
    assert.equal(unauthorizedBody.error.class, 'auth')

    const wrongToken = await fetch(`${baseUrl}/api/status`, { headers: headers('ffffffffffffffffffffffffffffffff') })
    assert.equal(wrongToken.status, 401)

    const authorized = await fetch(`${baseUrl}/api/status`, { headers: headers(token) })
    assert.equal(authorized.status, 200)
    const authorizedBody = (await authorized.json()) as { ok: boolean; result: AppSnapshot }
    assert.equal(authorizedBody.ok, true)
    assert.equal(authorizedBody.result.app.version, '0.0.0-test')
  })
})

test('http: objects routes (GET / POST / DELETE / probe)', async () => {
  await withServer(async ({ baseUrl, token, state }) => {
    const list = await fetch(`${baseUrl}/api/objects`, { headers: headers(token) })
    assert.equal(list.status, 200)
    assert.deepEqual(((await list.json()) as { result: unknown[] }).result, [])

    const created = await fetch(`${baseUrl}/api/objects`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ kind: 'repo', path: 'C:\\work\\proj' })
    })
    assert.equal(created.status, 200)
    assert.equal(state.addRepoCalls, 1)
    const createdBody = (await created.json()) as { result: ObjectRecord }
    assert.equal(createdBody.result.path, 'C:\\work\\proj')

    const probed = await fetch(`${baseUrl}/api/probe`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ objectId: createdBody.result.id })
    })
    assert.equal(probed.status, 200)
    assert.equal(((await probed.json()) as { result: { probe: { ok: boolean } } }).result.probe.ok, true)

    const removed = await fetch(`${baseUrl}/api/objects/${createdBody.result.id}`, {
      method: 'DELETE',
      headers: headers(token)
    })
    assert.equal(removed.status, 200)
    assert.deepEqual(state.removed, [createdBody.result.id])
  })
})

test('http: task routes and 404/400 error shapes', async () => {
  await withServer(async ({ baseUrl, token, state }) => {
    const created = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ kind: 'push', objectId: 'obj_1' })
    })
    assert.equal(created.status, 200)
    assert.equal(state.createdRequests.length, 1)
    const task = ((await created.json()) as { result: TaskRecord }).result

    const fetched = await fetch(`${baseUrl}/api/tasks/${task.id}`, { headers: headers(token) })
    assert.equal(fetched.status, 200)

    const missing = await fetch(`${baseUrl}/api/tasks/nope`, { headers: headers(token) })
    assert.equal(missing.status, 400)
    const missingBody = (await missing.json()) as { ok: boolean; error: { class: string; message: string; action: string } }
    assert.equal(missingBody.ok, false)
    assert.equal(missingBody.error.class, 'invalid_request')
    assert.equal(typeof missingBody.error.message, 'string')
    assert.equal(typeof missingBody.error.action, 'string')

    const retried = await fetch(`${baseUrl}/api/tasks/${task.id}/retry`, {
      method: 'POST',
      headers: headers(token),
      body: '{}'
    })
    assert.equal(retried.status, 200)
    assert.deepEqual(state.retried, [task.id])

    const doctor = await fetch(`${baseUrl}/api/doctor`, { method: 'POST', headers: headers(token), body: '{}' })
    assert.equal(doctor.status, 200)
    assert.equal(((await doctor.json()) as { result: DoctorReport }).result.ok, true)

    const noRoute = await fetch(`${baseUrl}/api/nope`, { headers: headers(token) })
    assert.equal(noRoute.status, 404)

    const badJson = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: headers(token),
      body: '{ not json'
    })
    assert.equal(badJson.status, 400)
    assert.equal(((await badJson.json()) as { error: { class: string } }).error.class, 'invalid_request')

    const tooLarge = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: headers(token),
      body: 'x'.repeat(1024 * 1024 + 32)
    })
    assert.equal(tooLarge.status, 400)
  })
})
