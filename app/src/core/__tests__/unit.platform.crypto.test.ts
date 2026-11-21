/**
 * Platform unit tests: KG_KEY ChaCha20-Poly1305 envelope + libsodium-compatible
 * sealed box (IMPLEMENTATION.md P9).
 *
 * Vectors were generated with libsodium (PyNaCl 1.6.2, libsodium 1.0.20):
 *  - secretbox vector: XSalsa20-Poly1305 over a 64-byte message,
 *  - sealed box vector: crypto_box_seal to a fixed X25519 keypair,
 *  - BLAKE2b-24 digests.
 * `openBox(sk, sealed)` decrypting the libsodium output proves the whole stack
 * (X25519 + HSalsa20 + XSalsa20 + Poly1305 + BLAKE2b nonce) interoperates.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BighubError } from '../errors'
import {
  blake2b,
  openBox,
  poly1305,
  sealBox,
  secretboxOpen,
  secretboxSeal
} from '../github/sodium'
import { generateRelayKey, openBuffer, openString, sealBuffer, sealString } from '../crypto/seal'

const SECRETBOX_KEY = Buffer.from('GydVZHPphdRizVEZeppGx2AJVJ6sZHTyBsTuCET2g4k=', 'base64')
const SECRETBOX_NONCE = Buffer.from('69696ee955b62b73cd62bda875fc73d68219e0036b7a0b37', 'hex')
const SECRETBOX_MESSAGE = Buffer.from(
  'be075fc53c81f2d5cf141316ebeb0c7b5228c52a4c62cbd44b66849b64244ffce5ecbaaf33bd751a1ac728d45e6c61296cdc3c01233561f41db66cc0aec5e60b',
  'hex'
)
const SECRETBOX_EXPECTED =
  '9cdf137a142af9db073447d64d51cf1f8e993b9f48681273c29650ba32fc76ce48332ea7164d96a4476fb8c531a1186ac0dfc17c98dce87b4da7f011ec48c97271d2c20f9b928fe2270d6fb6fc5a2a02'

const SEALED_PK = 'j0DFrbaPJWJK5bIU6nZ6bslNgp09e14a0bpvPiE4KF8='
const SEALED_SK = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
const SEALED_MESSAGE = SECRETBOX_MESSAGE
const SEALED_VECTOR =
  '1ZSizNSwwPqNkc86dIBNmPdS8433y90kxySGw9kKPGz8vmtCFUdQ9pwJJwOrhcREYhFJYlLxEAu0WytFJgiaLoDQmDpPjvmASIeDMii1/bMJ7pr0N8+OF9XyWGtPHnpPNZuIy7p1x4tWqKTXgubUug=='

test('crypto: CSPRNG relay key is 32 bytes base64', () => {
  const key = generateRelayKey()
  assert.equal(Buffer.from(key, 'base64').length, 32)
  assert.notEqual(generateRelayKey(), generateRelayKey())
})

test('crypto: ChaCha20-Poly1305 seal/open round trip (string + buffer)', () => {
  const key = generateRelayKey()
  const sealed = sealString(key, 'hello 世界')
  assert.ok(!sealed.includes('hello'))
  assert.equal(openString(key, sealed), 'hello 世界')

  const raw = sealBuffer(key, Buffer.from('buffer payload'))
  assert.deepEqual(openBuffer(key, raw), Buffer.from('buffer payload'))
  // Format check: 12-byte nonce + ciphertext + 16-byte tag.
  assert.equal(raw.length, 12 + 'buffer payload'.length + 16)
  assert.equal(sealBuffer(key, Buffer.alloc(0)).length, 12 + 16)
  assert.equal(openString(key, sealString(key, '')), '')
})

test('crypto: tampering and wrong keys are package_corrupt', () => {
  const key = generateRelayKey()
  const sealed = sealBuffer(key, Buffer.from('tamper me'))
  const flipped = Buffer.from(sealed)
  flipped[12] = (flipped[12] ?? 0) ^ 0xff
  assert.throws(() => openBuffer(key, flipped), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.equal(err.errorClass, 'package_corrupt')
    return true
  })

  const otherKey = generateRelayKey()
  assert.throws(() => openBuffer(otherKey, sealed), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.equal(err.errorClass, 'package_corrupt')
    return true
  })

  assert.throws(() => openBuffer(key, Buffer.alloc(5)), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.equal(err.errorClass, 'package_corrupt')
    return true
  })
  assert.throws(() => sealString('not-a-32-byte-key', 'x'), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.equal(err.errorClass, 'invalid_request')
    return true
  })
})

test('crypto: BLAKE2b-24 known vectors', () => {
  assert.equal(blake2b(Buffer.from('abc'), 24).toString('hex'), '56a17e38cc371a46b12c32f18e0c61de2a84e9c2555b114e')
  assert.equal(
    blake2b(
      Buffer.concat([Buffer.from(SEALED_VECTOR, 'base64').subarray(0, 32), Buffer.from(SEALED_PK, 'base64')]),
      24
    ).toString('hex'),
    '578e46c5135f584c6327dd4a15f65010a5a8fd9958018334'
  )
})

test('crypto: Poly1305 RFC 7539 vector', () => {
  const key = Buffer.from('85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b', 'hex')
  const message = Buffer.from('Cryptographic Forum Research Group')
  assert.equal(poly1305(message, key).toString('hex'), 'a8061dc1305136c6c22b8baf0c0127a9')
})

test('sodium: XSalsa20-Poly1305 secretbox matches the libsodium vector', () => {
  const box = secretboxSeal(SECRETBOX_MESSAGE, SECRETBOX_NONCE, SECRETBOX_KEY)
  assert.equal(box.toString('hex'), SECRETBOX_EXPECTED)
  assert.deepEqual(secretboxOpen(box, SECRETBOX_NONCE, SECRETBOX_KEY), SECRETBOX_MESSAGE)

  const tampered = Buffer.from(box)
  tampered[20] = (tampered[20] ?? 0) ^ 0x01
  assert.throws(() => secretboxOpen(tampered, SECRETBOX_NONCE, SECRETBOX_KEY), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.equal(err.errorClass, 'package_corrupt')
    return true
  })
})

test('sodium: sealed box opens a libsodium-generated vector (interop)', () => {
  const opened = openBox(SEALED_SK, SEALED_VECTOR)
  assert.equal(opened.toString('hex'), SEALED_MESSAGE.toString('hex'))
})

test('sodium: sealBox → openBox round trip (arbitrary sizes)', () => {
  for (const text of ['', 'hello bighub', 'x'.repeat(1000), '中文内容一并验证']) {
    const sealed = sealBox(SEALED_PK, Buffer.from(text, 'utf8'))
    const opened = openBox(SEALED_SK, sealed)
    assert.equal(opened.toString('utf8'), text)
  }
  // Overhead is exactly ephemeral key + tag.
  assert.equal(Buffer.from(sealBox(SEALED_PK, Buffer.alloc(0)), 'base64').length, 32 + 16)
})

test('sodium: invalid public key and tampered sealed box fail with BighubError', () => {
  assert.throws(() => sealBox(Buffer.alloc(32).toString('base64'), 'x'), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.ok(err.errorClass === 'invalid_request')
    return true
  })
  assert.throws(() => sealBox('short-key', 'x'), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.equal(err.errorClass, 'invalid_request')
    return true
  })

  const sealed = Buffer.from(sealBox(SEALED_PK, 'tamper'), 'base64')
  sealed[40] = (sealed[40] ?? 0) ^ 0xff
  assert.throws(() => openBox(SEALED_SK, sealed.toString('base64')), (err: unknown) => {
    assert.ok(err instanceof BighubError)
    assert.equal(err.errorClass, 'package_corrupt')
    return true
  })
})
