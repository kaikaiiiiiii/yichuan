/**
 * Encrypted credential store (IMPLEMENTATION.md §2/§7; ports.SecretStore).
 *
 * Ciphertext is produced by the platform key chain (`SecretBackend`, i.e.
 * Electron `safeStorage`/DPAPI in `main`); this module only owns the JSON
 * envelope and atomic persistence. It never holds the plaintext of anything it
 * is asked to store beyond the duration of a call.
 *
 * When the backend reports `available === false` the app must not pretend
 * credentials are safe (IMPLEMENTATION.md §2): `get` returns null and `set`
 * throws `not_configured`.
 */

import * as path from 'node:path'
import { YichuanError } from '../errors'
import type { Clock, SecretBackend, SecretStore } from '../ports'
import { readJson, writeJsonAtomic } from '../util/json'

export interface SecretStoreOptions {
  /** `dataDir` from AppPaths; the file is `<dataDir>/secrets.json`. */
  paths: { dataDir: string }
  backend: SecretBackend
  clock: Clock
}

interface SecretsFile {
  schema: 1
  /** Secret key → opaque ciphertext. May be empty. */
  items: Record<string, string>
}

const SECRETS_SCHEMA = 1

/** Chinese message shown when the OS key chain is unavailable. */
export const SECRET_BACKEND_UNAVAILABLE = '系统凭据库不可用，无法安全保存凭据。请检查系统登录状态后重试。'

function emptyFile(): SecretsFile {
  return { schema: SECRETS_SCHEMA, items: {} }
}

export function createSecretStore(options: SecretStoreOptions): SecretStore {
  const { backend, clock } = options
  const file = path.join(options.paths.dataDir, 'secrets.json')
  let items: Record<string, string> | null = null
  let loadPromise: Promise<Record<string, string>> | null = null
  let writeChain: Promise<void> = Promise.resolve()

  const assertAvailable = (): void => {
    if (!backend.available) {
      throw new YichuanError('not_configured', SECRET_BACKEND_UNAVAILABLE, {
        action: 'open_settings',
        detail: 'SecretBackend.available === false (safeStorage/DPAPI unavailable)'
      })
    }
  }

  const load = (): Promise<Record<string, string>> => {
    if (items !== null) return Promise.resolve(items)
    // Memoise the in-flight load: concurrent set() calls must all mutate the
    // same object, otherwise one caller's fresh `{}` can clobber another's.
    if (loadPromise === null) {
      loadPromise = (async (): Promise<Record<string, string>> => {
        const parsed = await readJson<SecretsFile>(file, emptyFile())
        const loaded: Record<string, string> = {}
        if (parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object') {
          for (const [key, value] of Object.entries(parsed.items)) {
            if (typeof value === 'string' && value.length > 0) loaded[key] = value
          }
        }
        items = loaded
        return loaded
      })()
    }
    return loadPromise
  }

  const persist = async (): Promise<void> => {
    const snapshot: SecretsFile = { schema: SECRETS_SCHEMA, items: { ...(items ?? {}) } }
    // Serialise writes: two concurrent set() calls must not interleave and the
    // snapshot taken here already contains every mutation so far, so the last
    // queued write is the most complete one. A failed write must not wedge the
    // queue for later writes (the caller still gets the original error).
    const write = async (): Promise<void> => {
      await writeJsonAtomic(file, snapshot)
    }
    const run = writeChain.then(write, write)
    writeChain = run.then(
      () => undefined,
      () => undefined
    )
    await run
    void clock
  }

  return {
    async get(key: string): Promise<string | null> {
      if (!backend.available) return null
      const stored = (await load())[key]
      if (stored === undefined) return null
      try {
        const plaintext = backend.decrypt(stored)
        return plaintext.length > 0 ? plaintext : null
      } catch {
        // A ciphertext from another machine/user (or a rotated OS key) is
        // simply "not available"; the caller re-prompts for the credential.
        return null
      }
    },

    async set(key: string, value: string): Promise<void> {
      assertAvailable()
      if (typeof value !== 'string' || value.length === 0) {
        throw new YichuanError('invalid_request', '凭据内容为空，未保存。', { detail: `key: ${key}` })
      }
      const loaded = await load()
      loaded[key] = backend.encrypt(value)
      await persist()
    },

    async remove(key: string): Promise<void> {
      assertAvailable()
      const loaded = await load()
      if (!(key in loaded)) return
      delete loaded[key]
      await persist()
    },

    async keys(): Promise<string[]> {
      if (!backend.available) return []
      return Object.keys(await load()).sort()
    }
  }
}
