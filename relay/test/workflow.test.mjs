/**
 * Template shape checks (OPERATIONS.md §1/§2, BUILD.md §2):
 * the workflow contract, version constants and the zero-dependency rule.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { RELAY_ROOT } from './helpers.mjs'
import { MANIFEST_SCHEMA, RELAY_VERSION } from '../relay/version.mjs'

const WORKFLOW = path.join(RELAY_ROOT, '.github', 'workflows', 'yic.yml')
const RUNTIME_DIR = path.join(RELAY_ROOT, 'relay')

test('version.mjs declares the protocol version/schema the APP mirrors', () => {
  assert.equal(RELAY_VERSION, 3)
  assert.equal(MANIFEST_SCHEMA, 1)
})

test('the template contains exactly the documented runtime modules', () => {
  const expected = [
    'main.mjs',
    'crypto.mjs',
    'od.mjs',
    'git.mjs',
    'archive.mjs',
    'log.mjs',
    'version.mjs',
    'kinds/push.mjs',
    'kinds/fetch.mjs',
    'kinds/snapshot.mjs',
    'kinds/export.mjs',
    'kinds/doctor.mjs'
  ]
  for (const rel of expected) {
    assert.ok(fs.existsSync(path.join(RUNTIME_DIR, rel)), `missing relay module: ${rel}`)
  }
})

test('the workflow matches OPERATIONS.md §2: txn + task inputs, checkout, node entry', () => {
  const text = fs.readFileSync(WORKFLOW, 'utf8')
  assert.match(text, /^name: yic$/m)
  assert.match(text, /^run-name: yic \$\{\{ inputs\.txn \}\}$/m)
  assert.match(text, /^on:\n {2}workflow_dispatch:/m)
  assert.match(text, /^ {4}inputs:\n(?: {6}[A-Za-z0-9_-]+:\n(?: {8}.*\n)*)+/m)

  // Two workflow_dispatch inputs: `txn` (correlation only) and `task`.
  const inputKeys = [...text.matchAll(/^ {6}([A-Za-z0-9_-]+):$/gm)].map((match) => match[1])
  assert.deepEqual(inputKeys, ['txn', 'task'])
  assert.match(text, /^ {6}txn:\n(?: {8}.*\n)*? {8}type: string$/m)
  assert.match(text, /^ {6}task:\n(?: {8}.*\n)*? {8}type: string$/m)

  assert.match(text, /^permissions:\n {2}contents: read$/m)
  assert.match(text, /^ {4}timeout-minutes: 350$/m)
  assert.match(text, /uses: actions\/checkout@v5/)
  assert.match(text, /run: node relay\/main\.mjs/)
  assert.match(text, /YIC_TASK: \$\{\{ inputs\.task \}\}/)
  assert.match(text, /YIC_KEY: \$\{\{ secrets\.YIC_KEY \}\}/)
  // The manifest must never be echoed back into the log.
  assert.equal(/echo .*YIC_TASK/.test(text), false)
  assert.equal(/echo .*YIC_KEY/.test(text), false)
})

test('runtime modules never import the Electron app or npm packages', () => {
  const files = []
  function collect(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) collect(full)
      else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(full)
    }
  }
  collect(RUNTIME_DIR)
  assert.ok(files.length >= 12)
  const importRe = /from\s+['"]([^'"]+)['"]/g
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    for (const match of source.matchAll(importRe)) {
      const specifier = match[1]
      assert.ok(
        specifier.startsWith('node:') || specifier.startsWith('.'),
        `${path.relative(RUNTIME_DIR, file)} imports a non-builtin/external module: ${specifier}`
      )
      assert.equal(specifier.includes('app/'), false)
    }
  }
})

test('the zero-dependency package files do not exist (no npm tree in the relay)', () => {
  for (const forbidden of ['package.json', 'package-lock.json', 'node_modules']) {
    assert.equal(fs.existsSync(path.join(RELAY_ROOT, forbidden)), false, `relay must not ship ${forbidden}`)
    assert.equal(fs.existsSync(path.join(RUNTIME_DIR, forbidden)), false, `relay/relay must not ship ${forbidden}`)
  }
})

test('workflow run-name carries only the txn, never the manifest', () => {
  const workflow = fs.readFileSync(WORKFLOW, 'utf8')
  assert.match(workflow, /run-name:\s*yic \$\{\{\s*inputs\.txn\s*\}\}/u)
  assert.equal(/run-name:[^\n]*inputs\.task/u.test(workflow), false)
  assert.match(workflow, /txn:\s*\n\s*description:/u)
})
