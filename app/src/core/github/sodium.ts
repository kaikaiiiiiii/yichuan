/**
 * Minimal libsodium-compatible **sealed box** for GitHub repository secrets
 * (IMPLEMENTATION.md P9).
 *
 * GitHub's `PUT /repos/:o/:r/actions/secrets/:name` requires the value to be
 * encrypted with `crypto_box_seal` against the repository public key. BUILD §1
 * forbids npm runtime dependencies, so this file vendors the required NaCl
 * primitives, kept in the public domain:
 *
 *  - BLAKE2b (only used with a 24-byte digest), implemented from RFC 7693,
 *  - Salsa20 / HSalsa20 and Poly1305 (NaCl reference construction),
 *  - XSalsa20-Poly1305 `secretbox`,
 *  - X25519 through `node:crypto` (`crypto.diffieHellman`),
 *
 * which together implement libsodium's `crypto_box_seal`:
 *
 *     epk, esk = X25519 keypair
 *     nonce    = BLAKE2b-24(epk || recipient_pk)
 *     sealed   = epk || secretbox(message, nonce, HSalsa20(X25519(esk, pk)))
 *
 * The implementation is verified against libsodium-generated vectors in
 * `__tests__/unit.platform.crypto.test.ts`. All cryptographic code here is
 * derived from the public-domain TweetNaCl/NaCl reference implementations.
 */

import {
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  timingSafeEqual
} from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { YichuanError } from '../errors'

// ---------------------------------------------------------------------------
// BLAKE2b (RFC 7693), unkeyed, configurable digest size
// ---------------------------------------------------------------------------

const BLAKE2B_IV = [
  0x6a09e667f3bcc908n,
  0xbb67ae8584caa73bn,
  0x3c6ef372fe94f82bn,
  0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n,
  0x9b05688c2b3e6c1fn,
  0x1f83d9abfb41bd6bn,
  0x5be0cd19137e2179n
]

const BLAKE2B_SIGMA: readonly number[][] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0]
]

const MASK64 = 0xffffffffffffffffn

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & MASK64
}

function readU64LE(buf: Buffer, offset: number): bigint {
  let value = 0n
  for (let index = 7; index >= 0; index -= 1) {
    const byte = buf[offset + index]
    if (byte === undefined) return 0n
    value = (value << 8n) | BigInt(byte)
  }
  return value
}

function writeU64LE(value: bigint, out: Buffer, offset: number): void {
  let word = value & MASK64
  for (let index = 0; index < 8; index += 1) {
    out[offset + index] = Number(word & 0xffn)
    word >>= 8n
  }
}

function blake2bCompress(h: bigint[], block: Buffer, byteCount: bigint, last: boolean): void {
  const m: bigint[] = []
  for (let index = 0; index < 16; index += 1) m.push(readU64LE(block, index * 8))
  const v: bigint[] = [...h, ...BLAKE2B_IV]
  v[12] = (v[12] ?? 0n) ^ (byteCount & MASK64)
  v[13] = (v[13] ?? 0n) ^ ((byteCount >> 64n) & MASK64)
  if (last) v[14] = (v[14] ?? 0n) ^ MASK64
  const g = (a: number, b: number, c: number, d: number, x: bigint, y: bigint): void => {
    const va = v[a] ?? 0n
    const vb = v[b] ?? 0n
    const vc = v[c] ?? 0n
    const vd = v[d] ?? 0n
    const w1 = (va + vb + x) & MASK64
    const w2 = rotr64(vd ^ w1, 32n)
    const w3 = (vc + w2) & MASK64
    const w4 = rotr64(vb ^ w3, 24n)
    const w5 = (w1 + w4 + y) & MASK64
    const w6 = rotr64(w2 ^ w5, 16n)
    const w7 = (w3 + w6) & MASK64
    const w8 = rotr64(w4 ^ w7, 63n)
    v[a] = w5
    v[b] = w8
    v[c] = w7
    v[d] = w6
  }
  for (let round = 0; round < 12; round += 1) {
    const sigma = BLAKE2B_SIGMA[round % 10]
    if (!sigma) continue
    g(0, 4, 8, 12, m[sigma[0] ?? 0] ?? 0n, m[sigma[1] ?? 0] ?? 0n)
    g(1, 5, 9, 13, m[sigma[2] ?? 0] ?? 0n, m[sigma[3] ?? 0] ?? 0n)
    g(2, 6, 10, 14, m[sigma[4] ?? 0] ?? 0n, m[sigma[5] ?? 0] ?? 0n)
    g(3, 7, 11, 15, m[sigma[6] ?? 0] ?? 0n, m[sigma[7] ?? 0] ?? 0n)
    g(0, 5, 10, 15, m[sigma[8] ?? 0] ?? 0n, m[sigma[9] ?? 0] ?? 0n)
    g(1, 6, 11, 12, m[sigma[10] ?? 0] ?? 0n, m[sigma[11] ?? 0] ?? 0n)
    g(2, 7, 8, 13, m[sigma[12] ?? 0] ?? 0n, m[sigma[13] ?? 0] ?? 0n)
    g(3, 4, 9, 14, m[sigma[14] ?? 0] ?? 0n, m[sigma[15] ?? 0] ?? 0n)
  }
  for (let index = 0; index < 8; index += 1) {
    h[index] = (h[index] ?? 0n) ^ (v[index] ?? 0n) ^ (v[index + 8] ?? 0n)
  }
}

