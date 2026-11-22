/**
 * Sidebar — permanent left rail (GUI.md §1/§2.1).
 *
 * The object list lives in the main "代码库" panel now; the rail only carries
 * destinations: 代码库 / 任务中心 / 设置.
 */

import { useApp } from '../state'
import { isActiveTask } from '../format'

function LibraryIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 4.4a1.4 1.4 0 0 1 1.4-1.4h3l1.5 1.8h4.3a1.4 1.4 0 0 1 1.4 1.4v6.4a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4z" />
      <path d="M2.4 7.2h11.2" />
    </svg>
  )
}

function TaskIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="2.3" width="10" height="11.4" rx="1.6" />
      <path d="M5.6 6h4.8M5.6 8.6h4.8M5.6 11.2h2.8" />
    </svg>
  )
}

function SettingsIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" />
    </svg>
  )
}

export function Sidebar() {
  const { snapshot, view, setView } = useApp()
  const libraryActive = view.kind === 'objects' || view.kind === 'object'
  const activeTasks = snapshot.tasks.filter(isActiveTask).length

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <div className="sidebar-brand-mark" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 13.2V2.8M3.8 7l4.2-4.2L12.2 7" />
          </svg>
        </div>
        <div className="sidebar-brand-text">
          <span className="sidebar-brand-name">Bighub</span>
          <span className="sidebar-brand-version">v{snapshot.app.version}</span>
        </div>
      </div>

      <nav className="sidebar-nav sidebar-nav--primary" aria-label="工作区">
        <button
          type="button"
          className={`sidebar-nav-btn${libraryActive ? ' is-active' : ''}`}
          onClick={() => setView({ kind: 'objects' })}
          aria-current={libraryActive ? 'page' : undefined}
        >
          <LibraryIcon />
          <span className="sidebar-nav-label">代码库</span>
          <span className="sidebar-nav-count sidebar-nav-count--objects">{snapshot.objects.length}</span>
        </button>
      </nav>

      <div className="sidebar-spacer" />

      <nav className="sidebar-nav sidebar-nav--bottom" aria-label="应用">
        <button
          type="button"
          className={`sidebar-nav-btn${view.kind === 'task-center' ? ' is-active' : ''}`}
          onClick={() => setView({ kind: 'task-center' })}
          aria-current={view.kind === 'task-center' ? 'page' : undefined}
        >
          <TaskIcon />
          <span className="sidebar-nav-label">任务中心</span>
          {activeTasks > 0 ? <span className="sidebar-nav-count">{activeTasks}</span> : null}
        </button>
        <button
          type="button"
          className={`sidebar-nav-btn${view.kind === 'settings' ? ' is-active' : ''}`}
          onClick={() => setView({ kind: 'settings' })}
          aria-current={view.kind === 'settings' ? 'page' : undefined}
        >
          <SettingsIcon />
          <span className="sidebar-nav-label">设置</span>
        </button>
      </nav>
    </aside>
  )
}
