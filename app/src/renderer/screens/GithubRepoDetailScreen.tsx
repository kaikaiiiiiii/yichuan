/**
 * Property drawer for one GitHub repository.
 *
 * This is a *remote* record (not a local object): it can be opened from the
 * GitHub library cache and its destructive action is deleting the repository
 * on GitHub.
 */

import { useEffect, useRef, useState } from 'react'
import type { GithubRepo } from '../../core/types'
import { api, openExternal } from '../api'
import { formatBytes, formatDateTime } from '../format'
import { useApp } from '../state'
import { ContextMenu } from '../components/ContextMenu'
import { CloneRepoDialog } from '../components/CloneRepoDialog'
import { RemoteBranchesDialog } from '../components/RemoteBranchesDialog'

function repoSizeLabel(sizeKb: number | undefined): string {
  if (sizeKb === undefined || sizeKb <= 0) return '—'
  return formatBytes(sizeKb * 1024)
}

function formatCount(value: number | undefined): string {
  if (value === undefined) return '—'
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value)
}

function GithubMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 1.2a6.8 6.8 0 0 0-2.15 13.25c.34.06.46-.15.46-.33v-1.16c-1.89.41-2.29-.91-2.29-.91-.31-.79-.76-1-.76-1-.62-.42.05-.41.05-.41.68.05 1.04.7 1.04.7.61 1.04 1.6.74 1.99.57.06-.44.24-.74.43-.91-1.51-.17-3.1-.75-3.1-3.35 0-.74.26-1.35.7-1.82-.07-.17-.3-.86.07-1.8 0 0 .57-.18 1.87.7a6.5 6.5 0 0 1 3.4 0c1.3-.88 1.87-.7 1.87-.7.37.94.14 1.63.07 1.8.44.47.7 1.08.7 1.82 0 2.61-1.59 3.18-3.11 3.35.25.21.47.62.47 1.25v1.85c0 .18.12.39.47.33A6.8 6.8 0 0 0 8 1.2Z" />
    </svg>
  )
}

