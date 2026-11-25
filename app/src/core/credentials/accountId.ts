/**
 * Account ids (D66).
 *
 * An id is a **local, stable handle** used for three things only: the sidebar /
 * settings tab key, the secret-store namespace (`github.<id>.pat.<item>`,
 * `relay.<id>.yicKey`) and config bookkeeping. It is deliberately *not* derived
 * from the GitHub login — a login can be renamed, and two accounts must never
 * collide just because someone reused a name.
 */

/** Id given to the single account migrated from a v1 (single-account) config. */
export const LEGACY_ACCOUNT_ID = 'acc-legacy'

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

/** Short random id, e.g. `acc-7f3k2m`. */
export function createAccountId(random: () => number = Math.random): string {
  let suffix = ''
  for (let i = 0; i < 6; i += 1) {
    suffix += ALPHABET.charAt(Math.floor(random() * ALPHABET.length))
  }
  return `acc-${suffix}`
}
