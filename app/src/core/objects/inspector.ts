/**
 * Local git inspection + branch status computation (F12/F23, GUI.md §8).
 *
 * Two layers live here:
 *  - `inspectRepo` — purely local: HEAD, branches, remotes (no network),
 *  - `buildBranchStatuses` — merge local branches with the object's remembered
 *    remote tips (`bases`) and/or a fresh probe, and derive the six-word
 *    vocabulary of GUI.md §8.
 *
 * The honest fallback matters: without fetching objects we cannot tell
 * "diverged" from "behind", because deciding that requires the remote commit
 * objects. When the remote tip is not present locally we therefore report
 * `behind` (the UI renders that as "远端有更新"), never a fabricated count.
 */

import type { GitPort } from '../ports'
import type { BranchStatus, ObjectRecord, ProbeResult, RemoteInfo, SyncBadge, SyncRelation } from '../types'
import { parseGithubRemote } from '../github/url'

export interface InspectRepoOptions {
  path: string
  git: GitPort
  clock: { now(): number }
}

export interface InspectRepoResult {
  isRepo: boolean
  currentBranch: string | null
  headSha: string | null
  branches: Array<{ name: string; sha: string; current: boolean }>
  remotes: Array<{ name: string; url: string }>
  remote: RemoteInfo | null
}

/**
 * Remote URLs may embed credentials (`http://user:token@host/repo.git`). They
 * must never reach the persisted index or the renderer (IMPLEMENTATION §security).
 */
export function sanitizeRemoteUrl(raw: string): string {
  const value = (raw ?? '').trim()
  if (value.length === 0) return value
  const scpLike = /^[^@/\s]+@[^:/\s]+:[^/]/u.test(value)
  if (scpLike) return value
  try {
    const parsed = new URL(value)
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      parsed.username = ''
      parsed.password = ''
    }
    return parsed.toString().replace(/\/$/u, '')
  } catch {
    return value
  }
}

/** Compact label for a remote: `pi.local:3000/kaikai/hide-blog`. */
export function remoteLabel(url: string): string {
  const clean = sanitizeRemoteUrl(url)
  if (clean.length === 0) return ''
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/u.exec(clean)
  const text = scp ? `${scp[1]}/${scp[2]}` : clean.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '')
  return text.replace(/\.git$/u, '')
}
export function toFullRef(ref: string | null | undefined): string | null {
  if (!ref || ref.trim().length === 0) return null
  const value = ref.trim()
  if (value.startsWith('refs/')) return value
  return `refs/heads/${value}`
}

export function refShortName(ref: string): string {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}

/** Local branch view for the object detail screen (no network access). */
export async function inspectRepo(options: InspectRepoOptions): Promise<InspectRepoResult> {
  const { path: repoPath, git } = options
  const isRepo = await git.isRepo(repoPath).catch(() => false)
  if (!isRepo) {
    return { isRepo: false, currentBranch: null, headSha: null, branches: [], remotes: [], remote: null }
  }
  const [currentBranch, headSha, branches, remotes] = await Promise.all([
    git.currentBranch(repoPath).catch(() => null),
    git.headSha(repoPath).catch(() => null),
    git.branches(repoPath).catch(() => []),
    git.remotes(repoPath).catch(() => [])
  ])
  const origin = remotes.find((entry) => entry.name === 'origin') ?? remotes[0]
  // D75/D79: keep the default remote when it is usable, but a GitHub remote is
  // still a first-class route when `origin` points at a non-GitHub host.
  const originGithub = origin ? parseGithubRemote(sanitizeRemoteUrl(origin.url)) : null
  const githubRemote = originGithub
    ? null
    : remotes
        .map((entry) => ({ name: entry.name, parsed: parseGithubRemote(sanitizeRemoteUrl(entry.url)) }))
        .find((entry) => entry.parsed !== null) ?? null
  return {
    isRepo: true,
    currentBranch,
    headSha,
    branches,
    remotes,
    remote: originGithub ?? githubRemote?.parsed ?? null
  }
}

export interface BuildBranchStatusesOptions {
  object: ObjectRecord
  git: GitPort
  /**
   * Fresh remote tips per full ref. When provided (probe result) it is
   * authoritative: refs missing from it mean "remote branch gone".
   * When omitted the cached `object.bases` + `lastProbe` are merged instead.
   */
  remoteRefs?: Record<string, string> | null
}

/** Branch statuses from the object's cached remote memory (no network). */
export async function computeBranchStatuses(input: {
  object: ObjectRecord
  git: GitPort
}): Promise<BranchStatus[]> {
  return buildBranchStatuses({ object: input.object, git: input.git, remoteRefs: null })
}

