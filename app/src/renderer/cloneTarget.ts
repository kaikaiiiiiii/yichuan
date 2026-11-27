/**
 * Clone-target helpers (renderer only).
 *
 * The native folder picker can only return an existing directory, but a clone
 * needs a *new* target directory. Treat the picked folder as the parent and
 * append the repository name; the text field still shows/accepts an exact
 * full path.
 */

const GITHUB_REPO = /github\.com[/:]([^/\s]+)\/([^/\s?#]+)/iu

export function parseGithubTarget(url: string): { owner: string; repo: string } | null {
  const match = GITHUB_REPO.exec(url)
  const owner = match?.[1]
  const repo = match?.[2]?.replace(/\.git$/iu, '').replace(/[/\\]+$/u, '')
  if (!owner || !repo) return null
  return { owner, repo }
}

export function repoNameFromUrl(url: string): string | null {
  return parseGithubTarget(url)?.repo ?? null
}

export function joinLocalPath(parent: string, name: string): string {
  const trimmed = parent.replace(/[/\\]+$/u, '')
  if (trimmed.length === 0) return name
  const separator = /^[A-Za-z]:[/\\]/u.test(trimmed) || trimmed.includes('\\') ? '\\' : '/'
  return `${trimmed}${separator}${name}`
}

export function localPathBaseName(value: string): string {
  const parts = value.split(/[/\\]+/u).filter((part) => part.length > 0)
  return parts[parts.length - 1] ?? ''
}

/**
 * If the picked folder already IS `<repo>` (case-insensitive), keep it exact;
 * otherwise treat it as the parent and append the repo name.
 */
export function targetFromPickedDirectory(picked: string, repoName: string | null): string {
  if (!repoName) return picked
  if (localPathBaseName(picked).toLowerCase() === repoName.toLowerCase()) return picked
  return joinLocalPath(picked, repoName)
}
