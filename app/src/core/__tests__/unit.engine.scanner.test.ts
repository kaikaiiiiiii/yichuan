/**
 * D86: workspace scanning covers every first-level subdirectory (repo /
 * publish directory / plain directory), never descends, and skips hidden or
 * dependency/system folders.
 */

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { scanWorkspace } from '../objects/scanner'
import type { ObjectIndex } from '../ports'
import { createCommandRunner } from '../util/exec'
import { createClock } from '../util/clock'

test('scanner: every first-level subdirectory is classified (D86)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-scan-'))
  try {
    await fs.mkdir(path.join(root, 'git-repo', '.git'), { recursive: true })
    await fs.mkdir(path.join(root, 'publish-dir', '.yic'), { recursive: true })
    await fs.writeFile(path.join(root, 'publish-dir', '.yic', 'publish'), 'remote: https://github.com/tester/site.git\nbranch: gh-pages\n')
    await fs.mkdir(path.join(root, 'plain-dir', 'nested', '.git'), { recursive: true })
    await fs.mkdir(path.join(root, 'node_modules'), { recursive: true })
    await fs.mkdir(path.join(root, '.hidden'), { recursive: true })
    await fs.writeFile(path.join(root, 'file.txt'), 'not a directory')

    const index = {
      findByPath: (target: string) => (target.endsWith('plain-dir') ? { id: 'known' } : null),
      list: () => []
    } as unknown as ObjectIndex

    const candidates = await scanWorkspace({
      roots: [root],
      runner: createCommandRunner(),
      index,
      clock: createClock()
    })

    assert.deepEqual(
      candidates.map((candidate) => [candidate.name, candidate.kind, candidate.alreadyKnown]),
      [
        ['git-repo', 'repo', false],
        ['plain-dir', 'plain', true],
        ['publish-dir', 'publish', false]
      ],
      'only first-level user directories, sorted by name'
    )
    assert.equal(
      candidates.some((candidate) => candidate.name === 'nested'),
      false,
      'scanner does not descend into a first-level directory'
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('scanner: multiple roots are scanned together and missing roots are ignored (D99)', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-scan-multi-'))
  const rootA = path.join(base, 'alpha')
  const rootB = path.join(base, 'beta')
  const missing = path.join(base, 'missing')
  try {
    await fs.mkdir(path.join(rootA, 'a-repo', '.git'), { recursive: true })
    await fs.mkdir(path.join(rootB, 'b-dir'), { recursive: true })

    const candidates = await scanWorkspace({
      roots: [rootA, missing, rootB, rootA],
      runner: createCommandRunner(),
      index: { findByPath: () => null, list: () => [] } as unknown as ObjectIndex,
      clock: createClock()
    })

    assert.deepEqual(
      candidates.map((candidate) => [candidate.name, candidate.kind]),
      [
        ['a-repo', 'repo'],
        ['b-dir', 'plain']
      ],
      'both roots are scanned, the missing root is skipped and a duplicate root dedupes'
    )
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('scanner: a nested workspace root is not a library of its parent root (D99)', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'yichuan-scan-nested-'))
  const parent = path.join(base, 'parent')
  const nested = path.join(parent, 'nested-root')
  try {
    await fs.mkdir(path.join(parent, 'parent-lib'), { recursive: true })
    await fs.mkdir(path.join(nested, 'nested-lib'), { recursive: true })

    const candidates = await scanWorkspace({
      roots: [parent, nested],
      runner: createCommandRunner(),
      index: { findByPath: () => null, list: () => [] } as unknown as ObjectIndex,
      clock: createClock()
    })

    assert.deepEqual(
      candidates.map((candidate) => candidate.name),
      ['nested-lib', 'parent-lib'],
      'the nested root is skipped by the parent scan; its own children are scanned'
    )
    assert.equal(
      candidates.some((candidate) => candidate.path === nested),
      false,
      'a workspace root itself never becomes a local library'
    )

    // Order independence: the child root scanned before the parent must not
    // leak into the parent's candidates either.
    const reversed = await scanWorkspace({
      roots: [nested, parent],
      runner: createCommandRunner(),
      index: { findByPath: () => null, list: () => [] } as unknown as ObjectIndex,
      clock: createClock()
    })
    assert.deepEqual(
      reversed.map((candidate) => candidate.name),
      ['nested-lib', 'parent-lib']
    )
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})
