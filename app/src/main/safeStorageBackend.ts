/**
 * Encrypt-at-rest backend for the credential store (BUILD.md §1 / D17).
 *
 * On Windows `safeStorage` is DPAPI, so the key is bound to the current OS user
 * and no passphrase is ever stored. If the platform refuses to provide an
 * encryption key we report `available = false` and **throw** from
 * encrypt/decrypt: IMPLEMENTATION.md §2 explicitly forbids silently storing
 * plaintext credentials.
 */

import { safeStorage } from 'electron'
import type { SecretBackend } from '../core/ports'

function unavailable(): Error {
  return new Error(
    '操作系统未提供可用的加密凭据库（safeStorage 不可用），无法安全保存凭据。请检查系统登录状态后重试。'
  )
}

export function createSafeStorageBackend(): SecretBackend {
  // `isEncryptionAvailable()` can change during the session (e.g. keyring gets
  // unlocked), so it is consulted per call. Caching it would keep the app
  // broken for a whole session after a transient failure.
  const isAvailable = (): boolean => {
    try {
      return safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  return {
    get available(): boolean {
      return isAvailable()
    },
    encrypt(plaintext: string): string {
      if (!isAvailable()) throw unavailable()
      return safeStorage.encryptString(plaintext).toString('base64')
    },
    decrypt(stored: string): string {
      if (!isAvailable()) throw unavailable()
      try {
        return safeStorage.decryptString(Buffer.from(stored, 'base64'))
      } catch (err) {
        // Wrong OS user / rotated DPAPI key: never fall back to treating the
        // ciphertext as plaintext.
        throw new Error(`凭据解密失败，可能需要在设置中重新录入。(${(err as Error).message})`)
      }
    }
  }
}
