/**
 * "查看远程所有分支" panel (context menu on a GitHub repo card).
 *
 * Reads the branch list through the active account's PAT. Read-only: no task is
 * created, nothing is cloned.
 */

import { useEffect, useState } from 'react'
import type { RemoteBranchView } from '../../core/api'
import { api } from '../api'
import { Dialog } from './Dialog'

export interface RemoteBranchesDialogProps {
  owner: string
  repo: string
  onClose: () => void
}

export function RemoteBranchesDialog({ owner, repo, onClose }: RemoteBranchesDialogProps) {
  const [branches, setBranches] = useState<RemoteBranchView[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const list = await api.listRemoteBranches(owner, repo)
        if (!cancelled) setBranches(list)
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [owner, repo])

  return (
    <Dialog
      title={`${owner}/${repo} 的分支`}
      onClose={onClose}
      footer={
        <button type="button" className="btn" onClick={onClose}>
          关闭
        </button>
      }
    >
      {error ? <p className="inline-error">{error}</p> : null}
      {branches === null && error === null ? <p className="muted">读取中…</p> : null}
      {branches !== null && branches.length === 0 ? <p className="muted">这个仓库还没有分支。</p> : null}
      {branches !== null && branches.length > 0 ? (
        <ul className="branch-list">
          {branches.map((branch) => (
            <li key={branch.ref} className="branch-item">
              <span className="branch-name">{branch.name}</span>
              {branch.isDefault ? <span className="branch-tag">默认</span> : null}
              <span className="branch-sha">{branch.sha.slice(0, 7)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </Dialog>
  )
}
