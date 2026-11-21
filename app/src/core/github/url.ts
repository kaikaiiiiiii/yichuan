/**
 * GitHub remote URL parsing / canonicalisation (DECISIONS D11/D37).
 *
 * The credential is a property of the **target repository**, not of how the
 * local repo happens to connect (D37): an SSH remote is normalised to the
 * canonical HTTPS clone URL and only `owner/repo` is used to talk to the API.
 * GitHub repository names are case-insensitive; the original spelling is kept
 * for display and the host is lower-cased.
 */

import type { RemoteInfo } from '../types'

const HOSTS = new Set(['github.com', 'www.github.com'])

/** GitHub owner: user/org names (alnum + single hyphens). */
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
/** GitHub repo names allow letters, digits, `.`, `_`, `-`. */
const REPO_RE = /^[A-Za-z0-9._-]{1,200}$/

function stripGitSuffix(value: string): string {
  return value.toLowerCase().endsWith('.git') ? value.slice(0, -4) : value
}

function normaliseHost(host: string): string | null {
  const lower = host.toLowerCase()
  return HOSTS.has(lower) ? 'github.com' : null
}

/** Extract hostname from any supported URL shape, or null. */
export function hostOf(url: string): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (trimmed.length === 0) return null
  // scp-like: git@github.com:owner/repo.git
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed)
  if (scp && !trimmed.includes('://')) {
    const host = scp[1]
    return host ? host.toLowerCase() : null
  }
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
    return parsed.hostname.toLowerCase() || null
  } catch {
    return null
  }
}

function repoPathFromUrl(url: string): string | null {
  const trimmed = url.trim()
  if (trimmed.length === 0) return null
  // scp-like syntax: [user@]host:path
  if (!trimmed.includes('://')) {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed)
    if (scp) {
      const host = normaliseHost(scp[1] ?? '')
      if (host === null) return null
      return scp[2] ?? null
    }
    // bare github.com/owner/repo
    const bare = /^(?:www\.)?(github\.com)\/(.+)$/i.exec(trimmed)
    if (bare) return bare[2] ?? null
    return null
  }
  try {
    const parsed = new URL(trimmed)
    if (normaliseHost(parsed.hostname) === null) return null
    return decodeURIComponent(parsed.pathname)
  } catch {
    return null
  }
}

/**
 * Parse a GitHub remote in any of the shapes git users actually have:
 * `https://github.com/o/r(.git)`, `git@github.com:o/r.git`,
 * `ssh://git@github.com/o/r.git`, `github.com/o/r`.
 *
 * Returns `null` for non-GitHub hosts, malformed paths and any URL with extra
 * path segments (a remote must name a repository, not a file inside one).
 */
export function parseGithubRemote(url: string): RemoteInfo | null {
  if (typeof url !== 'string' || url.trim().length === 0) return null
  const pathPart = repoPathFromUrl(url)
  if (pathPart === null) return null
  const cleaned = pathPart.replace(/^\/+/, '').replace(/\/+$/, '')
  const segments = cleaned.split('/')
  if (segments.length !== 2) return null
  const owner = stripGitSuffix(segments[0] ?? '')
  const repo = stripGitSuffix(segments[1] ?? '')
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo)) return null
  return { owner, repo, url: `https://github.com/${owner}/${repo}.git` }
}

/** Canonical HTTPS clone URL used in manifests and git commands (D37). */
export function canonicalGitUrl(owner: string, repo: string): string {
  const cleanOwner = stripGitSuffix((owner ?? '').trim())
  const cleanRepo = stripGitSuffix((repo ?? '').trim())
  return `https://github.com/${cleanOwner}/${cleanRepo}.git`
}

/** `owner/repo` display form. */
export function repoSlug(owner: string, repo: string): string {
  return `${owner}/${repo}`
}

/**
 * Strict parse of an `owner/repo` pair (GUI inputs, CLI arguments).
 * Returns the original spelling.
 */
export function parseRepoSlug(value: string): { owner: string; repo: string } | null {
  if (typeof value !== 'string') return null
  const parts = value.trim().split('/')
  if (parts.length !== 2) return null
  const owner = stripGitSuffix(parts[0] ?? '')
  const repo = stripGitSuffix(parts[1] ?? '')
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo)) return null
  return { owner, repo }
}
