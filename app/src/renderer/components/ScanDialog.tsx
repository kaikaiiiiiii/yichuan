/**
 * "扫描工作目录" dialog (F13 / GUI.md §2.3):
 * the service walks the workspace (prunes at `.git`, D34) and the user ticks the
 * candidates to register. Nothing is added without an explicit tick.
 */

import { useEffect, useState } from 'react'
import type { ScanCandidate } from '../../core/types'
import { api } from '../api'
import { useApp } from '../state'
import { Dialog } from './Dialog'
import { StateChip } from './Badge'

export interface ScanDialogProps {
  onClose: () => void
}

export function ScanDialog({ onClose }: ScanDialogProps) {
  const app = useApp()
  const [candidates, setCandidates] = useState<ScanCandidate[] | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [loadError, setLoadError] = useState<string | null>(null)
  const [registering, setRegistering] = useState(false)

  useEffect(() => {
    void app
      .run('扫描工作目录', () => api.scanWorkspace())
      .then((result) => {
        setCandidates(result ?? [])
        if (result) {
          setSelected(
            new Set(
              result
                .filter((item) => item.skippedReason === null && !item.alreadyKnown)
                .map((item) => item.path)
            )
          )
        }
      })
    // Only on mount: the dialog is deliberately a one-shot snapshot.
  }, [])

  const toggle = (path: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const register = async (): Promise<void> => {
    if (!candidates || selected.size === 0) {
      setLoadError('请至少勾选一个候选目录。')
      return
    }
    setRegistering(true)
    let added = 0
    try {
      for (const candidate of candidates) {
        if (!selected.has(candidate.path)) continue
        await app.run('登记仓库', () => api.addRepo({ path: candidate.path }))
        added += 1
      }
    } finally {
      setRegistering(false)
    }
    if (added > 0) {
      app.toast(`已登记 ${added} 个仓库`)
      void app.reload()
      onClose()
    }
  }

  return (
    <Dialog
      title="扫描工作目录"
      subtitle={`范围：${app.snapshot.workspace.root ?? '未设置工作目录'}`}
      onClose={onClose}
      wide
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={registering || !candidates || selected.size === 0}
            onClick={() => void register()}
          >
            {registering ? '登记中…' : `登记选中（${selected.size}）`}
          </button>
        </>
      }
    >
      {candidates === null ? (
        <p className="muted">正在扫描…</p>
      ) : candidates.length === 0 ? (
        <div className="empty-inline">
          <p>没有发现候选仓库。</p>
          <p className="muted">工作目录下没有含 .git 的目录，或尚未设置工作目录。</p>
          <button type="button" className="btn btn-sm" onClick={app.openSettings}>
            前往设置配置工作目录
          </button>
        </div>
      ) : (
        <ul className="scan-list">
          {candidates.map((candidate) => {
            const disabled = candidate.alreadyKnown || candidate.skippedReason !== null
            return (
              <li key={candidate.path} className={`scan-item${disabled ? ' is-disabled' : ''}`}>
                <label className="scan-item-main">
                  <input
                    type="checkbox"
                    checked={selected.has(candidate.path) && !disabled}
                    disabled={disabled}
                    onChange={() => toggle(candidate.path)}
                  />
                  <span className="scan-item-text">
                    <span className="scan-item-name">{candidate.name}</span>
                    <span className="scan-item-path">{candidate.path}</span>
                    <span className="scan-item-meta">
                      {candidate.remote ? `${candidate.remote.owner}/${candidate.remote.repo}` : '无远端'}
                      {candidate.currentBranch ? ` · 当前分支 ${candidate.currentBranch}` : ''}
                    </span>
                  </span>
                </label>
                {candidate.alreadyKnown ? <StateChip tone="muted">已在管理</StateChip> : null}
                {candidate.skippedReason ? <StateChip tone="warn">跳过：{candidate.skippedReason}</StateChip> : null}
              </li>
            )
          })}
        </ul>
      )}
      {loadError ? <p className="form-error">{loadError}</p> : null}
    </Dialog>
  )
}
