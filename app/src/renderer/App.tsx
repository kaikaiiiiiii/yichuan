/**
 * Application shell: sidebar + one main screen (GUI.md §1).
 *
 * State rules (BUILD.md §1): the main process owns the state. The renderer only
 * keeps the latest `AppSnapshot` plus a small view model (current screen, search
 * text, local busy labels). Service events trigger a debounced re-read; task
 * events are patched locally first so long lists don't flicker.
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppSnapshot, TaskRecord } from '../core/types'
import type { RendererEvent } from '../shared/ipc'
import { api, subscribeEvents, toRendererError, type RendererError } from './api'
import { AddObjectDialog } from './components/AddObjectDialog'
import { ErrorBanner } from './components/ErrorBanner'
import { Sidebar } from './components/Sidebar'
import { ObjectsScreen } from './screens/ObjectsScreen'

// D107: only the first screen is in the initial chunk. Settings, the task
// center, the GitHub screens and the property drawer load on first use.
const ObjectDetailScreen = lazy(() =>
  import('./screens/ObjectDetailScreen').then((module) => ({ default: module.ObjectDetailScreen }))
)
const GithubReposScreen = lazy(() =>
  import('./screens/GithubReposScreen').then((module) => ({ default: module.GithubReposScreen }))
)
const GithubRepoDetailScreen = lazy(() =>
  import('./screens/GithubRepoDetailScreen').then((module) => ({ default: module.GithubRepoDetailScreen }))
)
const SettingsScreen = lazy(() =>
  import('./screens/SettingsScreen').then((module) => ({ default: module.SettingsScreen }))
)
const TaskCenterScreen = lazy(() =>
  import('./screens/TaskCenterScreen').then((module) => ({ default: module.TaskCenterScreen }))
)
import { AppContext, type AppContextValue, type BatchSelection, type NotifyErrorOptions, type UiError, type View } from './state'
import { BatchLocalDrawer } from './components/BatchLocalDrawer'
import { BatchRemoteDrawer } from './components/BatchRemoteDrawer'
import type { LibraryScope } from './workspace'

const RELOAD_DEBOUNCE_MS = 300
const TOAST_MS = 4500

function viewForNavigate(target: 'objects' | 'task-center' | 'settings'): View {
  if (target === 'task-center') return { kind: 'task-center' }
  if (target === 'settings') return { kind: 'settings' }
  return { kind: 'objects' }
}

export function App() {
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null)
  const [fatalError, setFatalError] = useState<RendererError | null>(null)
  const [view, setView] = useState<View>({ kind: 'objects' })
  const [localBusy, setLocalBusy] = useState<ReadonlySet<string>>(() => new Set())
  const [error, setError] = useState<UiError | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [addObjectOpen, setAddObjectOpen] = useState(false)
  /** D100: null means "not chosen yet" — resolved to the first valid workspace. */
  const [libraryScope, setLibraryScope] = useState<LibraryScope | null>(null)

  const reloadTimer = useRef<number | null>(null)
  const toastTimer = useRef<number | null>(null)
  const hasSnapshot = useRef(false)

  const reload = useCallback(async (): Promise<void> => {
    try {
      const next = await api.snapshot()
      hasSnapshot.current = true
      setSnapshot(next)
      setFatalError(null)
    } catch (err) {
      const normalised = toRendererError(err)
      // Before the first snapshot there is nothing to render: keep it fatal.
      if (hasSnapshot.current) setError({ error: normalised })
      else setFatalError(normalised)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const scheduleReload = useCallback((): void => {
    if (reloadTimer.current !== null) window.clearTimeout(reloadTimer.current)
    reloadTimer.current = window.setTimeout(() => {
      reloadTimer.current = null
      void reload()
    }, RELOAD_DEBOUNCE_MS)
  }, [reload])

  useEffect(() => {
    return () => {
      if (reloadTimer.current !== null) window.clearTimeout(reloadTimer.current)
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current)
    }
  }, [])

  // ---- service events -----------------------------------------------------
  useEffect(() => {
    return subscribeEvents((event: RendererEvent) => {
      if (event.type === 'navigate') {
        setView(viewForNavigate(event.target))
        return
      }
      if (event.type === 'task-updated') {
        const task: TaskRecord = event.task
        setSnapshot((prev) => {
          if (!prev) return prev
          const exists = prev.tasks.some((item) => item.id === task.id)
          const tasks = exists
            ? prev.tasks.map((item) => (item.id === task.id ? task : item))
            : [task, ...prev.tasks]
          return { ...prev, tasks }
        })
        scheduleReload()
        return
      }
      if (event.type === 'object-updated') {
        const object = event.object
        setSnapshot((prev) => {
          if (!prev) return prev
          return {
            ...prev,
            objects: prev.objects.map((item) =>
              item.id === object.id
                ? {
                    ...object,
                    // D110: a probe carries the freshly derived badge; other
                    // producers keep the one from the last snapshot.
                    badge: event.badge ?? item.badge,
                    activeTaskIds: item.activeTaskIds,
                    missing: item.missing
                  }
                : item
            )
          }
        })
        scheduleReload()
        return
      }
      // snapshot-changed / notice
      scheduleReload()
    })
  }, [scheduleReload])

  // ---- actions ------------------------------------------------------------
  const notifyError = useCallback((err: unknown, options?: NotifyErrorOptions): void => {
    setError({ error: toRendererError(err), ...options })
  }, [])

  const dismissError = useCallback((): void => setError(null), [])

  const showToast = useCallback((message: string): void => {
    setToast(message)
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null
      setToast(null)
    }, TOAST_MS)
  }, [])

  const run = useCallback(
    async <T,>(label: string, task: () => Promise<T>, onError?: NotifyErrorOptions): Promise<T | undefined> => {
      setLocalBusy((prev) => {
        const next = new Set(prev)
        next.add(label)
        return next
      })
      try {
        return await task()
      } catch (err) {
        notifyError(err, onError)
        return undefined
      } finally {
        setLocalBusy((prev) => {
          const next = new Set(prev)
          next.delete(label)
          return next
        })
      }
    },
    [notifyError]
  )

  const [batchSelection, setBatchSelection] = useState<BatchSelection | null>(null)
  const openObject = useCallback((id: string): void => {
    setView((prev) =>
      prev.kind === 'object' && prev.id === id ? { kind: 'objects' } : { kind: 'object', id }
    )
  }, [])
  const openGithubRepo = useCallback((fullName: string): void => {
    setView((prev) =>
      prev.kind === 'github' && prev.repo === fullName
        ? { kind: 'github' }
        : { kind: 'github', repo: fullName }
    )
  }, [])
  const openTaskCenter = useCallback((): void => setView({ kind: 'task-center' }), [])
  const openSettings = useCallback((): void => setView({ kind: 'settings' }), [])
  const closeDrawer = useCallback((): void => {
    setView((prev) =>
      prev.kind === 'object' ? { kind: 'objects' } : prev.kind === 'github' ? { kind: 'github' } : prev
    )
  }, [])
  const openAddObject = useCallback((): void => setAddObjectOpen(true), [])
  const switchAccount = useCallback(
    async (id: string): Promise<void> => {
      await run('切换账号', async () => {
        await api.switchAccount(id)
        await reload()
        return true
      })
    },
    [run, reload]
  )

  // Esc is the expected way out of a right-side property drawer.
  useEffect(() => {
    if (view.kind !== 'object' && view.kind !== 'github') return
    if (batchSelection) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || addObjectOpen) return
      // A dialog inside the drawer owns Escape; don't close both at once.
      if (document.querySelector('.modal-overlay')) return
      setView(view.kind === 'github' ? { kind: 'github' } : { kind: 'objects' })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [view.kind, addObjectOpen, batchSelection])

  const busy = useMemo(() => {
    const set = new Set(localBusy)
    for (const label of snapshot?.busy ?? []) set.add(label)
    return set
  }, [localBusy, snapshot])

  /**
   * D100: the sidebar always points at exactly one scope. A workspace that
   * disappeared (unplugged drive) falls back to the first existing one; `其他`
   * stays put because it never becomes invalid.
   */
  const resolvedLibraryScope = useMemo<LibraryScope>(() => {
    const validRoots = snapshot?.workspace.validRoots ?? []
    if (libraryScope?.kind === 'other') return libraryScope
    if (libraryScope !== null && validRoots.includes(libraryScope.root)) return libraryScope
    const first = validRoots[0]
    return first === undefined ? { kind: 'other' } : { kind: 'workspace', root: first }
  }, [libraryScope, snapshot?.workspace.validRoots])

  const contextValue = useMemo<AppContextValue | null>(() => {
    if (!snapshot) return null
    return {
      snapshot,
      view,
      setView,
      libraryScope: resolvedLibraryScope,
      setLibraryScope,
      batchSelection,
      setBatchSelection,
      error,
      busy,
      run,
      reload,
      notifyError,
      dismissError,
      toast: showToast,
      openObject,
      openGithubRepo,
      openTaskCenter,
      openSettings,
      openAddObject,
      switchAccount
    }
  }, [
    snapshot,
    view,
    resolvedLibraryScope,
    batchSelection,
    setBatchSelection,
    error,
    busy,
    run,
    reload,
    notifyError,
    dismissError,
    showToast,
    openObject,
    openGithubRepo,
    openTaskCenter,
    openSettings,
    openAddObject,
    switchAccount
  ])

  if (!snapshot) {
    if (fatalError) {
      return (
        <div className="boot-screen">
          <div className="boot-card">
            <h1>Yichuan 启动失败</h1>
            <p>{fatalError.message}</p>
            <button type="button" className="btn btn-primary" onClick={() => void reload()}>
              重试
            </button>
          </div>
        </div>
      )
    }
    return (
      <div className="boot-screen">
        <div className="boot-card boot-card--loading">
          <div className="boot-spinner" aria-hidden="true" />
          <p>Yichuan 正在启动…</p>
        </div>
      </div>
    )
  }

  const selectedObject =
    view.kind === 'object' ? snapshot.objects.find((item) => item.id === view.id) ?? null : null
  const selectedGithubRepo =
    view.kind === 'github' && view.repo
      ? snapshot.github.remoteRepos?.repos.find((item) => item.fullName === view.repo) ?? null
      : null
  const hasDrawer = selectedObject !== null || selectedGithubRepo !== null
  const batchObjects =
    batchSelection?.screen === 'objects'
      ? snapshot.objects.filter((object) => batchSelection.ids.includes(object.id))
      : []
  const batchRepos =
    batchSelection?.screen === 'github'
      ? (snapshot.github.remoteRepos?.repos ?? []).filter((repo) => batchSelection.ids.includes(repo.fullName))
      : []
  const hasBatchDrawer = batchObjects.length > 0 || batchRepos.length > 0
  const drawerOpen = hasDrawer || hasBatchDrawer

  const renderFullScreen = () => {
    if (view.kind === 'task-center') return <TaskCenterScreen />
    if (view.kind === 'settings') return <SettingsScreen />
    return null
  }

  const fullScreen = renderFullScreen()

  return (
    <AppContext.Provider value={contextValue as AppContextValue}>
      <div className="app-shell">
        <Sidebar />
        <main className="main">
          <ErrorBanner />
          <Suspense fallback={<p className="library-empty">加载中…</p>}>
            {fullScreen ? (
              <div className="main-scroll">{fullScreen}</div>
            ) : (
              <div
              className={`workspace${drawerOpen ? ' has-drawer' : ''}`}
              onClick={(event) => {
                if (!drawerOpen) return
                if (batchSelection) return
                const target = event.target as HTMLElement | null
                if (!target) return
                // Keep clicks on the drawer, cards, controls, menus and dialogs
                // from behaving like a click on empty space.
                if (
                  target.closest(
                    '.detail-drawer, button, a, input, select, textarea, label, .context-menu, .modal-overlay, [role="menu"]'
                  )
                ) {
                  return
                }
                closeDrawer()
              }}
            >
              <div className="workspace-main">
                {view.kind === 'github' ? <GithubReposScreen /> : <ObjectsScreen />}
              </div>
              {selectedObject ? (
                <aside className="detail-drawer" aria-label={`${selectedObject.name} 属性`}>
                  <ObjectDetailScreen
                    object={selectedObject}
                    onClose={() => setView({ kind: 'objects' })}
                  />
                </aside>
              ) : selectedGithubRepo ? (
                <aside className="detail-drawer" aria-label={`${selectedGithubRepo.fullName} 属性`}>
                  <GithubRepoDetailScreen
                    repo={selectedGithubRepo}
                    onClose={() => setView({ kind: 'github' })}
                    onDeleted={() => {
                      setView({ kind: 'github' })
                      void reload()
                    }}
                  />
                </aside>
              ) : batchObjects.length > 0 ? (
                <aside className="detail-drawer batch-drawer" aria-label="批量操作">
                  <BatchLocalDrawer objects={batchObjects} />
                </aside>
              ) : batchRepos.length > 0 ? (
                <aside className="detail-drawer batch-drawer" aria-label="批量操作">
                  <BatchRemoteDrawer repos={batchRepos} />
                </aside>
              ) : null}
              </div>
            )}
          </Suspense>
        </main>
      </div>
      {addObjectOpen ? (
        <AddObjectDialog
          onClose={() => setAddObjectOpen(false)}
          onAdded={(id) => {
            setAddObjectOpen(false)
            void reload()
            if (id) openObject(id)
            else openTaskCenter()
          }}
        />
      ) : null}
      {toast ? <div className="toast">{toast}</div> : null}
    </AppContext.Provider>
  )
}
