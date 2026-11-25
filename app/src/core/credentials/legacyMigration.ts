/**
 * v1 → v2 credential migration (D66).
 *
 * Before accounts existed, PATs lived in one flat namespace (`github.pat.<item>`)
 * and the relay key under `relay.yicKey`. Now every GitHub secret is scoped by
 * account id. This moves the old keys under the first account and deletes them,
 * so an upgrade keeps the user's credentials instead of silently losing them.
 *
 * Idempotent: running it twice does nothing the second time (no legacy keys left).
 */

import type { SecretStore } from '../ports'
import { PERMISSION_ITEMS, SECRET_KEYS } from '../types'
import type { PermissionItem } from '../types'

export interface LegacyMigrationResult {
  /** Permission items whose PAT was carried over. */
  pats: number
  /** True when the relay key was carried over. */
  relay: boolean
}

export async function migrateLegacySecrets(
  secrets: SecretStore,
  accountId: string
): Promise<LegacyMigrationResult> {
  const keys = await secrets.keys()
  const legacyPats = keys.filter((key) => key.startsWith(SECRET_KEYS.legacyPatPrefix))
  const hasLegacyRelay = keys.includes(SECRET_KEYS.legacyRelayKey)
  const result: LegacyMigrationResult = { pats: 0, relay: false }
  if (legacyPats.length === 0 && !hasLegacyRelay) return result

  for (const key of legacyPats) {
    const item = key.slice(SECRET_KEYS.legacyPatPrefix.length)
    if (!(PERMISSION_ITEMS as readonly string[]).includes(item)) continue
    const value = await secrets.get(key)
    if (value !== null && value.length > 0) {
      await secrets.set(SECRET_KEYS.patFor(accountId, item as PermissionItem), value)
      result.pats += 1
    }
    await secrets.remove(key)
  }

  if (hasLegacyRelay) {
    const relayKey = await secrets.get(SECRET_KEYS.legacyRelayKey)
    if (relayKey !== null && relayKey.length > 0) {
      await secrets.set(SECRET_KEYS.relayKeyFor(accountId), relayKey)
      result.relay = true
    }
    await secrets.remove(SECRET_KEYS.legacyRelayKey)
  }

  return result
}
