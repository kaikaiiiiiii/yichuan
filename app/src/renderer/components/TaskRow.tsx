/**
 * One row of the task center (GUI.md §5).
 *
 * Shows the task identity, type, object, branch, phase progress and elapsed
 * time; a failed task additionally shows its error class and **one** action
 * derived from FUNCTIONS.md's "失败时" column. There is no cancel button (D44) —
 * only 重发, with the explicit "重发不会产生重复提交" note.
 */

import { useState, type MouseEvent } from 'react'
import type { TaskPhase, TaskRecord, TaskState } from '../../core/types'
import {
  ERROR_ACTION_LABELS,
  ERROR_CLASS_LABELS,
  TASK_KIND_LABELS,
  TASK_PHASE_LABELS,
  TASK_STATE_LABELS
} from '../../shared/labels'
import { branchName, formatDateTime, formatDuration, formatRelativeTime, isActiveTask, shortTaskId, taskDuration } from '../format'
import { api, openExternal } from '../api'
import { useApp } from '../state'

const PHASE_ORDER: readonly TaskPhase[] = [
  'prepare',
  'upload',
  'dispatch',
  'queued',
  'running',
  'download',
  'apply',
  'cleanup'
]

function phaseIndex(phase: TaskPhase): number {
  const index = PHASE_ORDER.indexOf(phase)
  return index < 0 ? 0 : index
}

function stateTone(state: TaskState): 'active' | 'done' | 'failed' | 'invalid' | 'skipped' | 'cancelled' {
  if (state === 'done') return 'done'
  if (state === 'failed') return 'failed'
  if (state === 'invalid') return 'invalid'
  if (state === 'skipped') return 'skipped'
  if (state === 'cancelled') return 'cancelled'
  return 'active'
}

