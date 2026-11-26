/**
 * Pure-JS ChaCha20-Poly1305 AEAD (RFC 8439).
 *
 * Why this exists: Electron's Node build uses BoringSSL, whose `crypto` module
 * does **not** expose `chacha20-poly1305` (checked on Electron 45.4.1: the
 * cipher list is empty and `createCipheriv` throws `Unknown cipher`). System
 * Node/OpenSSL and the GitHub Actions runner do support it, and the relay's
 * `crypto.mjs` uses it. The wire format is fixed by OPERATIONS.md §5, so the APP must
 * implement the same AEAD itself instead of silently switching algorithms.
 *
 * Layout produced here: `ciphertext || tag[16]` (no nonce); `seal.ts` prepends
 * the 12-byte nonce and base64-encodes the result.
 *
 * Poly1305 is reused from the already-tested NaCl implementation
 * (`github/sodium.ts`); the ChaCha20 block function is small and lives here.
 */

import { timingSafeEqual } from 'node:crypto'
import { YichuanError } from '../errors'
import { poly1305 } from '../github/sodium'

export const CHACHA20_KEY_BYTES = 32
export const CHACHA20_NONCE_BYTES = 12
export const POLY1305_TAG_BYTES = 16

const EMPTY = Buffer.alloc(0)

function validate(key: Buffer, nonce: Buffer): void {
  if (key.length !== CHACHA20_KEY_BYTES) {
    throw new YichuanError('internal', 'ChaCha20 密钥长度不正确。', { detail: `got ${key.length}` })
  }
  if (nonce.length !== CHACHA20_NONCE_BYTES) {
    throw new YichuanError('internal', 'ChaCha20 nonce 长度不正确。', { detail: `got ${nonce.length}` })
  }
}

function rotateLeft(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0
}

function quarterRound(state: Uint32Array, a: number, b: number, c: number, d: number): void {
  state[a] = (state[a]! + state[b]!) >>> 0
  state[d] = rotateLeft(state[d]! ^ state[a]!, 16)
  state[c] = (state[c]! + state[d]!) >>> 0
  state[b] = rotateLeft(state[b]! ^ state[c]!, 12)
  state[a] = (state[a]! + state[b]!) >>> 0
  state[d] = rotateLeft(state[d]! ^ state[a]!, 8)
  state[c] = (state[c]! + state[d]!) >>> 0
  state[b] = rotateLeft(state[b]! ^ state[c]!, 7)
}

/** RFC 8439 §2.3 ChaCha20 block function (64 bytes). */
export function chacha20Block(key: Buffer, counter: number, nonce: Buffer): Buffer {
  validate(key, nonce)
  const state = new Uint32Array(16)
  state[0] = 0x61707865
  state[1] = 0x3320646e
  state[2] = 0x79622d32
  state[3] = 0x6b206574
  for (let index = 0; index < 8; index += 1) state[4 + index] = key.readUInt32LE(index * 4)
  state[12] = counter >>> 0
  for (let index = 0; index < 3; index += 1) state[13 + index] = nonce.readUInt32LE(index * 4)

  const working = new Uint32Array(state)
  for (let round = 0; round < 10; round += 1) {
    quarterRound(working, 0, 4, 8, 12)
    quarterRound(working, 1, 5, 9, 13)
    quarterRound(working, 2, 6, 10, 14)
    quarterRound(working, 3, 7, 11, 15)
    quarterRound(working, 0, 5, 10, 15)
    quarterRound(working, 1, 6, 11, 12)
    quarterRound(working, 2, 7, 8, 13)
    quarterRound(working, 3, 4, 9, 14)
  }

  const out = Buffer.alloc(64)
  for (let index = 0; index < 16; index += 1) {
    out.writeUInt32LE((state[index]! + working[index]!) >>> 0, index * 4)
  }
  return out
}

/** XOR `input` with the ChaCha20 keystream starting at `counter`. */
export function chacha20Xor(key: Buffer, nonce: Buffer, input: Buffer, counter = 1): Buffer {
  validate(key, nonce)
  const out = Buffer.alloc(input.length)
  let blockCounter = counter >>> 0
  for (let offset = 0; offset < input.length; offset += 64) {
    const block = chacha20Block(key, blockCounter, nonce)
    blockCounter = (blockCounter + 1) >>> 0
    const length = Math.min(64, input.length - offset)
    for (let index = 0; index < length; index += 1) {
      out[offset + index] = (input[offset + index] ?? 0) ^ (block[index] ?? 0)
    }
  }
  return out
}

function pad16(length: number): Buffer {
  const remainder = length % 16
  return remainder === 0 ? EMPTY : Buffer.alloc(16 - remainder)
}

function littleEndian64(value: number): Buffer {
  const buffer = Buffer.alloc(8)
  buffer.writeUInt32LE(value >>> 0, 0)
  buffer.writeUInt32LE(Math.floor(value / 0x100000000) >>> 0, 4)
  return buffer
}

/** RFC 8439 §2.8 MAC input: AAD | pad | ciphertext | pad | len(AAD) | len(CT). */
function macData(aad: Buffer, ciphertext: Buffer): Buffer {
  return Buffer.concat([
    aad,
    pad16(aad.length),
    ciphertext,
    pad16(ciphertext.length),
    littleEndian64(aad.length),
    littleEndian64(ciphertext.length)
  ])
}

function oneTimeKey(key: Buffer, nonce: Buffer): Buffer {
  return chacha20Block(key, 0, nonce).subarray(0, 32)
}

/** Encrypt: returns `ciphertext || tag[16]` (nonce not included). */
export function chacha20Poly1305Seal(
  key: Buffer,
  nonce: Buffer,
  plaintext: Buffer,
  aad: Buffer = EMPTY
): Buffer {
  validate(key, nonce)
  const ciphertext = chacha20Xor(key, nonce, plaintext)
  const tag = poly1305(macData(aad, ciphertext), oneTimeKey(key, nonce))
  return Buffer.concat([ciphertext, tag])
}

/** Decrypt `ciphertext || tag[16]`; throws `package_corrupt` on a bad tag. */
export function chacha20Poly1305Open(
  key: Buffer,
  nonce: Buffer,
  sealed: Buffer,
  aad: Buffer = EMPTY
): Buffer {
  validate(key, nonce)
  if (sealed.length < POLY1305_TAG_BYTES) {
    throw new YichuanError('package_corrupt', '密文长度不正确，无法解密。', {
      detail: `sealed length ${sealed.length}`
    })
  }
  const ciphertext = sealed.subarray(0, sealed.length - POLY1305_TAG_BYTES)
  const tag = sealed.subarray(sealed.length - POLY1305_TAG_BYTES)
  const expected = poly1305(macData(aad, ciphertext), oneTimeKey(key, nonce))
  if (!timingSafeEqual(tag, expected)) {
    throw new YichuanError('package_corrupt', '密文校验失败，数据可能已损坏。', {
      detail: 'chacha20-poly1305 tag mismatch'
    })
  }
  return chacha20Xor(key, nonce, ciphertext)
}
