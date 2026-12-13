/**
 * D109: apply the API proxy to Chromium's session.
 *
 * Chromium owns proxy resolution, so `system` behaves like a browser: it reads
 * the Windows proxy settings — including the PAC script that Clash-like tools
 * install — instead of us parsing anything. `fixed_servers` pins one HTTP proxy
 * for every scheme, `direct` ignores both.
 *
 * Only API traffic (GitHub REST, Graph, OAuth) and the renderer share this
 * session; git is a separate process and never sees these rules.
 */

import { session, type Session } from 'electron'
import { chromiumProxyFor } from '../core/config/proxy'
import type { ProxyConfig } from '../core/types'

export function createProxyApplier(target: Session = session.defaultSession) {
  let applied: string | null = null
  return async (proxy: ProxyConfig): Promise<void> => {
    const config = chromiumProxyFor(proxy)
    const key = JSON.stringify(config)
    if (key === applied) return
    await target.setProxy(config)
    applied = key
    // D109: drop pooled sockets so the next API request cannot reuse a
    // connection opened under the previous proxy.
    await target.closeAllConnections().catch(() => undefined)
  }
}
