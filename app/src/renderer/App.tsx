/**
 * Application shell: sidebar + one main screen (GUI.md §1).
 *
 * State rules (BUILD.md §1): the main process owns the state. The renderer only
 * keeps the latest `AppSnapshot` plus a small view model (current screen, search
 * text, local busy labels). Service events trigger a debounced re-read; task
 * events are patched locally first so long lists don't flicker.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppSnapshot, TaskRecord } from '../core/types'
import type { RendererEvent } from '../shared/ipc'
import { api, subscribeEvents, toRendererError, type RendererError } from './api'
import { AddObjectDialog } from './components/AddObjectDialog'
import { ErrorBanner } from './components/ErrorBanner'
import { Sidebar } from './components/Sidebar'
import { ObjectsScreen } from './screens/ObjectsScreen'
import { ObjectDetailScreen } from './screens/ObjectDetailScreen'
import { SettingsScreen } from './screens/SettingsScreen'
import { TaskCenterScreen } from './screens/TaskCenterScreen'
import { AppContext, type AppContextValue, type NotifyErrorOptions, type UiError, type View } from './state'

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
              item.id === object.id ? { ...object, badge: item.badge, activeTaskIds: item.activeTaskIds } : item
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

  const openObject = useCallback((id: string): void => setView({ kind: 'object', id }), [])
  const openTaskCenter = useCallback((): void => setView({ kind: 'task-center' }), [])
  const openSettings = useCallback((): void => setView({ kind: 'settings' }), [])
  const openAddObject = useCallback((): void => setAddObjectOpen(true), [])

  const busy = useMemo(() => {
    const set = new Set(localBusy)
    for (const label of snapshot?.busy ?? []) set.add(label)
    return set
  }, [localBusy, snapshot])

  const contextValue = useMemo<AppContextValue | null>(() => {
    if (!snapshot) return null
    return {
      snapshot,
      view,
      setView,
      error,
      busy,
      run,
      reload,
      notifyError,
      dismissError,
      toast: showToast,
      openObject,
      openTaskCenter,
      openSettings,
      openAddObject
    }
  }, [
    snapshot,
    view,
    error,
    busy,
    run,
    reload,
    notifyError,
    dismissError,
    showToast,
    openObject,
    openTaskCenter,
    openSettings,
    openAddObject
  ])

  if (!snapshot) {
    if (fatalError) {
      return (
        <div className="boot-screen">
          <div className="boot-card">
            <h1>Bighub 启动失败</h1>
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
          <p>Bighub 正在启动…</p>
        </div>
      </div>
    )
  }

  const renderScreen = () => {
    switch (view.kind) {
      case 'task-center':
        return <TaskCenterScreen />
      case 'settings':
        return <SettingsScreen />
      case 'object': {
        const object = snapshot.objects.find((item) => item.id === view.id)
        if (!object) {
          return (
            <section className="screen">
              <header className="screen-header">
                <div>
                  <h1 className="screen-title">对象不存在</h1>
                  <p className="screen-subtitle">它可能已经被移除。请从左侧重新选择。</p>
                </div>
              </header>
            </section>
          )
        }
        return <ObjectDetailScreen object={object} />
      }
      case 'objects':
      default:
        return <ObjectsScreen />
    }
  }

  return (
    <AppContext.Provider value={contextValue as AppContextValue}>
      <div className="app-shell">
        <Sidebar onAdd={openAddObject} />
        <main className="main">
          <ErrorBanner />
          <div className="main-scroll">{renderScreen()}</div>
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
