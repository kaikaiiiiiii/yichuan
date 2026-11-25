/**
 * Tar round-trip tests (IMPLEMENTATION.md P1: system tar, `tar -cf ... -C dir .`).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { createTar, extractTar, listTar, tarVersion } from '../relay/archive.mjs'
import { packTar, rm, sha256, tempDir, unpackTar } from './helpers.mjs'

function walk(root) {
  const out = new Map()
  function visit(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full, rel)
      else if (entry.isFile()) out.set(rel, fs.readFileSync(full))
    }
  }
  visit(root, '')
  return out
}

test('system tar is available', async () => {
  const version = await tarVersion()
  assert.match(version, /tar/i)
})

test('createTar then extractTar preserves the tree byte for byte', async () => {
  const root = tempDir('yic-archive-')
  try {
    const source = path.join(root, 'source')
    fs.mkdirSync(path.join(source, 'nested', 'deeper'), { recursive: true })
    fs.mkdirSync(path.join(source, 'payload'), { recursive: true })
    fs.writeFileSync(path.join(source, 'status.json'), '{"ok":true}\n')
    fs.writeFileSync(path.join(source, 'payload', 'bundle.bundle'), Buffer.from([0, 1, 2, 255, 0]))
    fs.writeFileSync(path.join(source, 'nested', 'deeper', 'text.txt'), 'hello tar')
    fs.writeFileSync(path.join(source, 'nested', 'unicode-文件.txt'), 'unicode payload')

    const archivePath = path.join(root, 'package.tar')
    await createTar(archivePath, source, ['.'])
    assert.ok(fs.statSync(archivePath).size > 0)

    const dest = path.join(root, 'dest')
    await extractTar(archivePath, dest)

    const before = walk(source)
    const after = walk(dest)
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort())
    for (const [rel, content] of before) {
      assert.deepEqual(after.get(rel), content, `content mismatch for ${rel}`)
      assert.equal(sha256(after.get(rel)), sha256(content))
    }
  } finally {
    rm(root)
  }
})

test('listTar shows the package member layout', async () => {
  const root = tempDir('yic-archive-')
  try {
    const source = path.join(root, 'pkg')
    fs.mkdirSync(path.join(source, 'payload'), { recursive: true })
    fs.writeFileSync(path.join(source, 'status.json'), '{}')
    fs.writeFileSync(path.join(source, 'log.txt'), 'line\n')
    fs.writeFileSync(path.join(source, 'payload', 'files.tar'), 'tar')
    const archivePath = path.join(root, 'result.tar')
    await createTar(archivePath, source, ['.'])
    const members = (await listTar(archivePath)).map((line) => line.replace(/^\.\//, ''))
    assert.ok(members.includes('status.json'))
    assert.ok(members.includes('log.txt'))
    assert.ok(members.includes('payload/files.tar'))
  } finally {
    rm(root)
  }
})

test('the test helper packer and the relay extractor agree', async () => {
  const root = tempDir('yic-archive-')
  try {
    const source = path.join(root, 'src')
    fs.mkdirSync(source, { recursive: true })
    fs.writeFileSync(path.join(source, 'manifest.json'), '{"schema":1}')
    fs.writeFileSync(path.join(source, 'payload'), 'not a dir')
    const tarPath = path.join(root, 'x.tar')
    packTar(source, tarPath)
    const dest = unpackTar(tarPath, path.join(root, 'out'))
    assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), '{"schema":1}')
  } finally {
    rm(root)
  }
})
