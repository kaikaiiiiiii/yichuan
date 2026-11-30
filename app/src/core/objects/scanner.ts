/**
 * Workspace scanner (D28/D87/D88, P8).
 *
 * D87 replaced the old recursive "find git repos only" walk: every **first-level
 * subdirectory** of the workspace root is a candidate. Classification is:
 *
 *   `.git` present          → repo
 *   `.yic/publish` present  → publish directory
 *   neither                 → plain directory
 *
 * No recursion, so only the root's direct children are ever registered. Hidden
 * directories and dependency/system folders are skipped because they are not
 * user libraries. The scanner only *reads*; the GUI decides whether to register
 * the candidates (it defaults to all of them).
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { Clock, CommandRunner, ObjectIndex } from '../ports'
import type { RemoteInfo, ScanCandidate } from '../types'
import { parseGithubRemote } from '../github/url'
import { createGit } from '../util/git'

/** Upper bound on entries inspected in one scan (a root with 5000 children is already pathological). */
export const SCAN_MAX_ENTRIES = 5000

/** Directories that never contain user libraries worth registering. */
const SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '$RECYCLE.BIN',
  'System Volume Information'
])

export interface ScanWorkspaceOptions {
  /** D99: one or more workspace directories. Missing entries are skipped. */
  roots: string[]
  runner: CommandRunner
  index: ObjectIndex
  clock: Clock
}

async function exists(target: string): Promise<boolean> {
  return (await fs.stat(target).catch(() => null)) !== null
}

/** Case-insensitive identity on Windows so `D:\Code` and `d:\code` dedupe. */
function pathKey(target: string): string {
  return process.platform === 'win32' ? target.toLowerCase() : target
}

/**
 * Scan every workspace root for its first-level directories. Missing or empty
 * roots are silently ignored (F13: 未设置工作目录 → 结果为空).
 */
export async function scanWorkspace(options: ScanWorkspaceOptions): Promise<ScanCandidate[]> {
  const { roots, runner, index } = options
  if (!Array.isArray(roots) || roots.length === 0) return []

  const git = createGit(runner)
  const candidates: ScanCandidate[] = []
  const seen = new Set<string>()

  for (const root of roots) {
    if (typeof root !== 'string' || root.trim().length === 0) continue
    const resolvedRoot = path.resolve(root)
    const rootStat = await fs.stat(resolvedRoot).catch(() => null)
    if (!rootStat || !rootStat.isDirectory()) continue

    const entries = await fs.readdir(resolvedRoot, { withFileTypes: true }).catch(() => [])
    for (const entry of entries.slice(0, SCAN_MAX_ENTRIES)) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) continue

      const dir = path.resolve(path.join(resolvedRoot, entry.name))
      const key = pathKey(dir)
      if (seen.has(key)) continue
      seen.add(key)

      const hasGit = await exists(path.join(dir, '.git'))
      const hasPublish = await exists(path.join(dir, '.yic', 'publish'))
      const kind: ScanCandidate['kind'] = hasGit ? 'repo' : hasPublish ? 'publish' : 'plain'

      let currentBranch: string | null = null
      let remote: RemoteInfo | null = null
      if (kind === 'repo') {
        try {
          currentBranch = await git.currentBranch(dir)
          const remotes = await git.remotes(dir)
          const origin = remotes.find((item) => item.name === 'origin') ?? remotes[0]
          if (origin) remote = parseGithubRemote(origin.url)
        } catch {
          // A directory with a broken `.git` is still shown as a repo candidate;
          // registering it will surface the concrete git error.
        }
      }

      candidates.push({
        path: dir,
        name: entry.name,
        kind,
        currentBranch,
        remote,
        alreadyKnown: Boolean(index.findByPath(dir)),
        skippedReason: null
      })
    }
  }

  candidates.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
  return candidates
}
