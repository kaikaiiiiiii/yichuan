/**
 * Task notifications (GUI.md §9: "任务结束时发系统通知，这是最小化到托盘后
 * 的唯一反馈渠道").
 *
 * Only terminal transitions are announced: `done` / `failed` / `invalid`.
 * Notifications are best-effort — if Electron reports no support we stay silent
 * (a notification failure must never affect the task engine).
 */

import { Notification } from 'electron'
import type { ServiceEvent, TaskRecord } from '../core/types'
import { ERROR_CLASS_LABELS, TASK_KIND_LABELS } from '../shared/labels'

const TERMINAL_STATES = new Set<TaskRecord['state']>(['done', 'failed', 'invalid'])

export interface CreateNotifierOptions {
  /** Subscribe to service events (normally `service.subscribe`). */
  subscribe: (listener: (event: ServiceEvent) => void) => () => void
  /** Current `notifications.enabled` value (may read the snapshot). */
  isEnabled: () => boolean | Promise<boolean>
  /** Notification click: bring the app forward (task center). */
  onClick?: ((task: TaskRecord) => void) | undefined
}

export interface AppNotifier {
  dispose(): void
}

/** Compose a one-line body: 对象 · 类型 分支 · 结果. */
export function notificationBody(task: TaskRecord): string {
  const kind = TASK_KIND_LABELS[task.kind]
  const ref = task.target?.ref ? ` ${task.target.ref.replace(/^refs\/heads\//, '')}` : ''
  const object = task.objectName || (task.target ? `${task.target.owner}/${task.target.repo}` : '任务')
  if (task.state === 'done') {
    return `${object} · ${kind}${ref} · 成功`
  }
  if (task.state === 'failed') {
    const reason = task.error ? ERROR_CLASS_LABELS[task.error.class] : '失败'
    return `${object} · ${kind}${ref} · 失败：${reason}`
  }
  const reason = task.error ? ERROR_CLASS_LABELS[task.error.class] : '已失效'
  return `${object} · ${kind}${ref} · ${reason}`
}

export function createNotifier(options: CreateNotifierOptions): AppNotifier {
  // One notification per (task id, terminal state). The reconciler may emit
  // several updates for the same final state; users only need one ping.
  const announced = new Set<string>()

  const onEvent = (event: ServiceEvent): void => {
    if (event.type !== 'task-updated') return
    const task = event.task
    if (!TERMINAL_STATES.has(task.state)) return
    const key = `${task.id}:${task.state}`
    if (announced.has(key)) return
    announced.add(key)
    if (announced.size > 2000) announced.clear()

    void Promise.resolve(options.isEnabled())
      .then((enabled) => {
        if (!enabled) return
        if (!Notification.isSupported()) return
        const notification = new Notification({
          title: 'Yichuan',
          body: notificationBody(task),
          silent: false
        })
        notification.on('click', () => options.onClick?.(task))
        notification.show()
      })
      .catch(() => {
        // Best effort only: a broken notification must not break reconciliation.
      })
  }

  const unsubscribe = options.subscribe(onEvent)

  return {
    dispose(): void {
      unsubscribe()
    }
  }
}
