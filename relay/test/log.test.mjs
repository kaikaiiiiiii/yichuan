/**
 * Log discipline (OPERATIONS.md §8) and error classification (OPERATIONS.md §7).
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  RELAY_ERROR_CLASSES,
  RelayError,
  classifyError,
  createLogger,
  redact
} from '../relay/log.mjs'
import { runRelay } from './helpers.mjs'

function captureStdout(fn) {
  const chunks = []
  const original = process.stdout.write
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk))
    return true
  }
  try {
    const value = fn()
    return { value, stdout: chunks.join('') }
  } finally {
    process.stdout.write = original
  }
}

test('the nine relay error classes match types.ts', () => {
  assert.deepEqual(RELAY_ERROR_CLASSES, [
    'auth',
    'target_not_found',
    'non_fast_forward',
    'package_corrupt',
    'od_error',
    'unsupported_schema',
    'unsupported_kind',
    'timeout',
    'internal'
  ])
})

test('redact removes secrets, URL userinfo and Authorization values', () => {
  const secret = 'ghp_supersecrettoken'
  const text = [
    `token=${secret}`,
    'fatal: Authentication failed for \'https://x-access-token:abc123@github.com/o/r.git/\'',
    'Authorization: Basic eC1hY2Nlc3MtdG9rZW46c2VjcmV0'
  ].join('\n')
  const cleaned = redact(text, [secret])
  assert.equal(cleaned.includes(secret), false)
  assert.equal(cleaned.includes('abc123'), false)
  assert.equal(cleaned.includes('eC1hY2Nlc3MtdG9rZW46c2VjcmV0'), false)
  assert.match(cleaned, /\[redacted\]/)
  assert.match(cleaned, /https:\/\/\[redacted\]@github\.com/)
})

test('a logger only emits the permitted fields on stdout', () => {
  const log = createLogger({ txn: '20261120T080000-abcdef', kind: 'fetch', secrets: ['graph-token'] })
  const { stdout } = captureStdout(() => {
    log.event('start')
    log.event('done', { bytes: 1234, ms: 56 })
    log.event('fail', { error_class: 'auth', ms: 7 })
    log.event('made_up_event_name')
    log.detail('path /tmp/secret/file and token graph-token')
  })
  const lines = stdout.trim().split('\n')
  assert.equal(lines.length, 4)
  assert.equal(lines[0], 'yic txn=20261120T080000-abcdef kind=fetch event=start')
  assert.equal(lines[1], 'yic txn=20261120T080000-abcdef kind=fetch event=done bytes=1234 ms=56')
  assert.equal(lines[2], 'yic txn=20261120T080000-abcdef kind=fetch event=fail ms=7 error_class=auth')
  assert.equal(lines[3], 'yic txn=20261120T080000-abcdef kind=fetch event=event')
  assert.equal(stdout.includes('graph-token'), false)
  assert.equal(stdout.includes('/tmp/secret'), false)

  const detail = log.text()
  assert.match(detail, /token \[redacted\]/)
  assert.match(detail, /path \/tmp\/secret\/file/)
})

test('logger sanitises hostile txn/kind values instead of printing them', () => {
  const log = createLogger({ txn: 'diag: /home/user/leak', kind: 'push https://x' })
  const { stdout } = captureStdout(() => log.event('start'))
  assert.equal(stdout.trim(), 'yic txn=unknown kind=unknown event=start')
})

test('classifyError maps git/Graph failures onto relay classes', () => {
  const cases = [
    [Object.assign(new Error('push failed'), { stderr: '! [rejected] main -> main (stale info)' }), 'non_fast_forward'],
    [Object.assign(new Error('push failed'), { stderr: '! [rejected] main -> main (fetch first)' }), 'non_fast_forward'],
    [Object.assign(new Error('push failed'), { stderr: 'fatal: Authentication failed for https://github.com/o/r' }), 'auth'],
    [Object.assign(new Error('fetch failed'), { stderr: "fatal: could not read Username for 'https://github.com'" }), 'auth'],
    [Object.assign(new Error('fetch failed'), { stderr: 'remote: Repository not found.' }), 'target_not_found'],
    [Object.assign(new Error('fetch failed'), { stderr: "fatal: couldn't find remote ref refs/heads/nope" }), 'target_not_found'],
    [Object.assign(new Error('timed out'), { stderr: 'fatal: unable to access: Operation timed out' }), 'timeout'],
    [Object.assign(new Error('bad'), { stderr: 'error: pack corrupt: sha256 mismatch' }), 'package_corrupt'],
    [new RelayError('unsupported_schema', 'nope'), 'unsupported_schema'],
    [new Error('boom'), 'internal']
  ]
  for (const [error, expected] of cases) {
    assert.equal(classifyError(error), expected)
  }
  assert.equal(classifyError(null), 'internal')
})

test('main exits non-zero with a clear message when YIC_TASK is missing', async () => {
  const result = await runRelay({ omitTask: true, key: undefined, graphBase: undefined })
  assert.notEqual(result.code, 0)
  assert.equal(result.code, 2)
  assert.match(result.stderr, /YIC_TASK is required/)
})

test('main exits non-zero on invalid YIC_TASK JSON without echoing it', async () => {
  const result = await runRelay({ task: '{"schema":1,"txn":"x"', key: 'not-a-key' })
  assert.equal(result.code, 2)
  assert.match(result.stderr, /not valid JSON/)
  assert.equal(result.stderr.includes('{"schema"'), false)
})