export async function buildBranchStatuses(options: BuildBranchStatusesOptions): Promise<BranchStatus[]> {
  const { object, git } = options
  const fresh = options.remoteRefs ?? null

  const localBranches: Array<{ name: string; sha: string; current: boolean }> =
    object.kind === 'repo' ? await git.branches(object.path).catch(() => []) : []

  // D70: a branch takes part in a sync only when it has an explicit mapping
  // (`branch.<name>.remote` + `.merge`). The mapping may point at a remote
  // branch with a different name, so relations are computed against it.
  const upstreamMap = new Map<string, { branch: string; remote: string }>()
  if (object.kind === 'repo') {
    for (const entry of await git.upstreams(object.path).catch(() => [])) {
      upstreamMap.set(entry.name, { branch: entry.branch, remote: entry.remote })
    }
  }

  const remoteTips: Record<string, string> = {}
  if (fresh) {
    for (const [ref, sha] of Object.entries(fresh)) {
      if (sha) remoteTips[ref] = sha
    }
  } else {
    for (const [ref, sha] of Object.entries(object.bases)) {
      if (sha) remoteTips[ref] = sha
    }
    for (const branch of object.lastProbe?.branches ?? []) {
      if (branch.remoteSha && remoteTips[branch.ref] === undefined) remoteTips[branch.ref] = branch.remoteSha
    }
  }

  const refs = new Set<string>()
  for (const branch of localBranches) refs.add(`refs/heads/${branch.name}`)
  for (const ref of Object.keys(remoteTips)) refs.add(ref)

  const statuses: BranchStatus[] = []
  for (const ref of [...refs].sort()) {
    const local = localBranches.find((branch) => `refs/heads/${branch.name}` === ref)
    const localSha = local?.sha ?? null
    const mapping = local ? (upstreamMap.get(local.name) ?? null) : null
    const upstream = mapping?.branch ?? null
    // Tracked: compare against the mapped remote branch. Untracked: same name.
    const compareRef = upstream ? `refs/heads/${upstream}` : ref
    const remoteSha = remoteTips[compareRef] ?? null
    const isCurrent = Boolean(local?.current) || (object.currentBranch !== null && ref === `refs/heads/${object.currentBranch}`)

    const status: BranchStatus = {
      ref,
      name: refShortName(ref),
      localSha,
      remoteSha,
      relation: 'unknown',
      ahead: null,
      hasRemoteUpdate: false,
      isCurrent,
      remoteOnly: false,
      localOnly: false,
      upstream,
      upstreamRemote: mapping?.remote ?? null
    }

    if (localSha && remoteSha) {
      if (localSha === remoteSha) {
        status.relation = 'equal'
        status.ahead = 0
      } else {
        const remoteObjectKnown = object.kind === 'repo' ? await git.catFileExists(object.path, remoteSha).catch(() => false) : false
        if (!remoteObjectKnown) {
          // Cannot distinguish behind from diverged without the objects.
          status.relation = 'behind'
          status.hasRemoteUpdate = true
        } else {
          const remoteIsAncestor = await git.isAncestor(object.path, remoteSha, localSha).catch(() => false)
          if (remoteIsAncestor) {
            status.relation = 'ahead'
            status.ahead = await git.revListCount(object.path, `${remoteSha}..${localSha}`).catch(() => null)
          } else {
            const localIsAncestor = await git.isAncestor(object.path, localSha, remoteSha).catch(() => false)
            if (localIsAncestor) {
              status.relation = 'behind'
              status.ahead = 0
              status.hasRemoteUpdate = true
            } else {
              status.relation = 'diverged'
              status.ahead = await git.revListCount(object.path, `${remoteSha}..${localSha}`).catch(() => null)
              status.hasRemoteUpdate = true
            }
          }
        }
      }
    } else if (localSha && !remoteSha) {
      status.relation = 'ahead'
      status.localOnly = true
    } else if (!localSha && remoteSha) {
      status.relation = 'behind'
      status.remoteOnly = true
      status.hasRemoteUpdate = true
    }

    statuses.push(status)
  }

  // A repo whose remote is not GitHub cannot be observed at all: reporting
  // "仅本地" would claim the branch has no upstream when it does.
  if (object.kind === 'repo' && !object.remote) {
    for (const status of statuses) {
      status.relation = 'unknown'
      status.localOnly = false
      status.remoteOnly = false
      status.remoteSha = null
      status.ahead = null
      status.hasRemoteUpdate = false
    }
  }

  return statuses
}

/** Full ref a badge should describe, if any. */
export function badgeRefOf(object: ObjectRecord): string | null {
  if (object.kind === 'repo') return object.currentBranch ? `refs/heads/${object.currentBranch}` : null
  return object.target ? toFullRef(object.target.ref) : null
}

/**
 * GUI.md §8 badge derivation.
 * - active tasks win (`syncing`), then "never probed / probe failed" (`unknown`),
 * - otherwise the relation of the current branch (or the publish target ref).
 */
export function deriveBadge(
  object: ObjectRecord,
  probe: ProbeResult | null | undefined,
  activeTaskIds: readonly string[] = []
): SyncBadge {
  if (activeTaskIds.length > 0) return 'syncing'
  const effective = probe === undefined ? object.lastProbe : probe
  if (!effective || !effective.ok) return 'unknown'
  const ref = badgeRefOf(object)
  if (!ref) return 'unknown'
  const branch = effective.branches.find((entry) => entry.ref === ref)
  if (!branch) return 'unknown'
  return badgeForRelation(branch.relation)
}

export function badgeForRelation(relation: SyncRelation): SyncBadge {
  switch (relation) {
    case 'equal':
      return 'equal'
    case 'ahead':
      return 'ahead'
    case 'behind':
      return 'remote_update'
    case 'diverged':
      return 'diverged'
    case 'unknown':
    default:
      return 'unknown'
  }
}

/** Convenience used by the service snapshot builder. */
export async function objectViews(
  objects: ObjectRecord[],
  getActiveTaskIds: (objectId: string) => string[]
): Promise<Array<ObjectRecord & { badge: SyncBadge; activeTaskIds: string[] }>> {
  return objects.map((object) => {
    const activeTaskIds = getActiveTaskIds(object.id)
    return { ...object, badge: deriveBadge(object, undefined, activeTaskIds), activeTaskIds }
  })
}
