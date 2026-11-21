/**
 * Workspace scanner (D28/D34, P8).
 *
 * Walks the configured workspace root and reports every directory that looks
 * like a git repository. Rule (D34): the moment we see a `.git` entry we treat
 * the directory as a repository, record it and **prune** — nested repositories
 * are not managed, and linked worktrees (`.git` is a *file*) are skipped.
 *
 * The walk is bounded twice (depth + directory count) so pointing the scanner
 * at `C:\` cannot lock the app up. Symlinks are never followed.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { Clock, CommandRunner, ObjectIndex } from '../ports'
import type { RemoteInfo, ScanCandidate } from '../types'
import { parseGithubRemote } from '../github/url'
import { createGit } from '../util/git'
import { isInsidePath, normalizeLocalPath } from './store'

/** Maximum directory nesting the scanner descends into (root = depth 0). */
export const SCAN_MAX_DEPTH = 8
/** Maximum number of directories inspected in one scan. */
export const SCAN_MAX_DIRS = 5000

/** Directories that never contain user repositories worth registering. */
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.hg', '.svn', '$RECYCLE.BIN', 'System Volume Information'])

export interface ScanWorkspaceOptions {
  root: string | null
  runner: CommandRunner
  index: ObjectIndex
  clock: Clock
}

interface WalkItem {
  dir: string
  depth: number
}

/**
 * Scan `root` for git repositories. Returns [] when the workspace is not set
 * or does not exist (F13: 未设置工作目录 → 结果为空).
 */
export async function scanWorkspace(options: ScanWorkspaceOptions): Promise<ScanCandidate[]> {
  const { root, runner, index } = options
  if (!root || root.trim().length === 0) return []

  const rootStat = await fs.stat(root).catch(() => null)
  if (!rootStat || !rootStat.isDirectory()) return []

  const git = createGit(runner)
  const knownPrefixes = index.list().map((record) => normalizeLocalPath(record.path))

  const candidates: ScanCandidate[] = []
  const queue: WalkItem[] = [{ dir: path.resolve(root), depth: 0 }]
  let inspected = 0

  while (queue.length > 0) {
    const item = queue.shift()
    if (!item) break
    if (item.depth > SCAN_MAX_DEPTH) continue
    if (inspected >= SCAN_MAX_DIRS) break
    inspected += 1

    const entries = await fs.readdir(item.dir, { withFileTypes: true }).catch(() => null)
    if (!entries) continue

    const dotGit = entries.find((entry) => entry.name === '.git')
    if (dotGit) {
      // D34: a `.git` entry means "repository" — record and prune, no descent.
      const candidate = await inspectCandidate(item.dir, dotGit.isDirectory(), git, index, knownPrefixes)
      candidates.push(candidate)
      continue
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue // symlinks are not directories here
      if (SKIP_DIR_NAMES.has(entry.name)) continue
      queue.push({ dir: path.join(item.dir, entry.name), depth: item.depth + 1 })
    }
  }

  return candidates
}

async function inspectCandidate(
  dir: string,
  gitIsDirectory: boolean,
  git: ReturnType<typeof createGit>,
  index: ObjectIndex,
  knownPrefixes: string[]
): Promise<ScanCandidate> {
  const normalized = normalizeLocalPath(dir)
  const known = index.findByPath(dir)
  const alreadyKnown = Boolean(known)
  const nested = knownPrefixes.some((prefix) => prefix !== normalized && isInsidePath(dir, prefix))

  let skippedReason: string | null = null
  if (!gitIsDirectory) {
    // linked worktree / submodule: `.git` is a gitfile. D34 says skip.
    skippedReason = 'linked worktree（.git 为文件，指向其它仓库）'
  } else if (nested) {
    skippedReason = '嵌套仓库'
  }

  let currentBranch: string | null = null
  let remote: RemoteInfo | null = null
  if (!skippedReason || alreadyKnown) {
    try {
      currentBranch = await git.currentBranch(dir)
    } catch {
      currentBranch = null
    }
    if (currentBranch === null) {
      // Detached HEAD is still a repository; keep the candidate usable.
      currentBranch = null
    }
    try {
      const remotes = await git.remotes(dir)
      const origin = remotes.find((entry) => entry.name === 'origin') ?? remotes[0]
      if (origin) remote = parseGithubRemote(origin.url)
    } catch {
      remote = null
    }
  }

  return {
    path: path.resolve(dir),
    name: path.basename(path.resolve(dir)),
    currentBranch,
    remote,
    alreadyKnown,
    skippedReason
  }
}