export function TaskRow({ task, now }: { task: TaskRecord; now: number }) {
  const app = useApp()
  const [expanded, setExpanded] = useState(false)
  const tone = stateTone(task.state)
  const elapsed = taskDuration(task, now)
  const active = isActiveTask(task)
  const phase = active ? phaseIndex(task.phase) : PHASE_ORDER.length
  const phaseLabel = active ? TASK_PHASE_LABELS[task.phase] : TASK_STATE_LABELS[task.state]
  const hasError = task.error !== null && (task.state === 'failed' || task.state === 'invalid')
  const errorAction = task.error && task.error.action !== 'none' ? task.error.action : null
  const canRetry = task.state === 'failed' || task.state === 'invalid' || task.state === 'done'
  const canCancel = task.state === 'draft' && task.dispatchedAt === null
  const cancel = (): void => {
    void app.run('取消草稿任务', () => api.cancelTask(task.id)).then((next) => {
      if (next) {
        app.toast('草稿任务已取消。')
        void app.reload()
      }
    })
  }
  const retry = (): void => {
    void app.run('重发任务', () => api.retryTask(task.id)).then((next) => {
      if (next) {
        app.toast('已重发。重发不会产生重复提交。')
        void app.reload()
      }
    })
  }

  const runErrorAction = (): void => {
    if (!errorAction) return
    const objectId = task.objectId
    switch (errorAction) {
      case 'retry':
        retry()
        return
      case 'pull_first':
        if (objectId) {
          void app.run('同步对象', () => api.syncObject(objectId)).then(() => void app.reload())
        } else {
          app.openSettings()
        }
        return
      case 'reauthorize':
      case 'open_settings':
      case 'deploy_relay':
      case 'clear_quota':
      case 'fix_workspace':
        app.openSettings()
        return
      case 'check_target':
      case 'fix_local_repo':
        if (objectId) app.openObject(objectId)
        else app.openSettings()
        return
      case 'export_logs':
        void app.run('导出日志', () => api.exportLogs()).then((result) => {
          if (result) app.toast(`日志已导出到 ${result.path}`)
        })
        return
      default:
        return
    }
  }

  const openRun = (): void => {
    if (task.runUrl) void openExternal(task.runUrl)
  }

  const toggle = (): void => setExpanded((value) => !value)
  const stop = (event: MouseEvent): void => event.stopPropagation()

  return (
    <div className={`task-row task-row--${tone}${expanded ? ' is-expanded' : ''}`}>
      <div className="task-row-main" role="button" tabIndex={0} onClick={toggle} onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          toggle()
        }
      }}>
        <span className="task-cell task-cell--id" title={task.id}>
          {shortTaskId(task.id)}
        </span>
        <span className="task-cell task-cell--kind">
          <span className={`task-kind task-kind--${task.kind}`}>{TASK_KIND_LABELS[task.kind]}</span>
          <span className="task-branch">{branchName(task.target?.ref) || '—'}</span>
        </span>
        <span className="task-cell task-cell--object" title={task.objectName}>
          {task.objectName || (task.target ? `${task.target.owner}/${task.target.repo}` : '—')}
        </span>
        <span className="task-cell task-cell--phase">
          <span className="phase-strip" aria-hidden="true">
            {PHASE_ORDER.map((item, index) => (
              <span
                key={item}
                className={`phase-seg${index < phase ? ' is-done' : ''}${index === phase ? ' is-current' : ''}`}
                title={TASK_PHASE_LABELS[item]}
              />
            ))}
          </span>
          <span className="phase-line">
            <span className="phase-label">{phaseLabel}</span>
            <span className="phase-elapsed">{elapsed !== null ? formatDuration(elapsed) : '—'}</span>
          </span>
          {task.progress.note ? <span className="phase-note">{task.progress.note}</span> : null}
        </span>
        <span className="task-cell task-cell--result">
          {tone === 'done' ? (
            <span className="task-result task-result--ok">✓ {formatDuration(elapsed)}</span>
          ) : null}
          {tone === 'failed' || tone === 'invalid' ? (
            <span className="task-result-block">
              <span className="task-result task-result--bad">
                ✗ {task.error ? ERROR_CLASS_LABELS[task.error.class] : TASK_STATE_LABELS[task.state]}
              </span>
              {errorAction ? (
                <button type="button" className="btn btn-xs" onClick={(event) => { stop(event); runErrorAction() }}>
                  {ERROR_ACTION_LABELS[errorAction]}
                </button>
              ) : null}
            </span>
          ) : null}
          {tone === 'active' ? (
            <span className="task-result-block">
              <span className="task-result task-result--muted">{TASK_STATE_LABELS[task.state]}</span>
              {canCancel ? (
                <button type="button" className="btn btn-xs" onClick={(event) => { stop(event); cancel() }}>
                  取消
                </button>
              ) : null}
            </span>
          ) : null}
          {tone === 'skipped' ? <span className="task-result task-result--skipped">↷ 已跳过</span> : null}
          {tone === 'cancelled' ? <span className="task-result task-result--muted">⊘ 已取消</span> : null}
        </span>
        <span className={`task-chevron${expanded ? ' is-open' : ''}`} aria-hidden="true">
          ›
        </span>
      </div>

      {expanded ? (
        <div className="task-detail">
          <dl className="task-facts">
            <div>
              <dt>任务标识</dt>
              <dd className="mono">{task.id}</dd>
            </div>
            <div>
              <dt>类型</dt>
              <dd>
                {TASK_KIND_LABELS[task.kind]}
                {task.options.mode ? ` · ${task.options.mode === 'mirror' ? '覆盖' : '追加'}` : ''}
              </dd>
            </div>
            <div>
              <dt>目标</dt>
              <dd>
                {task.target ? `${task.target.owner}/${task.target.repo} · ${branchName(task.target.ref)}` : '—'}
              </dd>
            </div>
            <div>
              <dt>创建</dt>
              <dd>{formatDateTime(task.createdAt)}</dd>
            </div>
            <div>
              <dt>状态</dt>
              <dd>
                {active ? `${TASK_STATE_LABELS[task.state]} · ${TASK_PHASE_LABELS[task.phase]}` : TASK_STATE_LABELS[task.state]}
              </dd>
            </div>
            <div>
              <dt>耗时</dt>
              <dd>{formatDuration(elapsed)}</dd>
            </div>
            <div>
              <dt>尝试次数</dt>
              <dd>{task.attempts}</dd>
            </div>
            <div>
              <dt>上次检查</dt>
              <dd>{formatRelativeTime(task.lastCheckedAt, now)}</dd>
            </div>
            {task.package ? (
              <div>
                <dt>任务包</dt>
                <dd>{task.package.size ? `${(task.package.size / 1024 / 1024).toFixed(1)} MB` : '已上传'}</dd>
              </div>
            ) : null}
          </dl>

          {task.error ? (
            <div className="task-error">
              <div className="task-error-head">
                <span>{ERROR_CLASS_LABELS[task.error.class]}</span>
                <span className="muted">{task.error.message}</span>
              </div>
              {task.error.detail ? <pre className="task-error-detail">{task.error.detail}</pre> : null}
            </div>
          ) : null}

          <div className="task-actions">
            {canRetry ? (
              <span className="task-action-group">
                <button type="button" className="btn btn-sm" onClick={retry}>
                  重发
                </button>
                <span className="task-action-note">重发不会产生重复提交</span>
              </span>
            ) : null}
            {task.runUrl ? (
              <button type="button" className="btn btn-sm" onClick={openRun}>
                查看 run ↗
              </button>
            ) : null}
            {isActiveTask(task) ? (
              <span className="task-action-note">
                {canCancel ? '草稿尚未开始执行，可以取消。' : '任务一旦派发就不可撤回，只能等待或忽略。'}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
