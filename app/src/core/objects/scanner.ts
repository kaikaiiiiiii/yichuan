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
 *
 * A configured workspace root is a container, never one of its parent root's
 * libraries: nested roots (`D:\code` + `D:\code\work`) exclude the child from
 * the parent's candidates (D99/D101).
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

/** One first-level entry of a workspace root, before any classification. */
export interface WorkspaceEntry {
  /** The configured root it was found under (verbatim, for display). */
  root: string
  /** Absolute path of the entry. */
  path: string
  name: string
}

export interface DiscoveredWorkspace {
  /** Roots that could be read right now, in configured order. */
  roots: string[]
  entries: WorkspaceEntry[]
}

/**
 * D104: **light scan** — one `readdir` per root and nothing else.
 *
 * No `stat`, no git, no per-entry work: the filesystem metadata of an existing
 * library is only re-read by a deep scan (new entry or explicit refresh). A
 * root that cannot be read is treated as unavailable instead of an error.
 */
export async function discoverWorkspaceEntries(roots: string[]): Promise<DiscoveredWorkspace> {
  const discovered: DiscoveredWorkspace = { roots: [], entries: [] }
  if (!Array.isArray(roots) || roots.length === 0) return discovered

  // Every root's own path, resolved up front so a nested root is excluded no
  // matter which root is read first.
  const rootKeys = new Set<string>()
  for (const root of roots) {
    if (typeof root === 'string' && root.trim().length > 0) rootKeys.add(pathKey(path.resolve(root)))
  }

  const seen = new Set<string>()
  const validSeen = new Set<string>()
  for (const root of roots) {
    if (typeof root !== 'string' || root.trim().length === 0) continue
    const resolvedRoot = path.resolve(root)
    const rootKey = pathKey(resolvedRoot)
    if (validSeen.has(rootKey)) continue
    const entries = await fs.readdir(resolvedRoot, { withFileTypes: true }).catch(() => null)
    if (entries === null) continue
    validSeen.add(rootKey)
    discovered.roots.push(root)

    for (const entry of entries.slice(0, SCAN_MAX_ENTRIES)) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) continue

      const dir = path.resolve(path.join(resolvedRoot, entry.name))
      const key = pathKey(dir)
      // A workspace root belongs to the sidebar, not to its parent's library list.
      if (rootKeys.has(key)) continue
      if (seen.has(key)) continue
      seen.add(key)
      discovered.entries.push({ root, path: dir, name: entry.name })
    }
  }

  discovered.entries.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
  return discovered
}

/** Read-only context a deep classification needs. */
export interface ClassifyContext {
  runner: CommandRunner
  index: ObjectIndex
  /** Reuse one git port across many entries (avoids rebuilding it per entry). */
  git?: ReturnType<typeof createGit>
}

/**
 * D104: **deep scan** of one entry — `.git` / `.yic/publish` probes and, for a
 * repository, the current branch + remotes. Only new entries and explicit
 * refreshes call this.
 */
export async function classifyWorkspaceEntry(entry: WorkspaceEntry, context: ClassifyContext): Promise<ScanCandidate> {
  const git = context.git ?? createGit(context.runner)
  const dir = entry.path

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

  return {
    path: dir,
    name: entry.name,
    kind,
    currentBranch,
    remote,
    alreadyKnown: Boolean(context.index.findByPath(dir)),
    skippedReason: null
  }
}

/**
 * Deep scan of whole roots: discover first, then classify every entry. Manual
 * "刷新" uses this; the automatic path only classifies entries it discovered as
 * new (D104).
 */
export async function scanWorkspace(options: ScanWorkspaceOptions): Promise<ScanCandidate[]> {
  const discovered = await discoverWorkspaceEntries(options.roots)
  if (discovered.entries.length === 0) return []
  const git = createGit(options.runner)
  const candidates: ScanCandidate[] = []
  for (const entry of discovered.entries) {
    candidates.push(await classifyWorkspaceEntry(entry, { runner: options.runner, index: options.index, git }))
  }
  return candidates
}
