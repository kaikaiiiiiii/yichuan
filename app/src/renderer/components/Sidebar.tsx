/**
 * Sidebar — permanent left rail (GUI.md §1/§2.1).
 *
 * The object list lives in the main panel; the rail only carries destinations:
 * 工作区 (D100: one row per workspace, plus 其他) / Github 账号 / 任务中心 / 设置.
 */

import { useEffect, useState } from 'react'
import { api } from '../api'
import { useApp } from '../state'
import { isActiveTask } from '../format'
import { scopeObjectCount, workspaceLabel } from '../workspace'

function LibraryIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 4.4a1.4 1.4 0 0 1 1.4-1.4h3l1.5 1.8h4.3a1.4 1.4 0 0 1 1.4 1.4v6.4a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4z" />
      <path d="M2.4 7.2h11.2" />
    </svg>
  )
}

function WorkspaceIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 4.4a1.4 1.4 0 0 1 1.4-1.4h3l1.5 1.8h4.3a1.4 1.4 0 0 1 1.4 1.4v6.4a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4z" />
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

function GithubIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 1.2a6.8 6.8 0 0 0-2.15 13.25c.34.06.46-.15.46-.33v-1.16c-1.89.41-2.29-.91-2.29-.91-.31-.79-.76-1-.76-1-.62-.42.05-.41.05-.41.68.05 1.04.7 1.04.7.61 1.04 1.6.74 1.99.57.06-.44.24-.74.43-.91-1.51-.17-3.1-.75-3.1-3.35 0-.74.26-1.35.7-1.82-.07-.17-.3-.86.07-1.8 0 0 .57-.18 1.87.7a6.5 6.5 0 0 1 3.4 0c1.3-.88 1.87-.7 1.87-.7.37.94.14 1.63.07 1.8.44.47.7 1.08.7 1.82 0 2.61-1.59 3.18-3.11 3.35.25.21.47.62.47 1.25v1.85c0 .18.12.39.47.33A6.8 6.8 0 0 0 8 1.2Z" />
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
  const { snapshot, view, setView, switchAccount, libraryScope, setLibraryScope } = useApp()
  const libraryActive = view.kind === 'objects' || view.kind === 'object'
  const githubActive = view.kind === 'github'
  const activeTasks = snapshot.tasks.filter(isActiveTask).length
  const githubRepoCount = snapshot.github.remoteRepos?.repos.length ?? 0
  const accounts = snapshot.github.accounts
  const workspaceRoots = snapshot.workspace.validRoots
  const others = scopeObjectCount(snapshot.objects, { kind: 'other' }, workspaceRoots)
  // Avatars cannot be loaded from the network here (D68): the relay downloads
  // them into the app cache and the main process hands them over as data URLs.
  const [avatars, setAvatars] = useState<Record<string, string>>({})
  const avatarSignature = accounts.map((account) => `${account.id}:${account.avatarCached ? 1 : 0}`).join('|')

  useEffect(() => {
    let cancelled = false
    void api.listAvatars().then((next) => {
      if (!cancelled) setAvatars(next)
    })
    return () => {
      cancelled = true
    }
  }, [avatarSignature])

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <div className="sidebar-brand-mark" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 13.2V2.8M3.8 7l4.2-4.2L12.2 7" />
          </svg>
        </div>
        <div className="sidebar-brand-text">
          <span className="sidebar-brand-name">Yichuan</span>
          <span className="sidebar-brand-version">v{snapshot.app.version}</span>
        </div>
      </div>

      <nav className="sidebar-nav sidebar-nav--primary" aria-label="工作区">
        {/* 工作区是分组标题；每个工作区一行，点击即切换本地库的显示范围（D100）。 */}
        <div className="sidebar-group">
          <div className="sidebar-nav-btn sidebar-nav-btn--static" aria-hidden="true">
            <LibraryIcon />
            <span className="sidebar-nav-label">工作区</span>
          </div>
          {workspaceRoots.length === 0 ? (
            <div className="sidebar-workspace-empty">
              {snapshot.workspace.roots.length === 0 ? '未添加工作区' : '工作区当前不可用'}
            </div>
          ) : (
            workspaceRoots.map((root) => {
              const active = libraryActive && libraryScope.kind === 'workspace' && libraryScope.root === root
              return (
                <button
                  key={root}
                  type="button"
                  className={`sidebar-nav-btn sidebar-workspace${active ? ' is-active' : ''}`}
                  onClick={() => {
                    setLibraryScope({ kind: 'workspace', root })
                    setView({ kind: 'objects' })
                  }}
                  aria-current={active ? 'page' : undefined}
                  title={root}
                >
                  <span className="sidebar-workspace-mark" aria-hidden="true">
                    <WorkspaceIcon />
                  </span>
                  <span className="sidebar-nav-label sidebar-nav-label--account">{workspaceLabel(root)}</span>
                  <span className="sidebar-nav-count sidebar-nav-count--objects">
                    {scopeObjectCount(snapshot.objects, { kind: 'workspace', root }, workspaceRoots)}
                  </span>
                </button>
              )
            })
          )}
          {workspaceRoots.length === 0 || others > 0 ? (
            <button
              type="button"
              className={`sidebar-nav-btn sidebar-workspace${
                libraryActive && libraryScope.kind === 'other' ? ' is-active' : ''
              }`}
              onClick={() => {
                setLibraryScope({ kind: 'other' })
                setView({ kind: 'objects' })
              }}
              aria-current={libraryActive && libraryScope.kind === 'other' ? 'page' : undefined}
              title="不属于任何工作区的本地库"
            >
              <span className="sidebar-workspace-mark" aria-hidden="true">
                <WorkspaceIcon />
              </span>
              <span className="sidebar-nav-label sidebar-nav-label--account">其他</span>
              {others > 0 ? (
                <span className="sidebar-nav-count sidebar-nav-count--objects">{others}</span>
              ) : null}
            </button>
          ) : null}
        </div>

        {/* Github 只是分组标题；真正的入口是下面每个账号（D66）。 */}
        <div className="sidebar-group">
          <div className="sidebar-nav-btn sidebar-nav-btn--static" aria-hidden="true">
            <GithubIcon />
            <span className="sidebar-nav-label">Github</span>
            {githubRepoCount > 0 && accounts.length <= 1 ? (
              <span className="sidebar-nav-count sidebar-nav-count--github">{githubRepoCount}</span>
            ) : null}
          </div>
          {accounts.length === 0 ? (
            <div className="sidebar-account-empty">未添加账号</div>
          ) : (
            accounts.map((account) => (
              <button
                key={account.id}
                type="button"
                className={`sidebar-nav-btn sidebar-account${
                  githubActive && account.active ? ' is-active' : ''
                }`}
                onClick={() => {
                  if (!account.active) void switchAccount(account.id)
                  setView({ kind: 'github' })
                }}
                aria-current={githubActive && account.active ? 'page' : undefined}
                title={account.login ?? account.displayName}
              >
                <span className="sidebar-account-mark" aria-hidden="true">
                  {avatars[account.id] ? (
                    <img src={avatars[account.id]} alt="" />
                  ) : (
                    (account.displayName.slice(0, 1) || '?')
                  )}
                </span>
                <span className="sidebar-nav-label sidebar-nav-label--account">{account.displayName}</span>
                {account.active ? <span className="sidebar-account-active" aria-hidden="true" /> : null}
              </button>
            ))
          )}
        </div>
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
