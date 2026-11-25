/**
 * `createYichuanService` wiring smoke test: init loads stores, starts the
 * loopback HTTP server, exposes an empty-but-valid snapshot and disposes
 * cleanly. Everything runs over a temp dir; no Electron, no network.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { SecretBackend } from '../ports'
import { createPaths } from '../util/paths'
import { createClock } from '../util/clock'
import { createLogger } from '../util/logger'
import { createCommandRunner } from '../util/exec'
import { createYichuanService } from '../services/yichuanService'

test('service: init → snapshot → local HTTP → dispose', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-service-'))
  const paths = createPaths({ dataDir: dir, relayTemplateDir: path.join(dir, 'missing-relay') })
  const clock = createClock()
  const logger = createLogger({ file: paths.logFile, clock })
  const runner = createCommandRunner()
  const backend: SecretBackend = {
    available: true,
    encrypt: (plaintext) => Buffer.from(plaintext, 'utf8').toString('base64'),
    decrypt: (stored) => Buffer.from(stored, 'base64').toString('utf8')
  }
  let service: Awaited<ReturnType<typeof createYichuanService>> | null = null
  try {
    service = await createYichuanService({
      paths,
      clock,
      logger,
      runner,
      secretBackend: backend,
      openExternal: { open: async (): Promise<void> => undefined },
      appVersion: '0.0.0-test'
    })
    const identity = await service.init()
    assert.equal(identity.version, '0.0.0-test')
    assert.equal(identity.dataDir, dir)
    assert.match(identity.httpUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+$/u)

    const info = service.localServiceInfo()
    assert.ok(info)
    assert.equal(info?.host, '127.0.0.1')
    assert.match(info?.token ?? '', /^[0-9a-f]{32}$/u)

    // /api/ping answers without the token; /api/status requires it.
    const ping = await fetch(`${identity.httpUrl}/api/ping`)
    assert.equal(ping.status, 200)
    const status = await fetch(`${identity.httpUrl}/api/status`)
    assert.equal(status.status, 401)
    const authorized = await fetch(`${identity.httpUrl}/api/status`, {
      headers: { 'x-yichuan-token': info?.token ?? '' }
    })
    assert.equal(authorized.status, 200)

    const snapshot = await service.snapshot()
    assert.deepEqual(snapshot.objects, [])
    assert.deepEqual(snapshot.tasks, [])
    assert.equal(snapshot.configured.github, false)
    assert.equal(snapshot.configured.onedrive, false)
    assert.equal(snapshot.configured.relay, false)
    assert.equal(snapshot.credentials.relayKey, false)
    assert.equal(snapshot.app.version, '0.0.0-test')

    const settings = await service.settings()
    assert.equal(settings.appVersion, '0.0.0-test')
    assert.equal(settings.dataDir, dir)

    const doctor = await service.runDoctor()
    assert.equal(doctor.ok, false) // nothing configured yet
    assert.ok(doctor.sections.length >= 5)
    assert.ok(doctor.sections.every((section) => typeof section.action === 'string'))

    const tasks = await service.listTasks({ state: 'all' })
    assert.deepEqual(tasks, [])
  } finally {
    await service?.dispose().catch(() => undefined)
    await fs.rm(dir, { recursive: true, force: true })
  }
})
