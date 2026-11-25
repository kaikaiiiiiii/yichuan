/**
 * Test `SecretBackend` implementations (ports.ts).
 *
 * Production uses Electron `safeStorage` (DPAPI). Tests need a deterministic,
 * reversible backend: the store must behave exactly like the encrypted one
 * (ciphertext in the JSON file, plaintext only in memory) without depending on
 * the OS key chain.
 *
 * `createFakeSecretBackend()` is a stream cipher (XOR with a fixed key) plus
 * base64 — reversible, no plaintext visible. `createMemorySecretBackend()` is
 * the same contract but keeps an in-memory token table, which is handy when a
 * test wants to assert that the store round-tripped the *same* string.
 */

import type { SecretBackend, SecretStore } from '../ports'

const PREFIX = 'yichuan-test-v1:'

function xorBytes(input: Buffer, key: Buffer): Buffer {
  if (key.length === 0) throw new Error('fake secret backend: empty key')
  const out = Buffer.alloc(input.length)
  for (let i = 0; i < input.length; i += 1) {
    out[i] = (input[i] as number) ^ (key[i % key.length] as number)
  }
  return out
}

/** Reversible XOR+base64 backend; `available` is true like a healthy key chain. */
export function createFakeSecretBackend(key: string = 'yichuan-fake-backend-key'): SecretBackend {
  const keyBytes = Buffer.from(key, 'utf8')
  return {
    available: true,
    encrypt(plaintext: string): string {
      const encrypted = xorBytes(Buffer.from(plaintext, 'utf8'), keyBytes)
      return PREFIX + encrypted.toString('base64')
    },
    decrypt(stored: string): string {
      if (!stored.startsWith(PREFIX)) throw new Error('fake secret backend: unknown ciphertext format')
      const decoded = Buffer.from(stored.slice(PREFIX.length), 'base64')
      return xorBytes(decoded, keyBytes).toString('utf8')
    }
  }
}

/**
 * Memory-token backend: still encrypts (so the persisted form is not plaintext)
 * but a test can inspect the plaintext table through `peek`.
 */
export interface MemorySecretBackend extends SecretBackend {
  /** Plaintext values in insertion order (test-only). */
  peek(): string[]
}

export function createMemorySecretBackend(): MemorySecretBackend {
  const tokens = new Map<string, string>()
  let counter = 0
  return {
    available: true,
    encrypt(plaintext: string): string {
      counter += 1
      const token = `mem-${counter.toString(36)}`
      tokens.set(token, plaintext)
      return token
    },
    decrypt(stored: string): string {
      const value = tokens.get(stored)
      if (value === undefined) throw new Error('memory secret backend: unknown token')
      return value
    },
    peek(): string[] {
      return [...tokens.values()]
    }
  }
}

/**
 * Minimal in-memory `SecretStore`. The real implementation is
 * `core/credentials/secretStore.ts`; this one keeps tests that exercise a
 * single layer independent from the JSON file format.
 */
export interface MemorySecretStore extends SecretStore {
  readonly entries: Map<string, string>
}

export function createMemorySecretStore(): MemorySecretStore {
  const entries = new Map<string, string>()
  return {
    entries,
    async get(key: string): Promise<string | null> {
      return entries.get(key) ?? null
    },
    async set(key: string, value: string): Promise<void> {
      entries.set(key, value)
    },
    async remove(key: string): Promise<void> {
      entries.delete(key)
    },
    async keys(): Promise<string[]> {
      return [...entries.keys()]
    }
  }
}
