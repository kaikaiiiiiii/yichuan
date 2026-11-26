/**
 * YIC_KEY envelope: ChaCha20-Poly1305 (OPERATIONS.md §5, IMPLEMENTATION.md §7).
 *
 * Wire format (shared with the relay's `crypto.mjs`):
 *
 *     base64( nonce[12] || ciphertext[..] || tag[16] )
 *
 * The AEAD is implemented in `chacha20poly1305.ts` instead of `node:crypto`:
 * Electron's BoringSSL build does not expose `chacha20-poly1305`
 * (`createCipheriv` throws `Unknown cipher`), while the relay runner and plain
 * Node/OpenSSL do. Using the same pure implementation on the APP side keeps the
 * wire format identical everywhere. The key itself is 32 random bytes from
 * `crypto.randomBytes(32)`, base64 encoded; it is generated once, stored in the
 * OS key chain and written as the relay repo's single `YIC_KEY` secret (D14).
 */

import { randomBytes } from 'node:crypto'
import { YichuanError } from '../errors'
import {
  CHACHA20_KEY_BYTES,
  CHACHA20_NONCE_BYTES,
  chacha20Poly1305Open,
  chacha20Poly1305Seal,
  POLY1305_TAG_BYTES
} from './chacha20poly1305'

export const SEAL_NONCE_BYTES = CHACHA20_NONCE_BYTES
export const SEAL_TAG_BYTES = POLY1305_TAG_BYTES
export const RELAY_KEY_BYTES = CHACHA20_KEY_BYTES

/** New base64 YIC_KEY (32 bytes). */
export function generateRelayKey(): string {
  return randomBytes(RELAY_KEY_BYTES).toString('base64')
}

function decodeKey(keyBase64: string): Buffer {
  if (typeof keyBase64 !== 'string' || keyBase64.length === 0) {
    throw new YichuanError('invalid_request', '加密密钥无效。', { detail: 'empty relay key' })
  }
  let key: Buffer
  try {
    key = Buffer.from(keyBase64, 'base64')
  } catch (err) {
    throw new YichuanError('invalid_request', '加密密钥格式不正确。', { detail: String(err) })
  }
  if (key.length !== RELAY_KEY_BYTES) {
    throw new YichuanError('invalid_request', '加密密钥长度不正确。', {
      detail: `expected ${RELAY_KEY_BYTES} bytes, got ${key.length}`
    })
  }
  return key
}

/** Seal a buffer. Returns raw `nonce || ciphertext || tag`. */
export function sealBuffer(keyBase64: string, plaintext: Buffer): Buffer {
  const key = decodeKey(keyBase64)
  const nonce = randomBytes(SEAL_NONCE_BYTES)
  try {
    return Buffer.concat([nonce, chacha20Poly1305Seal(key, nonce, plaintext)])
  } catch (err) {
    throw new YichuanError('internal', '加密失败。', {
      detail: err instanceof Error ? err.message : String(err),
      cause: err
    })
  }
}

/** Open `nonce || ciphertext || tag`; throws `package_corrupt` when tampered. */
export function openBuffer(keyBase64: string, sealed: Buffer): Buffer {
  const key = decodeKey(keyBase64)
  if (sealed.length < SEAL_NONCE_BYTES + SEAL_TAG_BYTES) {
    throw new YichuanError('package_corrupt', '密文长度不正确，无法解密。', {
      detail: `sealed length ${sealed.length}`
    })
  }
  const nonce = sealed.subarray(0, SEAL_NONCE_BYTES)
  const body = sealed.subarray(SEAL_NONCE_BYTES)
  try {
    return chacha20Poly1305Open(key, nonce, body)
  } catch (err) {
    throw new YichuanError('package_corrupt', '密文校验失败，数据可能已损坏。', {
      detail: err instanceof Error ? err.message : String(err),
      cause: err
    })
  }
}

/** Seal a UTF-8 string, returning base64 text. */
export function sealString(keyBase64: string, plaintext: string): string {
  return sealBuffer(keyBase64, Buffer.from(plaintext, 'utf8')).toString('base64')
}

/** Open base64 sealed text into a UTF-8 string. */
export function openString(keyBase64: string, sealed: string): string {
  let raw: Buffer
  try {
    raw = Buffer.from(sealed, 'base64')
  } catch (err) {
    throw new YichuanError('package_corrupt', '密文格式不正确。', { detail: String(err) })
  }
  return openBuffer(keyBase64, raw).toString('utf8')
}

/** Convenience aliases matching the wording in IMPLEMENTATION.md §5. */
export const seal = sealString
export const open = openString
