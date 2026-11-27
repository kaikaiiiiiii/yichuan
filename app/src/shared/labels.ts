/**
 * The single Chinese vocabulary table shared by main (notifications) and the
 * renderer (all five screens). GUI.md §8 fixes the six status words; everything
 * else here mirrors types.ts enums so no screen invents its own wording.
 */

import type {
  ErrorAction,
  ErrorClass,
  RelayDeployStage,
  RelayKind,
  SyncBadge,
  TaskPhase,
  TaskState
} from '../core/types'

/** GUI.md §5 — task type names. */
export const TASK_KIND_LABELS: Record<RelayKind, string> = {
  push: '推送',
  fetch: '拉取',
  snapshot: '发布',
  export: '导出',
  doctor: '自检',
  download: '下载'
}

/** Task state as shown in the task center (DESIGN §5.1). */
export const TASK_STATE_LABELS: Record<TaskState, string> = {
  draft: '草稿',
  packing: '打包中',
  uploading: '上传中',
  uploaded: '已上传',
  dispatching: '派发中',
  dispatched: '已派发',
  in_flight: '执行中',
  finished: '已结束',
  applying: '应用中',
  done: '已完成',
  failed: '失败',
  invalid: '已失效',
  skipped: '已跳过',
  cancelled: '已取消'
}

/** GUI.md §0: every long operation shows a phase, not a spinner. */
export const TASK_PHASE_LABELS: Record<TaskPhase, string> = {
  prepare: '准备',
  upload: '上传',
  dispatch: '派发',
  queued: '排队',
  running: '执行',
  download: '回传',
  apply: '应用',
  cleanup: '清理'
}

/** D85: background relay deployment stages. */
export const RELAY_DEPLOY_STAGE_LABELS: Record<RelayDeployStage, string> = {
  prepare: '准备',
  repo: '仓库',
  template: '模板',
  secret: '密钥',
  selfcheck: '自检'
}

/** Error taxonomy (OPERATIONS.md §7 + APP classes) in user language. */
export const ERROR_CLASS_LABELS: Record<ErrorClass, string> = {
  auth: '凭据失效或无权限',
  target_not_found: '目标不存在',
  non_fast_forward: '远端已被推进（非快进）',
  package_corrupt: '任务包损坏',
  od_error: 'OneDrive 读写失败',
  unsupported_schema: '替身版本过低',
  unsupported_kind: '替身不支持该任务',
  timeout: '超时',
  internal: '内部错误',
  network: '网络错误',
  not_configured: '尚未配置',
  invalid_request: '请求无效',
  quota_exceeded: 'OneDrive 配额不足',
  ref_not_found: '分支不存在',
  diverged: '本地与远端已分叉',
  merge_conflict: '合并冲突',
  local_git: '本地 git 出错',
  unsupported: '不支持'
}

/** FUNCTIONS.md "失败时" column — the one action offered per failure. */
export const ERROR_ACTION_LABELS: Record<ErrorAction, string> = {
  none: '',
  retry: '重试',
  pull_first: '先拉取',
  reauthorize: '重新授权',
  check_target: '检查目标',
  open_settings: '打开设置',
  deploy_relay: '重新部署替身',
  clear_quota: '清理配额',
  export_logs: '导出日志',
  fix_workspace: '设置工作目录',
  fix_local_repo: '处理本地仓库'
}

/** GUI.md §8 — exactly six words. */
export const SYNC_BADGE_LABELS: Record<SyncBadge, string> = {
  equal: '一致',
  ahead: '领先',
  remote_update: '远端有更新',
  diverged: '分叉',
  unknown: '未知',
  syncing: '同步中'
}
