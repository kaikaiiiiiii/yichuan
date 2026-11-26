/**
 * GitHub library — all repositories under the signed-in account.
 *
 * The list is served from the local cache persisted in config; the refresh
 * button is the only thing that touches the network (plus the optional daily
 * auto-refresh handled by the service).
 */

import { useMemo, useRef, useState } from 'react'
import type { GithubRepo } from '../../core/types'
import { api } from '../api'
import { formatRelativeTime } from '../format'
import { useApp } from '../state'
import { useNow } from '../useNow'
import { ObjectIcon } from '../components/ObjectIcon'
import { ContextMenu } from '../components/ContextMenu'
import { CloneRepoDialog } from '../components/CloneRepoDialog'
import { RemoteBranchesDialog } from '../components/RemoteBranchesDialog'
import { useMultiSelect } from '../useMultiSelect'

function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? 'is-spinning' : undefined}
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13.2 6.4A5.4 5.4 0 1 0 13 10" />
      <path d="M13.2 2.8v3.6H9.6" />
    </svg>
  )
}

function GithubMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 1.2a6.8 6.8 0 0 0-2.15 13.25c.34.06.46-.15.46-.33v-1.16c-1.89.41-2.29-.91-2.29-.91-.31-.79-.76-1-.76-1-.62-.42.05-.41.05-.41.68.05 1.04.7 1.04.7.61 1.04 1.6.74 1.99.57.06-.44.24-.74.43-.91-1.51-.17-3.1-.75-3.1-3.35 0-.74.26-1.35.7-1.82-.07-.17-.3-.86.07-1.8 0 0 .57-.18 1.87.7a6.5 6.5 0 0 1 3.4 0c1.3-.88 1.87-.7 1.87-.7.37.94.14 1.63.07 1.8.44.47.7 1.08.7 1.82 0 2.61-1.59 3.18-3.11 3.35.25.21.47.62.47 1.25v1.85c0 .18.12.39.47.33A6.8 6.8 0 0 0 8 1.2Z" />
    </svg>
  )
}

