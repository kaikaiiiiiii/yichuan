/**
 * Renderer application state contract (React context).
 *
 * The window holds no domain state of its own: `snapshot` is the only source of
 * truth (BUILD.md §1) and every screen reads it through `useApp()`. Mutations go
 * through `run()`, which owns the busy set and the error banner so a component
 * cannot forget to report a failure.
 */

import { createContext, useContext } from 'react'
import type { AppSnapshot } from '../core/types'
import type { RendererError } from './api'
import type { LibraryScope } from './workspace'

/** Exactly one screen is visible at a time (GUI.md §1: 侧栏 + 主屏). */
export type View =
  | { kind: 'objects' }
  | { kind: 'object'; id: string }
  | { kind: 'github'; repo?: string }
  | { kind: 'task-center' }
  | { kind: 'settings' }

/** Whatever the banner needs to offer the right next action. */
export interface UiError {
  error: RendererError
  /** Optional retry of the operation that failed. */
  retry?: () => void
  /** Object the failure belongs to (pull_first / check_target → 查看对象). */
  objectId?: string
  taskId?: string
}

export interface NotifyErrorOptions {
  retry?: () => void
  objectId?: string
  taskId?: string
}

/** D81: which screen's selected cards are shown in the batch drawer. */
export interface BatchSelection {
  screen: 'objects' | 'github'
  ids: string[]
}

export interface AppContextValue {
  snapshot: AppSnapshot
  view: View
  setView(view: View): void
  /** D100: which workspace the library grid is scoped to (`其他` = outside all). */
  libraryScope: LibraryScope
  setLibraryScope(scope: LibraryScope): void
  /** D81: current multi-selection; empty/no selection means no batch drawer. */
  batchSelection: BatchSelection | null
  setBatchSelection(selection: BatchSelection | null): void
  /** Current banner error, if any (rendered by <ErrorBanner/>). */
  error: UiError | null
  /** Labels of operations currently running (service busy + local operations). */
  busy: ReadonlySet<string>
  /**
   * Run a service call under a busy label. Failures are shown in the banner;
   * resolves `undefined` when the call failed.
   */
  run<T>(label: string, task: () => Promise<T>, onError?: NotifyErrorOptions): Promise<T | undefined>
  /** Re-read the snapshot now (debounced by the caller when needed). */
  reload(): Promise<void>
  notifyError(error: unknown, options?: NotifyErrorOptions): void
  dismissError(): void
  /** Short success toast ("日志已导出到 …"). */
  toast(message: string): void
  openObject(id: string): void
  openGithubRepo(fullName: string): void
  openTaskCenter(): void
  openSettings(): void
  /** Open the "添加对象" dialog (sidebar + empty state entry). */
  openAddObject(): void
  /** Switch the active GitHub account and reload (D66). */
  switchAccount(id: string): Promise<void>
}

export const AppContext = createContext<AppContextValue | null>(null)

export function useApp(): AppContextValue {
  const value = useContext(AppContext)
  if (!value) throw new Error('useApp() must be used inside <AppProvider>')
  return value
}