/** Unkeyed BLAKE2b with an arbitrary digest size (1..64 bytes). */
export function blake2b(input: Buffer, digestSize: number = 64): Buffer {
  const outLen = digestSize
  if (!Number.isInteger(outLen) || outLen < 1 || outLen > 64) {
    throw new YichuanError('internal', 'BLAKE2b 摘要长度不合法。', { detail: `digestSize: ${String(outLen)}` })
  }
  const h: bigint[] = BLAKE2B_IV.slice()
  h[0] = (h[0] ?? 0n) ^ (0x01010000n ^ BigInt(outLen))
  const blockSize = 128
  let offset = 0
  // All blocks except the final one are compressed with the input length so far.
  while (input.length - offset > blockSize) {
    blake2bCompress(h, input.subarray(offset, offset + blockSize), BigInt(offset + blockSize), false)
    offset += blockSize
  }
  const remaining = input.subarray(offset)
  const padded = Buffer.alloc(blockSize)
  remaining.copy(padded, 0)
  blake2bCompress(h, padded, BigInt(input.length), true)
  const full = Buffer.alloc(64)
  for (let index = 0; index < 8; index += 1) writeU64LE(h[index] ?? 0n, full, index * 8)
  return full.subarray(0, outLen)
}

// ---------------------------------------------------------------------------
// Salsa20 / HSalsa20
// ---------------------------------------------------------------------------

const SIGMA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]

function rotl32(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0
}

