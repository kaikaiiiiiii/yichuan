/**
 * Formatting helpers for the renderer. Every user-facing time / size / duration
 * string in the app comes from here so the wording stays consistent (GUI.md §0:
 * "每个状态都带上次检查 X 前").
 */

import type { BranchStatus, ObjectView, SyncBadge, TaskRecord, TaskState } from '../core/types'
import { ERROR_CLASS_LABELS, SYNC_BADGE_LABELS, TASK_KIND_LABELS } from '../shared/labels'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** `14:23` */
export function formatTimeOfDay(at: number): string {
  const date = new Date(at)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** `2026-11-20 14:23` */
export function formatDateTime(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

/**
 * "刚刚" / "3 分钟前" / "2 小时前" / "昨天 21:03" / "2026-11-18 09:12".
 * `at === null` renders "从未" (used by 上次检查 / 上次发布).
 */
export function formatRelativeTime(at: number | null, now: number = Date.now()): string {
  if (at === null || at === undefined) return '从未'
  const delta = now - at
  if (delta < 0) return '刚刚'
  if (delta < MINUTE) return '刚刚'
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)} 分钟前`
  if (delta < DAY) return `${Math.floor(delta / HOUR)} 小时前`
  if (delta < 2 * DAY) {
    const date = new Date(at)
    return `昨天 ${pad(date.getHours())}:${pad(date.getMinutes())}`
  }
  if (delta < 7 * DAY) return `${Math.floor(delta / DAY)} 天前`
  return formatDateTime(at)
}

const BYTE_UNITS = ['B', 'K', 'M', 'G', 'T'] as const

/** `1.2G` / `820K` / `0B` — binary units, at most one decimal below 10. */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return '0B'
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  if (unit === 0) return `${Math.round(value)}B`
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10
  return `${rounded}${BYTE_UNITS[unit]}`
}

/** `12 秒` / `1 分 12 秒` / `1 小时 2 分`. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  const totalSeconds = Math.floor(ms / 1000)
  if (totalSeconds < 1) return '不足 1 秒'
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return restMinutes > 0 ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`
}

/** `refs/heads/main` → `main`; leaves other refs untouched. */
export function branchName(ref: string | null | undefined): string {
  if (!ref) return ''
  return ref.replace(/^refs\/heads\//, '').replace(/^refs\/tags\//, 'tag:')
}

/** Task identity, shortened: `145500-a3f9c1` from `20261119T145500-a3f9c1`. */
export function shortTaskId(id: string): string {
  const match = /^\d{8}T(\d{6})-([0-9a-f]{6})$/.exec(id)
  if (match && match[1] && match[2]) return `${match[1]}-${match[2]}`
  return id.length > 18 ? id.slice(0, 16) : id
}

const ACTIVE_STATES: readonly TaskState[] = [
  'draft',
  'packing',
  'uploading',
  'uploaded',
  'dispatching',
  'dispatched',
  'in_flight',
  'finished',
  'applying'
]

/** True for tasks the task center groups under 进行中 (and "N 进行中"). */
export function isActiveTask(task: TaskRecord): boolean {
  return ACTIVE_STATES.includes(task.state)
}

/** Duration of a task: until finished, or until now while still active. */
export function taskDuration(task: TaskRecord, now: number = Date.now()): number | null {
  const start = task.createdAt
  if (!start) return null
  if (task.finishedAt) return task.finishedAt - start
  if (isActiveTask(task)) return Math.max(0, now - start)
  return task.updatedAt ? task.updatedAt - start : null
}

/**
 * GUI.md §8 badge text. `ahead` needs a number: we take the current branch from
 * the last probe; other branches are listed in the detail screen.
 */
export function badgeLabel(object: ObjectView): string {
  const badge: SyncBadge = object.badge
  if (badge === 'ahead') {
    const probes = object.lastProbe?.branches ?? []
    const current = probes.find((branch) => branch.isCurrent) ?? probes.find((branch) => branch.ahead !== null)
    if (current && current.ahead !== null && current.ahead > 0) {
      return `领先 ${current.ahead}`
    }
    return SYNC_BADGE_LABELS.ahead
  }
  return SYNC_BADGE_LABELS[badge]
}

/** Explain which branch the card-level ahead count belongs to. */
export function badgeTitle(object: ObjectView): string | undefined {
  if (object.badge !== 'ahead') return undefined
  const probes = object.lastProbe?.branches ?? []
  const current = probes.find((branch) => branch.isCurrent)
  if (current && current.ahead !== null && current.ahead > 0) {
    return `当前分支 ${current.name} 领先 ${current.ahead} 个提交`
  }
  return undefined
}

/** GUI.md §8 badge for one branch row (screen 2). */
export function branchBadge(branch: BranchStatus): SyncBadge {
  if (branch.relation === 'equal') return 'equal'
  if (branch.relation === 'ahead') return 'ahead'
  if (branch.relation === 'diverged') return 'diverged'
  if (branch.relation === 'behind' || branch.hasRemoteUpdate) return 'remote_update'
  return 'unknown'
}

/** Badge text for a branch row: `领先 2` / `远端有更新` / … */
export function branchBadgeLabel(branch: BranchStatus): string {
  const badge = branchBadge(branch)
  if (badge === 'ahead') {
    return branch.ahead !== null && branch.ahead > 0 ? `领先 ${branch.ahead}` : SYNC_BADGE_LABELS.ahead
  }
  return SYNC_BADGE_LABELS[badge]
}

/** Human label for a task's kind + optional branch, e.g. `推送 main`. */export function taskActionLabel(task: TaskRecord): string {
  const kind = TASK_KIND_LABELS[task.kind]
  const branch = branchName(task.target?.ref)
  const mode = task.kind === 'snapshot' ? (task.options.mode === 'overlay' ? '追加' : '覆盖') : ''
  return [kind, branch, mode].filter((part) => part.length > 0).join(' ')
}

/** Result cell in the task list: ✓ duration / ✗ error class / state label. */
export function taskResultLabel(task: TaskRecord, now: number = Date.now()): string {
  if (task.state === 'done') {
    return `✓ ${formatDuration(taskDuration(task, now))}`
  }
  if (task.state === 'failed' || task.state === 'invalid') {
    return `✗ ${task.error ? ERROR_CLASS_LABELS[task.error.class] : '失败'}`
  }
  if (task.state === 'skipped') return '↷ 跳过'
  return ''
}

/**
 * Compact label for a remote URL (D73): strips credentials, scheme and `.git`
 * so `http://user:pw@pi.local:3000/kaikai/hide-blog.git` reads as
 * `pi.local:3000/kaikai/hide-blog`.
 */
export function remoteLabel(url: string): string {
  const raw = (url ?? '').trim()
  if (raw.length === 0) return ''
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/u.exec(raw)
  if (scp && !raw.includes('://')) return `${scp[1]}/${scp[2]}`.replace(/\.git$/u, '')
  try {
    const parsed = new URL(raw)
    return `${parsed.host}${parsed.pathname}`.replace(/\.git$/u, '').replace(/\/$/u, '')
  } catch {
    return raw.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '').replace(/\.git$/u, '')
  }
}
