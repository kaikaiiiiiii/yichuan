/**
 * Screens 2 & 3 — object detail (GUI.md §3 / §4).
 *
 *  - git repo: branch table is the main body. "探测" is an explicit action and
 *    the header always carries "上次检查：X 前" (D46 / invariant 2). Diverged
 *    branches get 查看 instead of 推, and the expansion only lists the three
 *    ways out (merge / rebase / force) — the UI never decides for the user.
 *  - publish dir: header + publish entry only; no branch table, no "有变更".
 */

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import type { BranchStatus, ObjectView, RemoteView, TaskRecord } from '../../core/types'
import { api, RendererError } from '../api'
import {
  badgeLabel,
  badgeTitle,
  branchBadge,
  branchBadgeLabel,
  branchName,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  isActiveTask,
  remoteLabel,
  shortTaskId,
  taskActionLabel,
  taskDuration,
  taskResultLabel
} from '../format'
import { useApp } from '../state'
import { useNow } from '../useNow'
import { Badge } from '../components/Badge'
import { Dialog } from '../components/Dialog'
import { ObjectIcon } from '../components/ObjectIcon'
import { PublishDialog } from '../components/PublishDialog'

function credentialLabel(object: ObjectView): string {
  return object.credentialMode === 'account' ? '主账号' : '匿名（公开库）'
}

export function ObjectDetailScreen({
  object,
  onClose
}: {
  object: ObjectView
  onClose?: () => void
}) {
  if (object.kind === 'repo') return <RepoDetail object={object} onClose={onClose} />
  return <PublishDirDetail object={object} onClose={onClose} />
}

// ---------------------------------------------------------------------------
// git repository
// ---------------------------------------------------------------------------

