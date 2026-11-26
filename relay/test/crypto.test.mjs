/**
 * Envelope tests: base64(nonce12 || ciphertext || tag16), ChaCha20-Poly1305,
 * YIC_KEY 32 bytes (OPERATIONS.md §5 / protocol.ts).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

import {
  decodeKey,
  openSealed,
  openSealedJson,
  openSealedText,
  secretFromPlaintext,
  splitSealed,
  RELAY_KEY_BYTES,
  SEAL_ALGORITHM,
  SEAL_NONCE_BYTES,
  SEAL_TAG_BYTES
} from '../relay/crypto.mjs'
import { makeKey, seal } from './helpers.mjs'

test('seal envelope uses the agreed ChaCha20-Poly1305 layout', () => {
  const key = makeKey()
  const sealed = Buffer.from(seal(key, 'hello-nextcloud'), 'base64')
  const parts = splitSealed(sealed.toString('base64'))
  assert.equal(parts.nonce.length, SEAL_NONCE_BYTES)
  assert.equal(parts.tag.length, SEAL_TAG_BYTES)
  assert.equal(parts.ciphertext.length, Buffer.byteLength('hello-nextcloud'))
  assert.equal(SEAL_ALGORITHM, 'chacha20-poly1305')
  assert.equal(RELAY_KEY_BYTES, 32)
})

test('openSealed round-trips utf8 payloads', () => {
  const key = makeKey()
  const sealed = seal(key, 'github_pat_abc123')
  assert.equal(openSealedText(key, sealed), 'github_pat_abc123')
  assert.deepEqual(openSealed(key, sealed), Buffer.from('github_pat_abc123', 'utf8'))
})

test('openSealedJson parses JSON payloads', () => {
  const key = makeKey()
  const sealed = seal(key, JSON.stringify({ token: 'graph-token', expires: 123 }))
  assert.deepEqual(openSealedJson(key, sealed), { token: 'graph-token', expires: 123 })
})

test('tampered tag is rejected (authenticated encryption)', () => {
  const key = makeKey()
  const sealed = Buffer.from(seal(key, 'secret value'), 'base64')
  sealed[sealed.length - 1] ^= 0xff
  assert.throws(() => openSealed(key, sealed.toString('base64')), /could not be opened/)
})

test('tampered ciphertext is rejected', () => {
  const key = makeKey()
  const sealed = Buffer.from(seal(key, 'secret value'), 'base64')
  sealed[SEAL_NONCE_BYTES] ^= 0x01
  assert.throws(() => openSealed(key, sealed.toString('base64')), /could not be opened/)
})

test('a different YIC_KEY cannot open the envelope', () => {
  const sealed = seal(makeKey(), 'secret value')
  assert.throws(() => openSealed(makeKey(), sealed), /could not be opened/)
})

test('malformed key lengths and envelopes are rejected', () => {
  const key = makeKey()
  assert.throws(() => decodeKey(''), /missing/)
  assert.throws(() => decodeKey(Buffer.alloc(16).toString('base64')), /32 bytes/)
  assert.throws(() => openSealed(key, 'AAAA'), /too short/)
  assert.throws(() => openSealed(key, ''), /missing/)
})

test('interop: node:crypto ciphertext written by the APP decrypts here', () => {
  const key = randomBytes(32)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  const ciphertext = Buffer.concat([cipher.update(Buffer.from('interop', 'utf8')), cipher.final()])
  const envelope = Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64')
  assert.equal(openSealedText(key.toString('base64'), envelope), 'interop')
  // And the reverse direction, to pin the layout in both directions.
  const ours = Buffer.from(seal(key.toString('base64'), 'reverse'), 'base64')
  const decipher = createDecipheriv('chacha20-poly1305', key, ours.subarray(0, 12), { authTagLength: 16 })
  decipher.setAuthTag(ours.subarray(ours.length - 16))
  const plain = Buffer.concat([decipher.update(ours.subarray(12, ours.length - 16)), decipher.final()])
  assert.equal(plain.toString('utf8'), 'reverse')
})

test('secretFromPlaintext accepts raw secrets and JSON envelopes', () => {
  assert.equal(secretFromPlaintext('ghp_raw'), 'ghp_raw')
  assert.equal(secretFromPlaintext('{"token":"t1"}'), 't1')
  assert.equal(secretFromPlaintext('{"access_token":"t2"}'), 't2')
  assert.equal(secretFromPlaintext('  ghp_spaced \n'), 'ghp_spaced')
})
