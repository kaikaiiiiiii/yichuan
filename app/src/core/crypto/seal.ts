/**
 * KG_KEY envelope: ChaCha20-Poly1305 (RELAY.md §5, IMPLEMENTATION.md §7).
 *
 * Wire format (shared with the relay's `crypto.mjs`):
 *
 *     base64( nonce[12] || ciphertext[..] || tag[16] )
 *
 * Node's `node:crypto` implements the AEAD directly, so no dependency is
 * needed. The key itself is 32 random bytes from `crypto.randomBytes(32)`,
 * base64 encoded; it is generated once, stored in the OS key chain and written
 * as the relay repo's single `KG_KEY` secret (D14).
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { BighubError } from '../errors'

export const SEAL_NONCE_BYTES = 12
export const SEAL_TAG_BYTES = 16
export const RELAY_KEY_BYTES = 32
const ALGORITHM = 'chacha20-poly1305'

/** New base64 KG_KEY (32 bytes). */
export function generateRelayKey(): string {
  return randomBytes(RELAY_KEY_BYTES).toString('base64')
}

function decodeKey(keyBase64: string): Buffer {
  if (typeof keyBase64 !== 'string' || keyBase64.length === 0) {
    throw new BighubError('invalid_request', '加密密钥无效。', { detail: 'empty relay key' })
  }
  let key: Buffer
  try {
    key = Buffer.from(keyBase64, 'base64')
  } catch (err) {
    throw new BighubError('invalid_request', '加密密钥格式不正确。', { detail: String(err) })
  }
  if (key.length !== RELAY_KEY_BYTES) {
    throw new BighubError('invalid_request', '加密密钥长度不正确。', {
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
    const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: SEAL_TAG_BYTES })
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([nonce, ciphertext, tag])
  } catch (err) {
    throw new BighubError('internal', '加密失败。', {
      detail: err instanceof Error ? err.message : String(err),
      cause: err
    })
  }
}

/** Open `nonce || ciphertext || tag`; throws `package_corrupt` when tampered. */
export function openBuffer(keyBase64: string, sealed: Buffer): Buffer {
  const key = decodeKey(keyBase64)
  if (sealed.length < SEAL_NONCE_BYTES + SEAL_TAG_BYTES) {
    throw new BighubError('package_corrupt', '密文长度不正确，无法解密。', {
      detail: `sealed length ${sealed.length}`
    })
  }
  const nonce = sealed.subarray(0, SEAL_NONCE_BYTES)
  const tag = sealed.subarray(sealed.length - SEAL_TAG_BYTES)
  const ciphertext = sealed.subarray(SEAL_NONCE_BYTES, sealed.length - SEAL_TAG_BYTES)
  try {
    const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: SEAL_TAG_BYTES })
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch (err) {
    throw new BighubError('package_corrupt', '密文校验失败，数据可能已损坏。', {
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
    throw new BighubError('package_corrupt', '密文格式不正确。', { detail: String(err) })
  }
  return openBuffer(keyBase64, raw).toString('utf8')
}

/** Convenience aliases matching the wording in IMPLEMENTATION.md §5. */
export const seal = sealString
export const open = openString