function readU32LE(buf: Buffer, offset: number): number {
  const b0 = buf[offset] ?? 0
  const b1 = buf[offset + 1] ?? 0
  const b2 = buf[offset + 2] ?? 0
  const b3 = buf[offset + 3] ?? 0
  return ((b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0) >>> 0
}

function writeU32LE(value: number, out: Buffer, offset: number): void {
  out[offset] = value & 0xff
  out[offset + 1] = (value >>> 8) & 0xff
  out[offset + 2] = (value >>> 16) & 0xff
  out[offset + 3] = (value >>> 24) & 0xff
}

function quarterRound(x: Uint32Array, a: number, b: number, c: number, d: number): void {
  const xa = x[a] ?? 0
  const xb = x[b] ?? 0
  const xc = x[c] ?? 0
  const xd = x[d] ?? 0
  const b1 = (xb ^ rotl32((xa + xd) >>> 0, 7)) >>> 0
  const c1 = (xc ^ rotl32((b1 + xa) >>> 0, 9)) >>> 0
  const d1 = (xd ^ rotl32((c1 + b1) >>> 0, 13)) >>> 0
  const a1 = (xa ^ rotl32((d1 + c1) >>> 0, 18)) >>> 0
  x[a] = a1
  x[b] = b1
  x[c] = c1
  x[d] = d1
}

/** 20 Salsa20 rounds over a 16-word state (no feed-forward). */
function salsa20Rounds(x: Uint32Array): void {
  for (let round = 0; round < 10; round += 1) {
    // Column round.
    quarterRound(x, 0, 4, 8, 12)
    quarterRound(x, 5, 9, 13, 1)
    quarterRound(x, 10, 14, 2, 6)
    quarterRound(x, 15, 3, 7, 11)
    // Row round.
    quarterRound(x, 0, 1, 2, 3)
    quarterRound(x, 5, 6, 7, 4)
    quarterRound(x, 10, 11, 8, 9)
    quarterRound(x, 15, 12, 13, 14)
  }
}

function salsa20State(key: Buffer, nonce8: Buffer, counterLo: number, counterHi: number): Uint32Array {
  const x = new Uint32Array(16)
  // Salsa20 lays the 16 words out as a 4x4 matrix: constants on the diagonal,
  // the 256-bit key in the two key bands, nonce at 6/7 and counter at 8/9.
  x[0] = SIGMA[0] ?? 0
  x[5] = SIGMA[1] ?? 0
  x[10] = SIGMA[2] ?? 0
  x[15] = SIGMA[3] ?? 0
  for (let index = 0; index < 4; index += 1) x[1 + index] = readU32LE(key, index * 4)
  for (let index = 0; index < 4; index += 1) x[11 + index] = readU32LE(key, 16 + index * 4)
  x[6] = readU32LE(nonce8, 0)
  x[7] = readU32LE(nonce8, 4)
  x[8] = counterLo >>> 0
  x[9] = counterHi >>> 0
  return x
}

/** HSalsa20: derive a 32-byte subkey from a 32-byte key and a 16-byte input. */
export function hsalsa20(key: Buffer, input16: Buffer): Buffer {
  const x = new Uint32Array(16)
  x[0] = SIGMA[0] ?? 0
  x[5] = SIGMA[1] ?? 0
  x[10] = SIGMA[2] ?? 0
  x[15] = SIGMA[3] ?? 0
  for (let index = 0; index < 4; index += 1) x[1 + index] = readU32LE(key, index * 4)
  for (let index = 0; index < 4; index += 1) x[11 + index] = readU32LE(key, 16 + index * 4)
  for (let index = 0; index < 4; index += 1) x[6 + index] = readU32LE(input16, index * 4)
  salsa20Rounds(x)
  const out = Buffer.alloc(32)
  const words = [x[0] ?? 0, x[5] ?? 0, x[10] ?? 0, x[15] ?? 0, x[6] ?? 0, x[7] ?? 0, x[8] ?? 0, x[9] ?? 0]
  for (let index = 0; index < 8; index += 1) writeU32LE(words[index] ?? 0, out, index * 4)
  return out
}

/** Salsa20 keystream (XOR with zeros == keystream). */
function salsa20Keystream(key: Buffer, nonce8: Buffer, length: number): Buffer {
  const out = Buffer.alloc(length)
  for (let blockIndex = 0, offset = 0; offset < length; blockIndex += 1, offset += 64) {
    const state = salsa20State(key, nonce8, blockIndex, 0)
    const working = new Uint32Array(state)
    salsa20Rounds(working)
    const block = Buffer.alloc(64)
    for (let word = 0; word < 16; word += 1) {
      writeU32LE(((working[word] ?? 0) + (state[word] ?? 0)) >>> 0, block, word * 4)
    }
    const take = Math.min(64, length - offset)
    block.copy(out, offset, 0, take)
  }
  return out
}

// ---------------------------------------------------------------------------
// Poly1305
// ---------------------------------------------------------------------------

const POLY_P = (1n << 130n) - 5n
const POLY_MASK = (1n << 128n) - 1n
const CLAMP_MASK = 0x0ffffffc0ffffffc0ffffffc0fffffffn

function leBytesToBigInt(bytes: Buffer): bigint {
  let value = 0n
  for (let index = bytes.length - 1; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[index] ?? 0)
  }
  return value
}

