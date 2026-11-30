/**
 * Workspace helpers (D99, renderer only).
 *
 * A workspace root is a directory whose first-level subdirectories become
 * local libraries. The settings screen edits the list; the library screen
 * filters the grid by one root (or all of them).
 */

export interface WorkspaceView {
  /** What the user typed and saved (may include a currently missing drive). */
  roots: string[]
  /** Roots that exist right now; only these drive scanning and the dropdown. */
  validRoots: string[]
}

/** The dropdown's "所有工作区" sentinel (never a real path). */
export const ALL_WORKSPACES = ''

function normalizeForCompare(value: string): string {
  const trimmed = value.replace(/[/\\]+$/u, '')
  // Windows paths are case-insensitive; `/` and `\` are interchangeable.
  return /^[A-Za-z]:/u.test(trimmed) || trimmed.includes('\\')
    ? trimmed.replace(/\//gu, '\\').toLowerCase()
    : trimmed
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
    if (target === normalized || target.startsWith(`${normalized}\\`)) {
      if (normalized.length > bestLength) {
        best = root
        bestLength = normalized.length
      }
    }
  }
  return best
}

/** Clone / batch destination default: the first existing workspace root. */
export function primaryWorkspaceRoot(workspace: WorkspaceView | undefined | null): string | null {
  return workspace?.validRoots[0] ?? null
}

/** Short label for the dropdown: the folder name, with the full path as title. */
export function workspaceLabel(root: string): string {
  const parts = root.split(/[/\\]+/u).filter((part) => part.length > 0)
  return parts[parts.length - 1] ?? root
}