export function GithubRepoDetailScreen({
  repo,
  onClose,
  onDeleted
}: {
  repo: GithubRepo
  onClose: () => void
  onDeleted: () => void
}) {
  const app = useApp()
  const sectionRef = useRef<HTMLElement | null>(null)
  const [confirm, setConfirm] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [cloneOpen, setCloneOpen] = useState(false)
  const [branchesOpen, setBranchesOpen] = useState(false)
  const [remoteBranchesOpen, setRemoteBranchesOpen] = useState(false)
  const [branchesLoading, setBranchesLoading] = useState(false)
  const branches = repo.branches ?? []
  const canDelete = confirm.trim() === repo.fullName && !app.busy.has('删除远端仓库')
  const fullName = repo.fullName.toLowerCase()

  // The drawer opens another repo without remounting; collapse the old branch
  // list so the new repo starts from its own cached state.
  useEffect(() => {
    setRemoteBranchesOpen(false)
    setBranchesLoading(false)
  }, [repo.fullName])
  const localObject = app.snapshot.objects.find(
    (object) =>
      object.kind === 'repo' &&
      ((object.remotes ?? []).some((remote) => remote.githubFullName?.toLowerCase() === fullName) ||
        (object.remote
          ? `${object.remote.owner}/${object.remote.repo}`.toLowerCase() === fullName
          : false))
  )

  const refreshBranches = (): void => {
    if (branchesLoading) return
    setBranchesLoading(true)
    void api
      .refreshRemoteBranches(repo.owner, repo.name)
      .then(() => app.reload())
      .catch((error: unknown) => app.notifyError(error))
      .finally(() => setBranchesLoading(false))
  }

  const toggleBranches = (): void => {
    if (remoteBranchesOpen) {
      setRemoteBranchesOpen(false)
      return
    }
    setRemoteBranchesOpen(true)
    // Cached branches render immediately; the API refresh fills the latest
    // snapshot in the background and the small spinner shows the update.
    refreshBranches()
  }

  const remove = (): void => {
    if (!canDelete) return
    void app
      .run('删除远端仓库', async () => {
        await api.deleteRemoteRepo(repo.owner, repo.name)
        return true
      })
      .then((done) => {
        if (!done) return
        app.toast(`已请求删除 ${repo.fullName}。`)
        onDeleted()
      })
  }

  return (
    <section
      className="screen github-detail"
      ref={sectionRef}
      onContextMenu={(event) => {
        if ((event.target as HTMLElement).closest('input, textarea, .modal-overlay')) return
        event.preventDefault()
        setMenu({ x: event.clientX, y: event.clientY })
      }}
    >
      <header className="screen-header detail-header">
        <div className="detail-title-block">
          <div className="detail-title-row">
            <span className="detail-kind-icon detail-kind-icon--repo">
              <GithubMark />
            </span>
            <h1 className="screen-title">{repo.name}</h1>
            <span className={`repo-visibility${repo.private ? ' is-private' : ''}`}>
              {repo.private ? '私有' : '公开'}
            </span>
          </div>
          <p className="screen-subtitle">
            <span className="mono">{repo.fullName}</span>
            <span className="dot">·</span>
            <span>默认分支 {repo.defaultBranch ?? '—'}</span>
          </p>
        </div>
        <div className="header-actions">
          {localObject ? (
            <button
              type="button"
              className="btn"
              title={`打开本地库中的 ${localObject.name}`}
              onClick={() => app.openObject(localObject.id)}
            >
              跳到本地
            </button>
          ) : null}
          <button
            type="button"
            className="icon-btn"
            title="更多操作（右键也可打开）"
            aria-label="更多操作"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              setMenu({ x: rect.left, y: rect.bottom + 4 })
            }}
          >
            ⋯
          </button>
          <button type="button" className="btn" onClick={() => void openExternal(repo.htmlUrl)}>
            在 GitHub 打开
          </button>
          <button type="button" className="icon-btn detail-close" title="关闭详情（Esc）" aria-label="关闭详情" onClick={onClose}>
            ×
          </button>
        </div>
      </header>

      <section className="card">
        <header className="card-head">
          <h2>仓库信息</h2>
        </header>
        <dl className="github-meta">
          <div>
            <dt>完整名称</dt>
            <dd className="mono">{repo.fullName}</dd>
          </div>
          <div>
            <dt>可见性</dt>
            <dd>{repo.private ? '私有仓库' : '公开仓库'}</dd>
          </div>
          <div>
            <dt>默认分支</dt>
            <dd className="github-default-branch">
              <span className="mono">{repo.defaultBranch ?? '—'}</span>
              <button type="button" className="link-btn" onClick={toggleBranches}>
                {remoteBranchesOpen ? '收起所有远程分支' : '展开所有远程分支'}
              </button>
              {remoteBranchesOpen && branchesLoading ? (
                <span className="github-inline-spinner" role="status" aria-label="正在更新远程分支" title="正在从 GitHub 更新分支…" />
              ) : null}
            </dd>
          </div>
          {repo.permissions ? (
            <div>
              <dt>权限</dt>
              <dd>
                {repo.permissions.admin ? '管理员' : repo.permissions.push ? '可推送' : '只读'}
              </dd>
            </div>
          ) : null}
          {repo.archived || repo.fork ? (
            <div>
              <dt>状态</dt>
              <dd>
                {[repo.fork ? 'Fork 仓库' : null, repo.archived ? '已归档' : null]
                  .filter(Boolean)
                  .join(' · ')}
              </dd>
            </div>
          ) : null}
          {repo.description ? (
            <div className="github-meta-wide">
              <dt>描述</dt>
              <dd>{repo.description}</dd>
            </div>
          ) : null}
          {repo.language ? (
            <div>
              <dt>语言</dt>
              <dd>{repo.language}</dd>
            </div>
          ) : null}
          {repo.stars !== undefined || repo.forks !== undefined || repo.openIssues !== undefined ? (
            <div>
              <dt>统计</dt>
              <dd>
                Star {formatCount(repo.stars)} · Fork {formatCount(repo.forks)} · Issue{' '}
                {formatCount(repo.openIssues)}
              </dd>
            </div>
          ) : null}
          {repo.sizeKb !== undefined ? (
            <div>
              <dt>仓库大小</dt>
              <dd>{repoSizeLabel(repo.sizeKb)}</dd>
            </div>
          ) : null}
          {repo.updatedAt !== undefined && repo.updatedAt !== null ? (
            <div>
              <dt>最近更新</dt>
              <dd>{formatDateTime(repo.updatedAt)}</dd>
            </div>
          ) : null}
          {repo.createdAt !== undefined && repo.createdAt !== null ? (
            <div>
              <dt>创建时间</dt>
              <dd>{formatDateTime(repo.createdAt)}</dd>
            </div>
          ) : null}
          {repo.license ? (
            <div>
              <dt>许可证</dt>
              <dd>{repo.license}</dd>
            </div>
          ) : null}
          {repo.homepage ? (
            <div className="github-meta-wide">
              <dt>主页</dt>
              <dd>
                <button type="button" className="link-btn" onClick={() => void openExternal(repo.homepage as string)}>
                  {repo.homepage}
                </button>
              </dd>
            </div>
          ) : null}
          {repo.topics && repo.topics.length > 0 ? (
            <div className="github-meta-wide">
              <dt>Topics</dt>
              <dd className="github-topics">
                {repo.topics.map((topic) => (
                  <span key={topic} className="github-topic">
                    {topic}
                  </span>
                ))}
              </dd>
            </div>
          ) : null}
        </dl>
        {remoteBranchesOpen ? (
          <div className="github-branches">
            <div className="github-branches-head">
              <span>
                全部分支{branches.length > 0 ? `（${branches.length}）` : ''}
              </span>
              {repo.branchesFetchedAt ? (
                <span className="muted">缓存于 {formatDateTime(repo.branchesFetchedAt)}</span>
              ) : null}
            </div>
            {branches.length > 0 ? (
              <ul className="branch-list">
                {branches.map((branch) => (
                  <li key={branch.ref} className="branch-item">
                    <span className="branch-name">{branch.name}</span>
                    {branch.isDefault ? <span className="branch-tag">默认</span> : null}
                    <span className="branch-sha">{branch.sha.slice(0, 7)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{branchesLoading ? '正在读取远程分支…' : '这个仓库还没有分支。'}</p>
            )}
          </div>
        ) : null}
      </section>

      <section className="card github-danger">
        <header className="card-head">
          <h2>删除远端仓库</h2>
        </header>
        <p className="muted">
          调用 GitHub API 删除远端仓库。本地库若有对应仓库不会移除。
        </p>
        <p className="danger-warning">警告：仓库删除后无法恢复，且会影响所有协作者。</p>
        <label className="form-label github-danger-confirm">
          输入 <code>{repo.fullName}</code> 确认
        </label>
        <div className="form-row">
          <input
            className="input"
            type="text"
            value={confirm}
            placeholder={repo.fullName}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setConfirm(event.target.value)}
          />
          <button type="button" className="btn btn-danger" disabled={!canDelete} onClick={remove}>
            {app.busy.has('删除远端仓库') ? '删除中…' : '删除仓库'}
          </button>
        </div>
      </section>

      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          host={sectionRef.current}
          onClose={() => setMenu(null)}
          items={[
            {
              icon: '⤓',
              label: '拉取到本地…',
              onSelect: () => {
                setMenu(null)
                setCloneOpen(true)
              }
            },
            {
              icon: '⋔',
              label: '查看远程所有分支…',
              onSelect: () => {
                setMenu(null)
                setBranchesOpen(true)
              }
            }
          ]}
        />
      ) : null}

      {cloneOpen ? (
        <CloneRepoDialog
          owner={repo.owner}
          repo={repo.name}
          onClose={() => setCloneOpen(false)}
          onCloned={(result) => {
            setCloneOpen(false)
            void app.reload()
            if (result.object) app.openObject(result.object.id)
            else if (result.task?.objectId) app.openObject(result.task.objectId)
            else app.openTaskCenter()
          }}
        />
      ) : null}

      {branchesOpen ? (
        <RemoteBranchesDialog
          owner={repo.owner}
          repo={repo.name}
          onClose={() => setBranchesOpen(false)}
        />
      ) : null}
    </section>
  )
}