function bigIntToLeBytes(value: bigint, length: number): Buffer {
  const out = Buffer.alloc(length)
  let word = value
  for (let index = 0; index < length; index += 1) {
    out[index] = Number(word & 0xffn)
    word >>= 8n
  }
  return out
}

/** Poly1305 one-time authenticator. */
export function poly1305(message: Buffer, key: Buffer): Buffer {
  if (key.length !== 32) {
    throw new YichuanError('internal', 'Poly1305 密钥长度不正确。', { detail: `got ${key.length}` })
  }
  const r = leBytesToBigInt(key.subarray(0, 16)) & CLAMP_MASK
  const s = leBytesToBigInt(key.subarray(16, 32))
  let accumulator = 0n
  for (let offset = 0; offset < message.length; offset += 16) {
    const block = message.subarray(offset, Math.min(offset + 16, message.length))
    const number = leBytesToBigInt(block) + (1n << BigInt(block.length * 8))
    accumulator = ((accumulator + number) * r) % POLY_P
  }
  return bigIntToLeBytes((accumulator + s) & POLY_MASK, 16)
}

// ---------------------------------------------------------------------------
// XSalsa20-Poly1305 secretbox
// ---------------------------------------------------------------------------

export const SECRETBOX_NONCE_BYTES = 24
export const SECRETBOX_TAG_BYTES = 16
export const SECRETBOX_KEY_BYTES = 32

/** XSalsa20-Poly1305 secretbox: returns `tag[16] || ciphertext`. */
export function secretboxSeal(message: Buffer, nonce: Buffer, key: Buffer): Buffer {
  if (nonce.length !== SECRETBOX_NONCE_BYTES) {
    throw new YichuanError('internal', 'secretbox nonce 长度不正确。', { detail: `got ${nonce.length}` })
  }
  if (key.length !== SECRETBOX_KEY_BYTES) {
    throw new YichuanError('internal', 'secretbox 密钥长度不正确。', { detail: `got ${key.length}` })
  }
  const subkey = hsalsa20(key, nonce.subarray(0, 16))
  const stream = salsa20Keystream(subkey, nonce.subarray(16, 24), 32 + message.length)
  const polyKey = stream.subarray(0, 32)
  const ciphertext = Buffer.alloc(message.length)
  for (let index = 0; index < message.length; index += 1) {
    ciphertext[index] = (message[index] ?? 0) ^ (stream[32 + index] ?? 0)
  }
  const tag = poly1305(ciphertext, polyKey)
  return Buffer.concat([tag, ciphertext])
}

/** Open `tag || ciphertext`; throws `package_corrupt` when the tag mismatches. */
export function secretboxOpen(box: Buffer, nonce: Buffer, key: Buffer): Buffer {
  if (box.length < SECRETBOX_TAG_BYTES) {
    throw new YichuanError('package_corrupt', '密文长度不正确。', { detail: `secretbox length ${box.length}` })
  }
  const tag = box.subarray(0, SECRETBOX_TAG_BYTES)
  const ciphertext = box.subarray(SECRETBOX_TAG_BYTES)
  const subkey = hsalsa20(key, nonce.subarray(0, 16))
  const stream = salsa20Keystream(subkey, nonce.subarray(16, 24), 32 + ciphertext.length)
  const polyKey = stream.subarray(0, 32)
  const expected = poly1305(ciphertext, polyKey)
  if (tag.length !== expected.length || !timingSafeEqual(tag, expected)) {
    throw new YichuanError('package_corrupt', '密文校验失败，数据可能已损坏。', {
      detail: 'poly1305 tag mismatch'
    })
  }
  const message = Buffer.alloc(ciphertext.length)
  for (let index = 0; index < ciphertext.length; index += 1) {
    message[index] = (ciphertext[index] ?? 0) ^ (stream[32 + index] ?? 0)
  }
  return message
}

// ---------------------------------------------------------------------------
// X25519 (node:crypto)
// ---------------------------------------------------------------------------

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

function privateKeyFromRaw(raw: Buffer) {
  if (raw.length !== 32) {
    throw new YichuanError('invalid_request', '公钥/私钥长度不正确。', { detail: `x25519 key length ${raw.length}` })
  }
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' })
}

