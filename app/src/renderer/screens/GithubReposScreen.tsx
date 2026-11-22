/**
 * GitHub library — all repositories under the signed-in account.
 *
 * The list is served from the local cache persisted in config; the refresh
 * button is the only thing that touches the network (plus the optional daily
 * auto-refresh handled by the service).
 */

import { useMemo, useState } from 'react'
import type { GithubRepo } from '../../core/types'
import { api } from '../api'
import { formatRelativeTime } from '../format'
import { useApp } from '../state'
import { useNow } from '../useNow'
import { ObjectIcon } from '../components/ObjectIcon'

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
    const list = cache?.repos ?? []
    const filtered = needle
      ? list.filter(
          (repo) =>
            repo.name.toLowerCase().includes(needle) ||
            repo.fullName.toLowerCase().includes(needle) ||
            repo.defaultBranch?.toLowerCase().includes(needle)
        )
      : list.slice()
    filtered.sort((a, b) => a.fullName.localeCompare(b.fullName, 'en'))
    return filtered
  }, [cache, search])

  const refresh = (): void => {
    void app.run('刷新 GitHub 仓库', () => api.refreshRemoteRepos()).then((next) => {
      if (!next) return
      app.toast(`已更新 ${next.repos.length} 个 GitHub 仓库。`)
      void app.reload()
    })
  }

  const refreshing = app.busy.has('刷新 GitHub 仓库')
  const fetchedLabel = cache ? `更新于 ${formatRelativeTime(cache.fetchedAt, now)}` : '尚未获取，点击刷新'

  return (
    <section className="library library--github">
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
              selected={selected === repo.fullName}
              onClick={() => app.openGithubRepo(repo.fullName)}
            />
          ))}
        </div>
      )}
    </section>
  )
}

function GithubRepoCard({
  repo,
  selected,
  onClick
}: {
  repo: GithubRepo
  selected: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className={`repo-folder repo-folder--repo repo-folder--github${selected ? ' is-selected' : ''}`}
      onClick={onClick}
      aria-pressed={selected}
      title={repo.htmlUrl}
    >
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
