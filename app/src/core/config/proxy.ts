/**
 * D109: proxy setting → Chromium session proxy config.
 *
 * Only API traffic (GitHub REST, Microsoft Graph, OAuth token endpoints) uses
 * this; git push/pull keeps its two existing routes (direct, or OneDrive +
 * relay) and never sees these settings.
 *
 * `system` is the browser-like behaviour: Chromium asks Windows, so a PAC
 * script written by Clash/V2Ray is honoured without yichuan parsing it.
 */

import type { ProxyConfig, ProxyMode } from '../types'

export interface ChromiumProxyConfig {
  mode: 'system' | 'direct' | 'fixed_servers'
  /** `host:port`; only set for `fixed_servers`. */
  proxyRules?: string
}

export function isProxyMode(value: unknown): value is ProxyMode {
  return value === 'system' || value === 'manual' || value === 'direct'
}

/**
 * `manual` without a usable host/port must never break the app: fall back to
 * `system`, which is what a user expects when the proxy fields are empty.
 */
export function chromiumProxyFor(proxy: ProxyConfig | null | undefined): ChromiumProxyConfig {
  if (!proxy) return { mode: 'system' }
  if (proxy.mode === 'direct') return { mode: 'direct' }
  if (proxy.mode === 'manual') {
    const host = proxy.host.trim()
    if (host.length === 0 || !Number.isInteger(proxy.port) || proxy.port <= 0) return { mode: 'system' }
    return { mode: 'fixed_servers', proxyRules: `${host}:${proxy.port}` }
  }
  return { mode: 'system' }
}
