/**
 * D109: proxy setting — persistence, validation and application.
 *
 * Only API traffic is affected; the harness records the applied proxy instead of
 * touching a browser session (there is none in the kernel tests).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createE2eHarness } from '../testing/harness'
import type { ProxyConfig } from '../types'

test('proxy: the persisted setting is applied at startup and on change (D109)', async () => {
  const applied: ProxyConfig[] = []
  const h = await createE2eHarness({ applyProxy: (proxy) => void applied.push({ ...proxy }) })
  try {
    // init applies the default (follow system) before any API client is used.
    assert.deepEqual(applied[0], { mode: 'system', host: '', port: 0 })

    const settings = await h.service.updateSettings({
      proxy: { mode: 'manual', host: '127.0.0.1', port: 7890 }
    })
    assert.deepEqual(settings.proxy, { mode: 'manual', host: '127.0.0.1', port: 7890 })
    assert.deepEqual(applied.at(-1), { mode: 'manual', host: '127.0.0.1', port: 7890 })

    const snapshot = await h.service.snapshot()
    assert.deepEqual(snapshot.proxy, { mode: 'manual', host: '127.0.0.1', port: 7890 })

    const onDisk = await h.configStore.load()
    assert.deepEqual(onDisk.proxy, { mode: 'manual', host: '127.0.0.1', port: 7890 })

    // system/direct keep the typed host/port so switching back is non-destructive.
    const direct = await h.service.updateSettings({ proxy: { mode: 'direct' } })
    assert.deepEqual(direct.proxy, { mode: 'direct', host: '127.0.0.1', port: 7890 })
    assert.deepEqual(applied.at(-1), { mode: 'direct', host: '127.0.0.1', port: 7890 })
  } finally {
    await h.cleanup()
  }
})

test('proxy: manual mode requires a host and a valid port (D109)', async () => {
  const h = await createE2eHarness({ applyProxy: () => undefined })
  try {
    await assert.rejects(
      () => h.service.updateSettings({ proxy: { mode: 'manual', host: '   ', port: 7890 } }),
      /地址/u
    )
    await assert.rejects(
      () => h.service.updateSettings({ proxy: { mode: 'manual', host: '127.0.0.1', port: 0 } }),
      /端口/u
    )
    await assert.rejects(
      () => h.service.updateSettings({ proxy: { mode: 'manual', host: '127.0.0.1', port: 70000 } }),
      /端口/u
    )
    // Nothing invalid reached the config.
    const onDisk = await h.configStore.load()
    assert.deepEqual(onDisk.proxy, { mode: 'system', host: '', port: 0 })
  } finally {
    await h.cleanup()
  }
})
