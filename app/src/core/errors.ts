/**
 * Error discipline.
 *
 * Every failure that reaches a user surface is a `YichuanError` carrying:
 *  - `errorClass` — the shared taxonomy (types.ts ERROR_CLASSES),
 *  - `action`     — what the user can do about it (FUNCTIONS.md "失败时"),
 *  - `detail`     — non-secret diagnostic text (never credentials).
 *
 * Error *messages* are user-facing Chinese strings, because GUI.md defines the
 * vocabulary; logs keep the class and detail.
 */

import type { ErrorAction, ErrorClass, TaskError } from './types'

/** Default suggested action per class (can be overridden at the throw site). */
export const DEFAULT_ACTION: Record<ErrorClass, ErrorAction> = {
  auth: 'reauthorize',
  target_not_found: 'check_target',
  non_fast_forward: 'pull_first',
  package_corrupt: 'retry',
  od_error: 'retry',
  unsupported_schema: 'deploy_relay',
  unsupported_kind: 'deploy_relay',
  timeout: 'retry',
  internal: 'export_logs',
  network: 'retry',
  not_configured: 'open_settings',
  invalid_request: 'none',
  quota_exceeded: 'clear_quota',
  ref_not_found: 'check_target',
  diverged: 'pull_first',
  merge_conflict: 'fix_local_repo',
  local_git: 'fix_local_repo',
  unsupported: 'none'
}

export interface YichuanErrorOptions {
  action?: ErrorAction
  detail?: string
  cause?: unknown
}

export class YichuanError extends Error {
  readonly errorClass: ErrorClass
  readonly action: ErrorAction
  readonly detail: string | undefined

  constructor(errorClass: ErrorClass, message: string, options: YichuanErrorOptions = {}) {
    super(message)
    this.name = 'YichuanError'
    this.errorClass = errorClass
    this.action = options.action ?? DEFAULT_ACTION[errorClass]
    this.detail = options.detail
    if (options.cause !== undefined) this.cause = options.cause
  }

  toTaskError(): TaskError {
    return {
      class: this.errorClass,
      message: this.message,
      action: this.action,
      ...(this.detail ? { detail: this.detail } : {})
    }
  }
}

export function isYichuanError(value: unknown): value is YichuanError {
  return value instanceof YichuanError
}

/** Coerce any thrown value into a YichuanError, preserving class when known. */
export function toYichuanError(value: unknown, fallback: ErrorClass = 'internal'): YichuanError {
  if (value instanceof YichuanError) return value
  if (value instanceof Error) {
    const detail = `${value.name}: ${value.message}`
    return new YichuanError(fallback, value.message, { detail, cause: value })
  }
  return new YichuanError(fallback, String(value), { detail: String(value) })
}

/** Network-ish failures (fetch/undici undici/cwd/git) get a retryable class. */
export function classifyNetworkError(value: unknown): YichuanError {
  if (isYichuanError(value)) return value
  const message = value instanceof Error ? value.message : String(value)
  const cause = (value as { cause?: unknown } | null)?.cause
  const code = (cause as { code?: string } | null)?.code ?? ''
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|socket hang up/i.test(message) || /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN/.test(code)) {
    return new YichuanError('network', '网络请求失败，请检查网络后重试。', {
      detail: code ? `${message} (${code})` : message,
      cause: value
    })
  }
  return toYichuanError(value)
}

/** Small helper used by configuration-dependent entry points (D57). */
export function notConfigured(what: string, section: string): YichuanError {
  return new YichuanError('not_configured', `尚未配置${what}。请到 设置 → ${section} 完成配置。`, {
    action: 'open_settings',
    detail: `missing: ${section}`
  })
}

/** Format an error for a CLI/log line without leaking detail beyond the class. */
export function describeErrorForLog(value: unknown): string {
  const err = isYichuanError(value) ? value : toYichuanError(value)
  return `${err.errorClass}: ${err.message}`
}