export function GithubReposScreen() {
  const app = useApp()
  const { snapshot, view } = app
  const now = useNow(30_000)
  const [search, setSearch] = useState('')

  const cache = snapshot.github.remoteRepos
  const selected = view.kind === 'github' ? view.repo ?? null : null

  const repos = useMemo(() => {
    const needle = search.trim().toLowerCase()
    // One letter matches the repository name only. Every fullName starts with
    // the same account name, so matching fullName for a single letter returned
    // the entire cached list.
    const nameOnly = needle.length === 1
    const list = cache?.repos ?? []
    const filtered = needle
      ? list.filter(
          (repo) =>
            repo.name.toLowerCase().includes(needle) ||
            (!nameOnly &&
              (repo.fullName.toLowerCase().includes(needle) ||
                Boolean(repo.defaultBranch?.toLowerCase().includes(needle))))
        )
      : list.slice()
    filtered.sort((a, b) => a.fullName.localeCompare(b.fullName, 'en'))
    return filtered
  }, [cache, search])

  const visibleIds = useMemo(() => repos.map((repo) => repo.fullName), [repos])
  const multi = useMultiSelect('github', visibleIds)

  const refresh = (): void => {
    void app.run('刷新 GitHub 仓库', () => api.refreshRemoteRepos()).then((next) => {
      if (!next) return
      app.toast(`已更新 ${next.repos.length} 个 GitHub 仓库。`)
      void app.reload()
    })
  }

  const sectionRef = useRef<HTMLElement | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; repo: GithubRepo } | null>(null)
  const [multiMenu, setMultiMenu] = useState<{ x: number; y: number } | null>(null)
  const [cloneTarget, setCloneTarget] = useState<GithubRepo | null>(null)
  const [branchesTarget, setBranchesTarget] = useState<GithubRepo | null>(null)

  const refreshing = app.busy.has('刷新 GitHub 仓库')
  const fetchedLabel = cache ? `更新于 ${formatRelativeTime(cache.fetchedAt, now)}` : '尚未获取，点击刷新'

  return (
    <section className="library library--github" ref={sectionRef}>
      <header className="library-head">
        <div>
          <h1 className="screen-title">Github 代码库</h1>
          <p className="screen-subtitle">
            {cache ? `${cache.repos.length} 个仓库` : '账号下的全部仓库'} · {fetchedLabel}
          </p>
        </div>
        <div className="library-tools">
          <button
            type="button"
            className={`library-sort${multi.active ? ' is-active' : ''}`}
            title={multi.active ? '退出批量操作并清空选择' : '批量操作：批量克隆或下载文件'}
            onClick={() => {
              if (multi.active) {
                multi.exit()
                return
              }
              app.setView({ kind: 'github' })
              multi.enter()
            }}
          >
            {multi.active ? `退出批量操作${multi.selectedCount > 0 ? `（${multi.selectedCount}）` : ''}` : '批量操作'}
          </button>
          <button
            type="button"
            className="library-refresh"
            title={cache ? '刷新 GitHub 仓库列表' : '获取 GitHub 仓库列表'}
            aria-label="刷新 GitHub 仓库列表"
            disabled={refreshing}
            onClick={refresh}
          >
            <RefreshIcon spinning={refreshing} />
          </button>
          <label className="library-search">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <circle cx="7" cy="7" r="4.3" />
              <path d="M10.3 10.3L13.5 13.5" />
            </svg>
            <input
              type="text"
              value={search}
              placeholder="搜索仓库"
              spellCheck={false}
              onChange={(event) => setSearch(event.target.value)}
              aria-label="搜索 GitHub 仓库"
            />
            {search ? (
              <button type="button" className="library-search-clear" aria-label="清除搜索" onClick={() => setSearch('')}>
                ×
              </button>
            ) : null}
          </label>
        </div>
      </header>

      {!cache ? (
        <div className="empty-library">
          <div className="empty-library-folder">
            <GithubMark />
          </div>
          <h2 className="empty-title">还没有远端仓库缓存</h2>
          <p className="empty-subtitle">
            点右上角的刷新按钮，用已录入的 PAT 读取本账号下的全部仓库；结果会保存在本机，之后打开这个页面直接使用缓存。
          </p>
          <button type="button" className="btn btn-primary" disabled={refreshing} onClick={refresh}>
            {refreshing ? '正在获取…' : '获取仓库列表'}
          </button>
        </div>
      ) : repos.length === 0 ? (
        <p className="library-empty">
          {search ? '没有匹配的仓库。' : '账号下还没有仓库。'}
        </p>
      ) : (
        <div className="library-grid">
          {repos.map((repo) => (
            <GithubRepoCard
              key={repo.fullName}
              repo={repo}
              selected={!multi.active && selected === repo.fullName}
              multiMode={multi.active}
              multiSelected={multi.isSelected(repo.fullName)}
              onClick={(event) => {
                if (multi.active) {
                  multi.toggle(repo.fullName, event)
                  return
                }
                app.openGithubRepo(repo.fullName)
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                if (multi.active) {
                  setMultiMenu({ x: event.clientX, y: event.clientY })
                  return
                }
                setMenu({ x: event.clientX, y: event.clientY, repo })
              }}
            />
          ))}
        </div>
      )}

      {multiMenu ? (
        <ContextMenu
          x={multiMenu.x}
          y={multiMenu.y}
          host={sectionRef.current}
          items={[
            { icon: '✓', label: '全选', onSelect: multi.selectAll },
            { icon: '—', label: '全不选', onSelect: multi.deselectAll }
          ]}
          onClose={() => setMultiMenu(null)}
        />
      ) : null}
      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          host={sectionRef.current}
          onClose={() => setMenu(null)}
          items={[
            { icon: '⤓', label: '拉取到本地…', onSelect: () => setCloneTarget(menu.repo) },
            { icon: '⋔', label: '查看远程所有分支…', onSelect: () => setBranchesTarget(menu.repo) }
          ]}
        />
      ) : null}

      {cloneTarget ? (
        <CloneRepoDialog
          owner={cloneTarget.owner}
          repo={cloneTarget.name}
          onClose={() => setCloneTarget(null)}
          onCloned={(result) => {
            setCloneTarget(null)
            void app.reload()
            if (result.object) app.openObject(result.object.id)
            else if (result.task?.objectId) app.openObject(result.task.objectId)
            else app.openTaskCenter()
          }}
        />
      ) : null}

      {branchesTarget ? (
        <RemoteBranchesDialog
          owner={branchesTarget.owner}
          repo={branchesTarget.name}
          onClose={() => setBranchesTarget(null)}
        />
      ) : null}
    </section>
  )
}

function GithubRepoCard({
  repo,
  selected,
  multiMode,
  multiSelected,
  onClick,
  onContextMenu
}: {
  repo: GithubRepo
  selected: boolean
  multiMode: boolean
  multiSelected: boolean
  onClick: (event: React.MouseEvent) => void
  onContextMenu: (event: React.MouseEvent) => void
}) {
  return (
    <button
      type="button"
      className={`repo-folder repo-folder--repo repo-folder--github${selected ? ' is-selected' : ''}${multiMode ? ' is-multi' : ''}${multiSelected ? ' is-multi-selected' : ''}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
      aria-pressed={multiMode ? multiSelected : selected}
      title={repo.htmlUrl}
    >
      {multiMode ? (
        <span className={`repo-select-mark${multiSelected ? ' is-checked' : ''}`} aria-hidden="true">
          {multiSelected ? '✓' : ''}
        </span>
      ) : null}
      <span className={`repo-visibility${repo.private ? ' is-private' : ''}`}>
        {repo.private ? '私有' : '公开'}
      </span>
      <span className="repo-folder-name">{repo.name}</span>
      <span className="repo-folder-remote">
        <ObjectIcon kind="repo" size={12} />
        <span>{repo.fullName}</span>
      </span>
      <span className="repo-folder-foot">
        <span>默认分支 {repo.defaultBranch ?? '—'}</span>
        <span className="repo-folder-source">GitHub</span>
      </span>
    </button>
  )
}