function publicKeyFromRaw(raw: Buffer) {
  if (raw.length !== 32) {
    throw new YichuanError('invalid_request', '公钥长度不正确。', { detail: `x25519 public key length ${raw.length}` })
  }
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

function rawPublicKey(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' }) as { x?: string }
  if (typeof jwk.x !== 'string') {
    throw new YichuanError('internal', '无法导出 X25519 公钥。', { detail: 'JWK export missing x' })
  }
  return Buffer.from(jwk.x, 'base64url')
}

function decodeBase64Key(value: string, what: string): Buffer {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new YichuanError('invalid_request', `${what}为空。`, { detail: 'empty key' })
  }
  const raw = Buffer.from(value, 'base64')
  if (raw.length !== 32) {
    throw new YichuanError('invalid_request', `${what}不正确。`, { detail: `expected 32 bytes, got ${raw.length}` })
  }
  return raw
}

export const SEALEDBOX_OVERHEAD = 32 + SECRETBOX_TAG_BYTES

/**
 * libsodium `crypto_box_seal`: encrypt `message` to a base64 X25519 public key.
 * Output is base64 of `ephemeral_pk[32] || secretbox[...]`.
 */
export function sealBox(publicKeyBase64: string, message: Buffer | string): string {
  const recipientRaw = decodeBase64Key(publicKeyBase64, '公钥')
  let recipient: ReturnType<typeof createPublicKey>
  try {
    recipient = publicKeyFromRaw(recipientRaw)
  } catch (err) {
    throw new YichuanError('invalid_request', '公钥格式不正确。', {
      detail: err instanceof Error ? err.message : String(err),
      cause: err
    })
  }
  const payload = typeof message === 'string' ? Buffer.from(message, 'utf8') : message
  const { publicKey: ephemeralPublic, privateKey: ephemeralPrivate } = generateKeyPairSync('x25519')
  const ephemeralRaw = rawPublicKey(ephemeralPublic)
  let sharedSecret: Buffer
  try {
    sharedSecret = diffieHellman({ privateKey: ephemeralPrivate, publicKey: recipient })
  } catch (err) {
    throw new YichuanError('invalid_request', '公钥无法用于加密。', {
      detail: err instanceof Error ? err.message : String(err),
      cause: err
    })
  }
  const precomputed = hsalsa20(sharedSecret, Buffer.alloc(16))
  const nonce = blake2b(Buffer.concat([ephemeralRaw, recipientRaw]), 24)
  const box = secretboxSeal(payload, nonce, precomputed)
  return Buffer.concat([ephemeralRaw, box]).toString('base64')
}

/**
 * libsodium `crypto_box_seal_open`: decrypt with a base64 X25519 secret key.
 * Exported for tests and diagnostics; the app itself only needs `sealBox`.
 */
export function openBox(secretKeyBase64: string, sealedBase64: string): Buffer {
  const secretRaw = decodeBase64Key(secretKeyBase64, '私钥')
  const sealed = Buffer.from(sealedBase64, 'base64')
  if (sealed.length < SEALEDBOX_OVERHEAD) {
    throw new YichuanError('package_corrupt', '密文长度不正确。', { detail: `sealed length ${sealed.length}` })
  }
  const ephemeralRaw = sealed.subarray(0, 32)
  const box = sealed.subarray(32)
  const secretKey = privateKeyFromRaw(secretRaw)
  const ownRaw = rawPublicKey(createPublicKey(secretKey))
  let sharedSecret: Buffer
  try {
    sharedSecret = diffieHellman({ privateKey: secretKey, publicKey: publicKeyFromRaw(ephemeralRaw) })
  } catch (err) {
    throw new YichuanError('package_corrupt', '密文中的公钥无效。', {
      detail: err instanceof Error ? err.message : String(err),
      cause: err
    })
  }
  const precomputed = hsalsa20(sharedSecret, Buffer.alloc(16))
  const nonce = blake2b(Buffer.concat([ephemeralRaw, ownRaw]), 24)
  return secretboxOpen(box, nonce, precomputed)
}