function RepoDetail({ object, onClose }: { object: ObjectView; onClose?: () => void }) {
  const app = useApp()
  const now = useNow(30_000)
  const [branches, setBranches] = useState<BranchStatus[] | null>(null)
  const [branchesError, setBranchesError] = useState<string | null>(null)
  const [remotes, setRemotes] = useState<RemoteView[] | null>(null)
  const [expandedRef, setExpandedRef] = useState<string | null>(null)
  const [removeOpen, setRemoveOpen] = useState(false)

  const loadBranches = useCallback(async (): Promise<void> => {
    try {
      const next = await api.inspectBranches(object.id)
      setBranches(next)
      setBranchesError(null)
    } catch (err) {
      setBranchesError(err instanceof Error ? err.message : String(err))
    }
  }, [object.id])

  useEffect(() => {
    setBranches(null)
    void loadBranches()
  }, [loadBranches])

  useEffect(() => {
    let alive = true
    setRemotes(object.remotes ?? null)
    void api
      .listObjectRemotes(object.id)
      .then((next) => {
        if (alive) setRemotes(next)
      })
      .catch(() => {
        if (alive) setRemotes(object.remotes ?? [])
      })
    return () => {
      alive = false
    }
  }, [object.id, object.remotes])

  const cachedGithubRepos = app.snapshot.github.remoteRepos?.repos ?? []
  const linkedRemote = (remotes ?? object.remotes ?? []).find((remote) => {
    const fullName = remote.githubFullName?.toLowerCase()
    return fullName ? cachedGithubRepos.some((repo) => repo.fullName.toLowerCase() === fullName) : false
  })
  const linkedGithubRepo = linkedRemote
    ? cachedGithubRepos.find(
        (repo) => repo.fullName.toLowerCase() === linkedRemote.githubFullName?.toLowerCase()
      ) ?? null
    : null

  const objectTasks = useMemo(
    () =>
      app.snapshot.tasks
        .filter((task) => task.objectId === object.id)
        .sort((a, b) => b.createdAt - a.createdAt),
    [app.snapshot.tasks, object.id]
  )

  const activeTaskIds = useMemo(
    () => new Set(app.snapshot.tasks.filter((task) => isActiveTask(task) && task.objectId === object.id).map((task) => task.id)),
    [app.snapshot.tasks, object.id]
  )

  const remoteText = object.remote
    ? `${object.remote.owner}/${object.remote.repo}`
    : object.remotes?.[0]
      ? `${remoteLabel(object.remotes[0].url)}（非 GitHub）`
      : '未关联远端'

  const probe = (): void => {
    void app.run('探测远端', () => api.probeObject(object.id)).then((result) => {
      if (!result) return
      void app.reload()
      void loadBranches()
      if (result.probe.ok) {
        app.toast(`探测完成：${formatRelativeTime(result.probe.at)}`)
        return
      }
      // GUI.md §8: a failed probe is shown as 未知; surface the reason without
      // pretending it worked.
      app.notifyError(
        new RendererError({
          name: 'YichuanError',
          class: 'network',
          message: `探测失败：${result.probe.error ?? '未知原因'}`,
          action: 'retry'
        }),
        { retry: probe, objectId: object.id }
      )
    })
  }

  const sync = (): void => {
    void app.run('同步对象', () => api.syncObject(object.id, { all: true })).then((tasks) => {
      if (tasks) {
        app.toast(tasks.length > 0 ? `已创建 ${tasks.length} 个同步任务` : '没有可同步的分支（同步只覆盖已映射的分支）')
        void app.reload()
        void loadBranches()
      }
    })
  }

  const push = (ref: string): void => {
    void app.run('推送', () => api.createTask({ kind: 'push', objectId: object.id, ref })).then((task) => {
      if (task) {
        app.toast(`推送任务已创建：${shortTaskId(task.id)}`)
        void app.reload()
        void loadBranches()
      }
    })
  }

  const pull = (ref: string): void => {
    void app.run('拉取', () => api.createTask({ kind: 'fetch', objectId: object.id, ref })).then((task) => {
      if (task) {
        app.toast(`拉取任务已创建：${shortTaskId(task.id)}`)
        void app.reload()
        void loadBranches()
      }
    })
  }

  const probeLabel = object.lastProbe
    ? object.lastProbe.ok
      ? formatRelativeTime(object.lastProbe.at, now)
      : `${formatRelativeTime(object.lastProbe.at, now)}（失败）`
    : '从未'

  return (
    <section className="screen">
      <header className="screen-header detail-header">
        <div className="detail-title-block">
          <div className="detail-title-row">
            <span className="detail-kind-icon detail-kind-icon--repo">
              <ObjectIcon kind="repo" size={18} />
            </span>
            <h1 className="screen-title">{object.name}</h1>
            <Badge tone={object.badge} title={badgeTitle(object)}>{badgeLabel(object)}</Badge>
          </div>
          <p className="screen-subtitle">
            <span>{remoteText}</span>
            <span className="dot">·</span>
            <span>凭据：{credentialLabel(object)}</span>
            <span className="dot">·</span>
            <span>上次检查：{probeLabel}</span>
          </p>
          <p className="detail-path mono" title={object.path}>
            {object.path}
          </p>
        </div>
        <div className="header-actions">
          {linkedGithubRepo ? (
            <button
              type="button"
              className="btn"
              title={`打开 Github 代码库中的 ${linkedGithubRepo.fullName}`}
              onClick={() => app.openGithubRepo(linkedGithubRepo.fullName)}
            >
              跳到远端
            </button>
          ) : null}
          <button type="button" className="btn" onClick={() => setRemoveOpen(true)}>
            移除
          </button>
          <button type="button" className="btn" onClick={sync} disabled={app.busy.has('同步对象')}>
            {app.busy.has('同步对象') ? '同步中…' : '同步'}
          </button>
          <button type="button" className="btn btn-primary" onClick={probe} disabled={app.busy.has('探测远端')}>
            {app.busy.has('探测远端') ? '探测中…' : '探测'}
          </button>
          {onClose ? (
            <button type="button" className="icon-btn detail-close" title="关闭详情（Esc）" aria-label="关闭详情" onClick={onClose}>
              ×
            </button>
          ) : null}
        </div>
      </header>

      <section className="card remote-paths-card">
        <header className="card-head">
          <h2>远端路径</h2>
          <span className="card-hint">{remotes === null ? '读取中…' : `${remotes.length} 个`}</span>
        </header>
        {remotes === null ? (
          <p className="muted">正在读取 git remote…</p>
        ) : remotes.length === 0 ? (
          <p className="muted">
            {object.remote
              ? `本地 git 里没有 remote；驿传记录的远端是 ${object.remote.owner}/${object.remote.repo}。`
              : '这个仓库没有配置远端。'}
          </p>
        ) : (
          <ul className="remote-path-list">
            {remotes.map((remote) => (
              <li key={`${remote.name}:${remote.url}`} className="remote-path-item">
                <span className="remote-path-name">{remote.name}</span>
                <span className="remote-path-url mono" title={remote.url}>
                  {remote.url}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <header className="card-head">
          <h2>分支</h2>
          <span className="card-hint">
            探测不改任何东西，只是读一次远端 ref；状态不会自己变新。
          </span>
        </header>

        {branchesError ? (
          <p className="inline-error">读取本地分支失败：{branchesError}</p>
        ) : branches === null ? (
          <p className="muted">正在读取本地分支…</p>
        ) : branches.length === 0 ? (
          <p className="muted">本地还没有分支。</p>
        ) : (
          <table className="data-table branch-table">
            <thead>
              <tr>
                <th>分支</th>
                <th>状态</th>
                <th className="num">在飞</th>
                <th className="actions-col">操作</th>
              </tr>
            </thead>
            <tbody>
              {sortBranches(branches).map((branch) => {
                const inFlight = objectTasks.filter(
                  (task) => isActiveTask(task) && task.target?.ref === branch.ref
                ).length
                const diverged = branchBadge(branch) === 'diverged'
                const expanded = expandedRef === branch.ref
                return (
                  <Fragment key={branch.ref}>
                    <tr className={branch.isCurrent ? 'is-current' : ''}>
                      <td>
                        <span className="branch-name">{branch.name}</span>
                        {branch.isCurrent ? <span className="branch-current-tag">当前</span> : null}
                        {branch.remoteOnly ? <span className="branch-other-tag">仅远端</span> : null}
                        {!branch.localOnly && !branch.remoteOnly && branch.upstream === null ? (
                          <span className="branch-other-tag" title="没有 branch.<name>.merge 映射，不参与同步">
                            未映射
                          </span>
                        ) : null}
                      </td>
                      <td>
                        <Badge tone={branch.localOnly ? 'neutral' : branchBadge(branch)}>
                          {branch.localOnly ? '仅本地' : branchBadgeLabel(branch)}
                        </Badge>
                      </td>
                      <td className="num">{inFlight > 0 ? inFlight : '—'}</td>
                      <td className="actions-col">
                        {diverged ? (
                          <button
                            type="button"
                            className="btn btn-xs"
                            onClick={() => setExpandedRef(expanded ? null : branch.ref)}
                          >
                            查看
                          </button>
                        ) : (
                          <span className="row-actions">
                            {(branch.isCurrent || branch.localOnly || branchBadge(branch) === 'ahead' || branchBadge(branch) === 'unknown') && !branch.remoteOnly ? (
                              <button type="button" className="btn btn-xs" onClick={() => push(branch.ref)}>
                                推
                              </button>
                            ) : null}
                            {(branch.isCurrent || branch.remoteOnly || branchBadge(branch) === 'remote_update' || branchBadge(branch) === 'unknown') && !branch.localOnly ? (
                              <button type="button" className="btn btn-xs" onClick={() => pull(branch.ref)}>
                                拉
                              </button>
                            ) : null}
                            {branchBadge(branch) === 'equal' ? <span className="muted">—</span> : null}
                          </span>
                        )}
                      </td>
                    </tr>
                    {expanded ? (
                      <tr className="branch-explain-row">
                        <td colSpan={4}>
                          <div className="branch-explain">
                            <p className="branch-explain-title">
                              「{branch.name}」本地与远端各有对方没有的提交。yichuan 不替你决定怎么处理，三条出路：
                            </p>
                            <ul>
                              <li>
                                <strong>merge</strong>：把远端合并进本地，保留双方历史；可能产生合并提交。
                              </li>
                              <li>
                                <strong>rebase</strong>：把本地提交重放到远端之上，历史线性；会改写本地提交 SHA。
                              </li>
                              <li>
                                <strong>force</strong>：以本地为准强制覆盖远端；会丢掉远端上你还没合并的提交。
                              </li>
                            </ul>
                            <p className="muted">以上操作都在你自己的 git 里完成，完成后回来重新探测即可。</p>
                          </div>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
        <p className="card-footnote">
          卡片徽标只统计当前分支；这里按分支列出。仅本地分支没有远端对应，显示「仅本地」，不计算领先数。
        </p>
        <p className="card-footnote">
          当前分支的「拉」= fetch + merge（等价 git pull）；其它分支的「拉」只更新远端跟踪 ref（等价 git fetch）。
        </p>
      </section>

      <TransportPanel object={object} />

      <TaskTimeline object={object} tasks={objectTasks.slice(0, 10)} now={now} />

      {removeOpen ? (
        <RemoveObjectDialog
          object={object}
          onClose={() => setRemoveOpen(false)}
          onRemoved={() => {
            setRemoveOpen(false)
            app.setView({ kind: 'objects' })
            void app.reload()
          }}
        />
      ) : null}
      {activeTaskIds.size > 0 ? (
        <p className="detail-footnote">该对象有 {activeTaskIds.size} 个任务在飞，状态徽标显示「同步中」。</p>
      ) : null}
    </section>
  )
}

function sortBranches(branches: BranchStatus[]): BranchStatus[] {
  return branches.slice().sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
    if (a.remoteOnly !== b.remoteOnly) return a.remoteOnly ? 1 : -1
    return a.name.localeCompare(b.name)
  })
}

// ---------------------------------------------------------------------------
// publish directory
// ---------------------------------------------------------------------------

function PublishDirDetail({ object, onClose }: { object: ObjectView; onClose?: () => void }) {
  const app = useApp()
  const now = useNow(30_000)
  const [publishOpen, setPublishOpen] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)

  const objectTasks = useMemo(
    () =>
      app.snapshot.tasks
        .filter((task) => task.objectId === object.id)
        .sort((a, b) => b.createdAt - a.createdAt),
    [app.snapshot.tasks, object.id]
  )

  const lastPublish = objectTasks.find((task) => task.kind === 'snapshot' && task.state === 'done') ?? null
  const target = object.target
  const targetText = target
    ? `${target.url} · 分支 ${target.ref.replace(/^refs\/heads\//, '')}`
    : '未关联发布远端'

  const initLocalGit = (): void => {
    void app.run('初始化 git 仓库', () => api.initLocalGit(object.id)).then((updated) => {
      if (!updated) return
      app.toast(`「${updated.name}」已初始化为本地 git 仓库。`)
      void app.reload()
    })
  }

  return (
    <section className="screen">
      <header className="screen-header detail-header">
        <div className="detail-title-block">
          <div className="detail-title-row">
            <span className="detail-kind-icon detail-kind-icon--dir">
              <ObjectIcon kind="dir" size={18} />
            </span>
            <h1 className="screen-title">{object.name}</h1>
            <Badge tone={object.badge} title={badgeTitle(object)}>{badgeLabel(object)}</Badge>
          </div>
          <p className="screen-subtitle">
            <span className="mono">{object.path}</span>
          </p>
          <p className="screen-subtitle">
            <span>目标：{targetText}</span>
            <span className="dot">·</span>
            <span>
              上次发布：
              {lastPublish
                ? `${formatRelativeTime(lastPublish.finishedAt ?? lastPublish.createdAt, now)}${
                    lastPublish.targetSha ? ` · ${lastPublish.targetSha.slice(0, 7)}` : ''
                  }`
                : '从未'}
            </span>
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" onClick={() => setRemoveOpen(true)}>
            移除
          </button>
          <button
            type="button"
            className="btn"
            onClick={initLocalGit}
            disabled={app.busy.has('初始化 git 仓库')}
            title="在这个目录里执行 git init"
          >
            {app.busy.has('初始化 git 仓库') ? '初始化中…' : '本地初始化 git'}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => setPublishOpen(true)}>
            发布…
          </button>
          {onClose ? (
            <button type="button" className="icon-btn detail-close" title="关闭详情（Esc）" aria-label="关闭详情" onClick={onClose}>
              ×
            </button>
          ) : null}
        </div>
      </header>

      <section className="card">
        <header className="card-head">
          <h2>{target ? '关于发布' : '普通目录'}</h2>
        </header>
        {target ? (
          <p className="muted">
            这个目录会被整体覆盖到目标分支。覆盖式发布会删除目标分支上快照之外的文件；追加式发布只叠加快照里的文件。
            目录没有历史，也没有「有变更」标记——是否发布由你判断。
          </p>
        ) : (
          <p className="muted">
            这个目录还不是 git 仓库，也还没有配置发布目标。两条路都在这个详情里：
            点「本地初始化 git」在当前目录执行 git init；或者点「发布…」，在对话框里选择已有的 GitHub 仓库，
            或直接创建一个新的空仓库并把此目录作为首次提交发布上去。
          </p>
        )}
      </section>

      <TransportPanel object={object} />

      <TaskTimeline object={object} tasks={objectTasks.slice(0, 10)} now={now} />

      {publishOpen ? <PublishDialog object={object} onClose={() => setPublishOpen(false)} /> : null}
      {removeOpen ? (
        <RemoveObjectDialog
          object={object}
          onClose={() => setRemoveOpen(false)}
          onRemoved={() => {
            setRemoveOpen(false)
            app.setView({ kind: 'objects' })
            void app.reload()
          }}
        />
      ) : null}
    </section>
  )
}

// ---------------------------------------------------------------------------
// shared pieces
// ---------------------------------------------------------------------------

function TaskTimeline({ object, tasks, now }: { object: ObjectView; tasks: TaskRecord[]; now: number }) {
  return (
    <section className="card">
      <header className="card-head">
        <h2>任务时间线</h2>
        <span className="card-hint">最近 {tasks.length} 条</span>
      </header>
      {tasks.length === 0 ? (
        <p className="muted">该对象还没有任务。{object.kind === 'repo' ? '点「同步」或分支上的「推 / 拉」开始。' : '点「发布…」开始。'}</p>
      ) : (
        <ul className="timeline">
          {tasks.map((task) => (
            <li key={task.id} className="timeline-item">
              <span className="timeline-time">{formatTime(task.createdAt)}</span>
              <span className="timeline-action">{taskActionLabel(task)}</span>
              <span
                className={`timeline-result${
                  task.state === 'done' ? ' timeline-result--ok' : task.state === 'failed' || task.state === 'invalid' ? ' timeline-result--bad' : ''
                }`}
              >
                {taskResultLabel(task, now) || `${task.state === 'done' ? '✓' : '…'} ${formatDuration(taskDuration(task, now))}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function formatTime(at: number): string {
  const date = new Date(at)
  const today = new Date()
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  if (sameDay) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
  return formatDateTime(at).slice(5)
}

function RemoveObjectDialog({
  object,
  onClose,
  onRemoved
}: {
  object: ObjectView
  onClose: () => void
  onRemoved: () => void
}) {
  const app = useApp()

  const remove = async (): Promise<void> => {
    const done = await app.run('移除对象', async () => {
      await api.removeObject(object.id)
      return true
    })
    if (done) {
      app.toast(`已从索引移除「${object.name}」，磁盘上的目录未改动。`)
      onRemoved()
    }
  }

  return (
    <Dialog
      title={`移除「${object.name}」`}
      subtitle="只从 Yichuan 的索引里移除，不会动磁盘上的目录，也不会动远端。"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          <button type="button" className="btn btn-danger" onClick={() => void remove()}>
            移除管理
          </button>
        </>
      }
    >
      <p className="muted">之后可以重新添加。已经创建的远端分支与仓库不受影响。</p>
    </Dialog>
  )
}

/** D74: per-repo transport, either inherit the global default or pin one. */
function TransportPanel({ object }: { object: ObjectView }) {
  const app = useApp()
  const own = object.transport !== undefined && object.transport !== 'inherit' ? object.transport : null
  const [independent, setIndependent] = useState(own !== null)
  const [mode, setMode] = useState<'relay' | 'git'>(own === 'git' ? 'git' : 'relay')

  const remotes = object.remotes ?? []
  const githubRemotes = remotes.filter((remote) => remote.githubFullName !== null)
  const nonGithubRemotes = remotes.filter((remote) => remote.githubFullName === null)
  const hasGithubRoute = object.kind !== 'repo' || object.remote !== null || githubRemotes.length > 0

  const save = (transport: 'inherit' | 'relay' | 'git'): void => {
    void app.run('保存传输路径', async () => {
      await api.setObjectTransport(object.id, transport)
      await app.reload()
      app.toast('传输路径已保存。')
      return true
    })
  }

  return (
    <section className="card">
      <header className="card-head">
        <h2>传输路径</h2>
        <span className="card-hint">{independent ? '独立设置' : '默认（OneDrive + 替身）'}</span>
      </header>
      <div className="field">
        <select
          className="input"
          value={independent ? 'independent' : 'inherit'}
          onChange={(event) => {
            const next = event.target.value === 'inherit'
            setIndependent(!next)
            save(next ? 'inherit' : mode)
          }}
        >
          <option value="inherit">默认：OneDrive + 替身</option>
          <option value="independent">代码库独立设置</option>
        </select>
      </div>
      {independent ? (
        <div className="radio-stack">
          <label className="switch-row">
            <input
              type="radio"
              name={`transport-${object.id}`}
              checked={mode === 'relay'}
              onChange={() => {
                setMode('relay')
                save('relay')
              }}
            />
            <span>使用 OneDrive 中转，替身操作</span>
          </label>
          <label className="switch-row">
            <input
              type="radio"
              name={`transport-${object.id}`}
              checked={mode === 'git'}
              onChange={() => {
                setMode('git')
                save('git')
              }}
            />
            <span>使用 git 直接操作</span>
          </label>
        </div>
      ) : null}
      {object.kind === 'repo' && hasGithubRoute && nonGithubRemotes.length > 0 ? (
        <p className="form-error">
          该仓库包含非 GitHub 远端（{nonGithubRemotes.map((remote) => remote.name).join('、')}
          ）：这些远端始终走 git 直连，只有 GitHub 远端会使用上面的传输设置。
        </p>
      ) : null}
      {object.kind === 'repo' && !hasGithubRoute ? (
        <p className="form-error">该仓库没有 GitHub 远端：无论选择哪种传输路径，实际都会退回 git 直连。</p>
      ) : null}
    </section>
  )
}