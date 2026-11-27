/**
 * Screen 4 — 任务中心 (GUI.md §5).
 *
 * Three groups: 进行中 / 已完成 / 失败. Grouping is derived from the task state
 * machine; "已完成" is capped by the service at 999 records (D59).
 */

import { useMemo } from 'react'
import type { TaskRecord } from '../../core/types'
import { api } from '../api'
import { formatRelativeTime, isActiveTask } from '../format'
import { useApp } from '../state'
import { useNow } from '../useNow'
import { TaskRow } from '../components/TaskRow'

function isFailed(task: TaskRecord): boolean {
  return task.state === 'failed' || task.state === 'invalid'
}

export function TaskCenterScreen() {
  const app = useApp()
  const now = useNow(1000)
  const { tasks } = app.snapshot

  const groups = useMemo(() => {
    const sorted = tasks.slice().sort((a, b) => b.createdAt - a.createdAt)
    return {
      active: sorted.filter(isActiveTask),
      drafts: sorted.filter((task) => task.state === 'draft' && task.dispatchedAt === null),
      done: sorted.filter((task) => task.state === 'done'),
      failed: sorted.filter(isFailed),
      skipped: sorted.filter((task) => task.state === 'skipped'),
      cancelled: sorted.filter((task) => task.state === 'cancelled')
    }
  }, [tasks])

  const cancelDrafts = (): void => {
    void app.run('取消所有草稿', () => api.cancelDraftTasks()).then((cancelled) => {
      if (cancelled) {
        app.toast(cancelled.length > 0 ? `已取消 ${cancelled.length} 个草稿任务。` : '没有可取消的草稿任务。')
        void app.reload()
      }
    })
  }

  const refresh = (): void => {
    void app.run('刷新任务状态', () => api.refresh()).then((result) => {
      if (result !== undefined) {
        app.toast('任务状态已刷新')
        void app.reload()
      }
    })
  }

  return (
    <section className="screen">
      <header className="screen-header">
        <div>
          <h1 className="screen-title">任务中心</h1>
          <p className="screen-subtitle">
            草稿任务尚未开始执行，可以取消；一旦开始执行或派发就不可撤回。失败后可以重发，重发不会产生重复提交。
          </p>
        </div>
        <div className="header-actions">
          <span className="header-meta">上次刷新：{formatRelativeTime(app.snapshot.lastRefreshAt, now)}</span>
          <button
            type="button"
            className="btn"
            onClick={cancelDrafts}
            disabled={groups.drafts.length === 0 || app.busy.has('取消所有草稿')}
          >
            {app.busy.has('取消所有草稿') ? '取消中…' : `取消所有草稿${groups.drafts.length > 0 ? `（${groups.drafts.length}）` : ''}`}
          </button>
          <button type="button" className="btn" onClick={refresh} disabled={app.busy.has('刷新任务状态')}>
            {app.busy.has('刷新任务状态') ? '刷新中…' : '刷新'}
          </button>
        </div>
      </header>

      {tasks.length === 0 ? (
        <div className="empty-inline empty-inline--large">
          <p>还没有任务。</p>
          <p className="muted">在对象详情页点「同步」「拉」「推」或「发布」后，任务会出现在这里。</p>
        </div>
      ) : (
        <div className="task-groups">
          <TaskGroup
            title="进行中"
            count={groups.active.length}
            tasks={groups.active}
            now={now}
            emptyText="没有进行中的任务。"
          />
          <TaskGroup
            title="已完成"
            count={groups.done.length}
            tasks={groups.done}
            now={now}
            emptyText="还没有已完成的任务。"
          />
          <TaskGroup
            title="失败"
            count={groups.failed.length}
            tasks={groups.failed}
            now={now}
            emptyText="没有需要处理的失败任务。"
          />
          <TaskGroup
            title="已跳过"
            count={groups.skipped.length}
            tasks={groups.skipped}
            now={now}
            emptyText="没有被跳过的批量项。"
          />
          <TaskGroup
            title="已取消"
            count={groups.cancelled.length}
            tasks={groups.cancelled}
            now={now}
            emptyText="没有已取消的草稿任务。"
          />
        </div>
      )}
    </section>
  )
}

function TaskGroup({
  title,
  count,
  tasks,
  now,
  emptyText
}: {
  title: string
  count: number
  tasks: TaskRecord[]
  now: number
  emptyText: string
}) {
  return (
    <section className="task-group">
      <header className="task-group-head">
        <h2>
          {title} <span className="task-group-count">{count}</span>
        </h2>
      </header>
      {tasks.length === 0 ? (
        <p className="task-group-empty">{emptyText}</p>
      ) : (
        <div className="task-list">
          {tasks.map((task) => (
            <TaskRow key={task.id} task={task} now={now} />
          ))}
        </div>
      )}
    </section>
  )
}
