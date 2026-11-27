/**
 * "扫描工作目录" dialog (F13 / GUI.md §2.3, D86).
 *
 * The service lists **all first-level subdirectories** of the workspace and
 * classifies each as a git repo, publish directory or plain directory. New
 * candidates are selected by default, so one click adds every current
 * subdirectory to the local library; the user can still untick individual
 * entries before adding.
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

const KIND_LABELS: Record<ScanCandidate['kind'], string> = {
  repo: 'git 仓库',
  publish: '发布目录',
  plain: '普通目录'
}

export function ScanDialog({ onClose }: ScanDialogProps) {
  const app = useApp()
  const [candidates, setCandidates] = useState<ScanCandidate[] | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [loadError, setLoadError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)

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
    setAdding(true)
    const result = await app.run('添加本地库', () => api.addDropped([...selected]))
    setAdding(false)
    if (!result) return
    const parts: string[] = []
    if (result.added.length > 0) parts.push(`新增 ${result.added.length} 个`)
    if (result.duplicates.length > 0) parts.push(`重复 ${result.duplicates.length} 个`)
    if (result.failed.length > 0) parts.push(`失败 ${result.failed.length} 个`)
    app.toast(parts.length > 0 ? `已扫描添加：${parts.join('，')}` : '没有可添加的目录。')
    void app.reload()
    if (result.added.length > 0 || result.duplicates.length > 0) onClose()
    else if (result.failed.length > 0) {
      setLoadError(result.failed.map((item) => `${item.path}：${item.message}`).join('\n'))
    }
  }

  const newCount = candidates?.filter((item) => !item.alreadyKnown && item.skippedReason === null).length ?? 0

  return (
    <Dialog
      title="扫描工作目录"
      subtitle={`范围：${app.snapshot.workspace.root ?? '未设置工作目录'} 的一级子目录；默认全部添加`}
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
            disabled={adding || !candidates || selected.size === 0}
            onClick={() => void register()}
          >
            {adding ? '添加中…' : `全部添加（${selected.size}）`}
          </button>
        </>
      }
    >
      {candidates === null ? (
        <p className="muted">正在扫描…</p>
      ) : candidates.length === 0 ? (
        <div className="empty-inline">
          <p>没有发现一级子目录。</p>
          <p className="muted">工作目录不存在、没有子目录，或尚未设置工作目录。</p>
          <button type="button" className="btn btn-sm" onClick={app.openSettings}>
            前往设置配置工作目录
          </button>
        </div>
      ) : (
        <>
          {newCount === 0 ? <p className="muted">所有一级子目录都已在本地库中。</p> : null}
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
                        {KIND_LABELS[candidate.kind]}
                        {candidate.kind === 'repo' && candidate.remote
                          ? ` · ${candidate.remote.owner}/${candidate.remote.repo}`
                          : ''}
                        {candidate.kind === 'repo' && candidate.currentBranch
                          ? ` · 当前分支 ${candidate.currentBranch}`
                          : ''}
                      </span>
                    </span>
                  </label>
                  {candidate.alreadyKnown ? <StateChip tone="muted">已在管理</StateChip> : null}
                  {candidate.skippedReason ? (
                    <StateChip tone="warn">跳过：{candidate.skippedReason}</StateChip>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </>
      )}
      {loadError ? <p className="form-error">{loadError}</p> : null}
    </Dialog>
  )
}
