/**
 * Global error banner (GUI.md §7: the APP does not pre-check configuration —
 * the failure itself points at the settings section it came from).
 *
 * The banner offers exactly one primary next step derived from the
 * `ErrorAction` that the service attached to the failure, plus "重试" when the
 * failing operation can be replayed, plus the diagnostic detail on demand.
 */

import { ERROR_ACTION_LABELS, ERROR_CLASS_LABELS } from '../../shared/labels'
import { api } from '../api'
import { useApp } from '../state'

export function ErrorBanner() {
  const app = useApp()
  const ui = app.error
  if (!ui) return null
  const { error } = ui

  const goSettings = (): void => {
    app.dismissError()
    app.openSettings()
  }
  const goObjectOrDefault = (): void => {
    app.dismissError()
    if (ui.objectId) app.openObject(ui.objectId)
    else app.openSettings()
  }

  let primaryLabel = ''
  let primaryAction: (() => void) | null = null
  switch (error.action) {
    case 'open_settings':
    case 'reauthorize':
    case 'upgrade_relay':
    case 'clear_quota':
    case 'fix_workspace':
      primaryLabel = error.action === 'reauthorize' ? '前往设置重新授权' : '前往设置'
      primaryAction = goSettings
      break
    case 'pull_first':
      primaryLabel = ui.objectId ? '查看对象' : '前往设置'
      primaryAction = goObjectOrDefault
      break
    case 'check_target':
    case 'fix_local_repo':
      primaryLabel = ui.objectId ? '查看对象' : '前往设置'
      primaryAction = goObjectOrDefault
      break
    case 'export_logs':      primaryLabel = '导出日志'
      primaryAction = () => {
        void app.run('导出日志', () => api.exportLogs()).then((result) => {
          if (result) {
            app.dismissError()
            app.toast(`日志已导出到 ${result.path}`)
          }
        })
      }
      break
    case 'retry':
      if (ui.retry) {
        primaryLabel = '重试'
        primaryAction = () => {
          app.dismissError()
          ui.retry?.()
        }
      }
      break
    default:
      break
  }

  return (
    <div className={`error-banner error-banner--${error.errorClass}`} role="alert">
      <div className="error-banner-main">
        <div className="error-banner-title">
          <span className="error-banner-class">{ERROR_CLASS_LABELS[error.errorClass]}</span>
          <span className="error-banner-message">{error.message}</span>
        </div>
        {error.detail ? (
          <details className="error-banner-detail">
            <summary>技术细节</summary>
            <pre>{error.detail}</pre>
          </details>
        ) : null}
        {error.action !== 'none' ? (
          <div className="error-banner-hint">
            下一步：{ERROR_ACTION_LABELS[error.action]}
          </div>
        ) : null}
      </div>
      <div className="error-banner-actions">
        {primaryAction ? (
          <button type="button" className="btn btn-sm btn-primary" onClick={primaryAction}>
            {primaryLabel}
          </button>
        ) : null}
        {ui.retry && error.action !== 'retry' ? (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              app.dismissError()
              ui.retry?.()
            }}
          >
            重试
          </button>
        ) : null}
        <button type="button" className="icon-btn" aria-label="关闭错误提示" onClick={app.dismissError}>
          ×
        </button>
      </div>
    </div>
  )
}
