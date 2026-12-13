/**
 * Workspace helpers (D99, renderer only, D100 sidebar scopes).
 *
 * A workspace root is a directory whose first-level subdirectories become local
 * libraries. The sidebar lists one row per workspace plus `其他`, which collects
 * every library that lives outside all workspace roots.
 */

export interface WorkspaceView {
  /** What the user added in settings (may include a currently missing drive). */
  roots: string[]
  /** Roots that exist right now; only these drive scanning and the sidebar. */
  validRoots: string[]
}

/** Which slice of the library grid is visible: one workspace, or everything else. */
export type LibraryScope = { kind: 'workspace'; root: string } | { kind: 'other' }

/**
 * Comparison form: Windows paths are case-insensitive and accept both
 * separators, POSIX paths are neither. Separators are unified so a path built
 * with `/` still matches a root typed with `\`.
 */
function normalizeForCompare(value: string): string {
  const unified = value.trim().replace(/\\/gu, '/').replace(/\/+$/u, '')
  const windows = /^[A-Za-z]:/u.test(unified) || unified.startsWith('//')
  return windows ? unified.toLowerCase() : unified
}

/**
 * Which workspace a local path belongs to. Longest match wins, so nested roots
 * (e.g. `D:\code` and `D:\code\work`) never shadow each other's children.
 */
export function workspaceOfPath(absolutePath: string, roots: readonly string[]): string | null {
  const target = normalizeForCompare(absolutePath)
  let best: string | null = null
  let bestLength = -1
  for (const root of roots) {
    const normalized = normalizeForCompare(root)
    if (normalized.length === 0) continue
    if (target === normalized || target.startsWith(`${normalized}/`)) {
      if (normalized.length > bestLength) {
        best = root
        bestLength = normalized.length
      }
    }
  }
  return best
}

/**
 * True when the path **is** a workspace root. A root is a container, never one
 * of its own or its parent's libraries (D100/D101) — the grid must hide it so a
 * nested workspace cannot show up as a library inside its parent.
 */
export function isWorkspaceRoot(absolutePath: string, roots: readonly string[]): boolean {
  const target = normalizeForCompare(absolutePath)
  return roots.some((root) => normalizeForCompare(root) === target)
}

/**
 * Does a library path belong to the selected sidebar scope?
 *
 * The owning workspace is always resolved against **all** roots (longest match
 * wins), so a library under a nested workspace belongs to that workspace only —
 * never to its parent as well.
 */
export function isInScope(absolutePath: string, scope: LibraryScope, roots: readonly string[]): boolean {
  const owner = workspaceOfPath(absolutePath, roots)
  if (scope.kind === 'other') return owner === null
  return owner !== null && normalizeForCompare(owner) === normalizeForCompare(scope.root)
}

/** Libraries shown under a scope (workspace roots themselves are never libraries). */
export function scopeObjectCount(
  objects: ReadonlyArray<{ path: string }>,
  scope: LibraryScope,
  roots: readonly string[]
): number {
  return objects.filter(
    (object) => !isWorkspaceRoot(object.path, roots) && isInScope(object.path, scope, roots)
  ).length
}

/** Clone / batch destination default: the first existing workspace root. */
export function primaryWorkspaceRoot(workspace: WorkspaceView | undefined | null): string | null {
  return workspace?.validRoots[0] ?? null
}

/** Short label for the sidebar row and settings: the folder name. */
export function workspaceLabel(root: string): string {
  const parts = root.split(/[/\\]+/u).filter((part) => part.length > 0)
  return parts[parts.length - 1] ?? root
}
