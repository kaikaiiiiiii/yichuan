/**
 * "添加对象" dialog (GUI.md §2.4): type first (D18 显式选择), then the fields.
 *
 *  - git 仓库: local path (picked or typed), remote is detected by the service;
 *    "从远端克隆" is offered as an alternative entry.
 *  - 发布目录: local path + target owner/repo + branch, with the destructive
 *    note shown **while adding**, not only at publish time.
 */

import { useState } from 'react'
import type { ObjectKind } from '../../core/types'
import { api } from '../api'
import { useApp } from '../state'
import { Dialog } from './Dialog'
import { ObjectIcon } from './ObjectIcon'
import { CloneDialog } from './CloneDialog'

export interface AddObjectDialogProps {
  onClose: () => void
  onAdded: (id: string | null) => void
}

export function AddObjectDialog({ onClose, onAdded }: AddObjectDialogProps) {
  const app = useApp()
  const [kind, setKind] = useState<ObjectKind | null>(null)
  const [path, setPath] = useState('')
  const [owner, setOwner] = useState('')
  const [repo, setRepo] = useState('')
  const [ref, setRef] = useState('gh-pages')
  const [formError, setFormError] = useState<string | null>(null)
  const [cloneOpen, setCloneOpen] = useState(false)

  const pick = async (): Promise<void> => {
    const picked = await api.pickDirectory({ title: '选择目录', defaultPath: app.snapshot.workspace.root ?? undefined })
    if (picked) setPath(picked)
  }

  const submitRepo = async (): Promise<void> => {
    if (!path.trim()) {
      setFormError('请选择或输入本地仓库路径。')
      return
    }
    const record = await app.run('添加仓库', () => api.addRepo({ path: path.trim() }))
    if (record) {
      app.toast(`已添加仓库「${record.name}」`)
      onAdded(record.id)
    }
  }

  const submitDir = async (): Promise<void> => {
    if (!path.trim()) {
      setFormError('请选择或输入发布目录路径。')
      return
    }
    if (!owner.trim() || !repo.trim()) {
      setFormError('请填写目标仓库的 owner 与仓库名。')
      return
    }
    if (!ref.trim()) {
      setFormError('请填写目标分支。')
      return
    }
    const record = await app.run('添加发布目录', () =>
      api.addDir({ path: path.trim(), owner: owner.trim(), repo: repo.trim(), ref: ref.trim() })
    )
    if (record) {
      app.toast(`已添加发布目录「${record.name}」`)
      onAdded(record.id)
    }
  }

  if (cloneOpen) {
    return (
      <CloneDialog
        onClose={() => setCloneOpen(false)}
        onCloned={(task) => {
          onAdded(task.objectId ?? null)
        }}
      />
    )
  }

  return (
    <Dialog
      title="添加对象"
      subtitle="先选择要管理的类型。两种类型在列表里同屏混排，用图标区分。"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          {kind === 'repo' ? (
            <button type="button" className="btn btn-primary" onClick={() => void submitRepo()}>
              添加仓库
            </button>
          ) : null}
          {kind === 'dir' ? (
            <button type="button" className="btn btn-primary" onClick={() => void submitDir()}>
              添加发布目录
            </button>
          ) : null}
        </>
      }
    >
      <div className="type-choice">
        <button
          type="button"
          className={`type-card type-card--repo${kind === 'repo' ? ' is-selected' : ''}`}
          onClick={() => {
            setKind('repo')
            setFormError(null)
          }}
        >
          <span className="type-card-icon">
            <ObjectIcon kind="repo" size={20} />
          </span>
          <span className="type-card-title">git 仓库</span>
          <span className="type-card-desc">本地已有 .git 的目录，用来推拉分支</span>
        </button>
        <button
          type="button"
          className={`type-card type-card--dir${kind === 'dir' ? ' is-selected' : ''}`}
          onClick={() => {
            setKind('dir')
            setFormError(null)
          }}
        >
          <span className="type-card-icon">
            <ObjectIcon kind="dir" size={20} />
          </span>
          <span className="type-card-title">发布目录</span>
          <span className="type-card-desc">普通文件夹，整体发布到远端分支</span>
        </button>
      </div>

      {kind === 'repo' ? (
        <div className="form">
          <label className="form-label" htmlFor="add-repo-path">
            本地仓库路径
          </label>
          <div className="form-row">
            <input
              id="add-repo-path"
              className="input"
              type="text"
              value={path}
              placeholder="D:\code\my-repo"
              spellCheck={false}
              onChange={(event) => setPath(event.target.value)}
            />
            <button type="button" className="btn" onClick={() => void pick()}>
              选择…
            </button>
          </div>
          <p className="form-hint">远端地址会从本地仓库自动读取；没有远端也可以先登记，之后再配。</p>
          <button type="button" className="link-btn" onClick={() => setCloneOpen(true)}>
            本地还没有仓库？从远端克隆…
          </button>
        </div>
      ) : null}

      {kind === 'dir' ? (
        <div className="form">
          <label className="form-label" htmlFor="add-dir-path">
            本地目录路径
          </label>
          <div className="form-row">
            <input
              id="add-dir-path"
              className="input"
              type="text"
              value={path}
              placeholder="D:\blog\public"
              spellCheck={false}
              onChange={(event) => setPath(event.target.value)}
            />
            <button type="button" className="btn" onClick={() => void pick()}>
              选择…
            </button>
          </div>
          <div className="form-grid">
            <div>
              <label className="form-label" htmlFor="add-dir-owner">
                目标 owner
              </label>
              <input
                id="add-dir-owner"
                className="input"
                type="text"
                value={owner}
                placeholder="me"
                spellCheck={false}
                onChange={(event) => setOwner(event.target.value)}
              />
            </div>
            <div>
              <label className="form-label" htmlFor="add-dir-repo">
                目标仓库
              </label>
              <input
                id="add-dir-repo"
                className="input"
                type="text"
                value={repo}
                placeholder="blog"
                spellCheck={false}
                onChange={(event) => setRepo(event.target.value)}
              />
            </div>
            <div>
              <label className="form-label" htmlFor="add-dir-ref">
                目标分支
              </label>
              <input
                id="add-dir-ref"
                className="input"
                type="text"
                value={ref}
                placeholder="gh-pages"
                spellCheck={false}
                onChange={(event) => setRef(event.target.value)}
              />
            </div>
          </div>
          <p className="form-note form-note--warn">
            这个目录会被<strong>整体覆盖</strong>到目标分支。
          </p>
        </div>
      ) : null}

      {formError ? <p className="form-error">{formError}</p> : null}
    </Dialog>
  )
}
