/**
 * PAT entry dialog (F01 / D43).
 *
 * The default flow is a single PAT covering every permission item. Passing
 * `item` opens the advanced "补录" variant, which stores a different PAT for
 * that one row (overriding the default). The dialog explains the scope and
 * probes the token before closing. Nothing is pre-checked (D57) — opening it
 * without a configured account simply probes and reports the failure.
 */

import { useState } from 'react'
import { PERMISSION_META, type PermissionItem } from '../../core/types'
import { api } from '../api'
import { useApp } from '../state'
import { Dialog } from './Dialog'

export interface PatDialogProps {
  /** When set, the PAT is recorded for this permission item only. */
  item?: PermissionItem
  onClose: () => void
  onDone: (coveredItems: number) => void
}

export function PatDialog({ item, onClose, onDone }: PatDialogProps) {
  const app = useApp()
  const [pat, setPat] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const metas = item ? PERMISSION_META.filter((meta) => meta.item === item) : PERMISSION_META
  const itemLabel = metas[0]?.label ?? item ?? ''

  const submit = async (): Promise<void> => {
    const value = pat.trim()
    if (!value) {
      setFormError('请粘贴 GitHub PAT。')
      return
    }
    const report = await app.run('校验 PAT', () => api.submitPat(value, item))
    if (report) {
      const covered = report.states.filter((state) => state.covered).length
      app.toast(
        item
          ? `单项 PAT 已保存（${itemLabel}）。`
          : `默认 PAT 已保存，已覆盖 ${covered}/${PERMISSION_META.length} 项。`
      )
      void app.reload()
      onDone(covered)
    }
  }

  return (
    <Dialog
      title={item ? `单项补录 · ${itemLabel}` : '录入默认 PAT'}
      subtitle={
        item
          ? '这份 PAT 只用于该项，会覆盖默认 PAT；经系统凭据库加密保存，不回传界面。'
          : '默认 PAT 会用于全部权限项；经系统凭据库加密保存，不回传界面。'
      }
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()}>
            保存并检查
          </button>
        </>
      }
    >
      <div className="form">
        <label className="form-label" htmlFor="pat-input">
          GitHub Personal Access Token
        </label>
        <input
          id="pat-input"
          className="input"
          type="password"
          value={pat}
          placeholder="ghp_… 或 github_pat_…"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setPat(event.target.value)}
        />
        {item ? (
          <p className="form-hint">
            只为「{itemLabel}」保存另一份 PAT；其余权限项继续使用默认 PAT。
          </p>
        ) : (
          <p className="form-hint">
            一份 PAT 覆盖全部权限项（推荐）。个别项需要不同凭据时，可在设置 → 账号 → 权限项明细里单独补录。
          </p>
        )}
        <ul className="permission-preview">
          {metas.map((meta) => (
            <li key={meta.item}>
              <span className="permission-preview-label">
                {meta.label}
                {meta.optional ? <span className="permission-preview-optional">（可选）</span> : null}
              </span>
              <span className="permission-preview-purpose">{meta.purpose}</span>
              <span className="permission-preview-hint">{meta.githubHint}</span>
            </li>
          ))}
        </ul>
        {formError ? <p className="form-error">{formError}</p> : null}
      </div>
    </Dialog>
  )
}
