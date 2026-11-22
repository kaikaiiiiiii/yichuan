/**
 * Publish dialog for a plain directory (F18–F20 / GUI.md §4).
 *
 * A directory can be added without a target; this dialog is where the target is
 * configured. If the GitHub repository does not exist yet, the normal publish
 * path creates it (private by default) and then enqueues one snapshot task.
 */

import { useState } from 'react'
import type { ObjectView } from '../../core/types'
import { api } from '../api'
import { useApp } from '../state'
import { Dialog } from './Dialog'

export interface PublishDialogProps {
  object: ObjectView
  onClose: () => void
}

export function PublishDialog({ object, onClose }: PublishDialogProps) {
  const app = useApp()
  const target = object.target
  const [mode, setMode] = useState<'mirror' | 'overlay'>('mirror')
  const [owner, setOwner] = useState(target?.owner ?? app.snapshot.github.user?.login ?? '')
  const [repo, setRepo] = useState(target?.repo ?? '')
  const [ref, setRef] = useState(target?.ref.replace(/^refs\/heads\//, '') ?? 'main')
  const [createIfMissing, setCreateIfMissing] = useState(true)
  const [isPublic, setIsPublic] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const targetText = target
    ? `${target.owner}/${target.repo} · ${target.ref.replace(/^refs\/heads\//, '')}`
    : '尚未关联目标仓库'

  const submit = async (): Promise<void> => {
    if (!target) {
      if (!owner.trim() || !repo.trim() || !ref.trim()) {
        setFormError('请填写目标 owner、仓库名和分支。')
        return
      }
    }
    const result = await app.run('创建发布任务', () =>
      api.publishDirectory(object.id, {
        ...(target
          ? {}
          : {
              owner: owner.trim(),
              repo: repo.trim(),
              ref: ref.trim(),
              createIfMissing,
              visibility: isPublic ? ('public' as const) : ('private' as const)
            }),
        mode,
        ...(target ? { createIfMissing: false } : {})
      })
    )
    if (!result) return
    app.toast(target ? '发布任务已创建。' : '目标仓库就绪，发布任务已创建。')
    void app.reload()
    app.openTaskCenter()
    onClose()
  }

  return (
    <Dialog
      title={`发布「${object.name}」`}
      subtitle={`目标：${targetText}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()}>
            发布
          </button>
        </>
      }
    >
      {target ? null : (
        <div className="form">
          <div className="form-grid">
            <div>
              <label className="form-label" htmlFor="publish-owner">
                目标 owner
              </label>
              <input
                id="publish-owner"
                className="input"
                type="text"
                value={owner}
                placeholder="me"
                spellCheck={false}
                onChange={(event) => {
                  setOwner(event.target.value)
                  setFormError(null)
                }}
              />
            </div>
            <div>
              <label className="form-label" htmlFor="publish-repo">
                目标仓库
              </label>
              <input
                id="publish-repo"
                className="input"
                type="text"
                value={repo}
                placeholder="blog"
                spellCheck={false}
                onChange={(event) => {
                  setRepo(event.target.value)
                  setFormError(null)
                }}
              />
            </div>
            <div>
              <label className="form-label" htmlFor="publish-ref">
                目标分支
              </label>
              <input
                id="publish-ref"
                className="input"
                type="text"
                value={ref}
                placeholder="main"
                spellCheck={false}
                onChange={(event) => {
                  setRef(event.target.value)
                  setFormError(null)
                }}
              />
            </div>
          </div>
          <label className="switch-row">
            <input
              type="checkbox"
              checked={createIfMissing}
              onChange={(event) => setCreateIfMissing(event.target.checked)}
            />
            <span>目标仓库不存在时创建</span>
          </label>
          {createIfMissing ? (
            <label className="switch-row">
              <input type="checkbox" checked={isPublic} onChange={(event) => setIsPublic(event.target.checked)} />
              <span>新建为公开仓库（默认私有）</span>
            </label>
          ) : null}
        </div>
      )}

      <div className="publish-modes">
        <button
          type="button"
          className={`publish-mode${mode === 'mirror' ? ' is-selected' : ''}`}
          onClick={() => setMode('mirror')}
        >
          <span className="publish-mode-head">
            <span className="publish-mode-radio" aria-hidden="true" />
            <span className="publish-mode-title">覆盖（默认）</span>
          </span>
          <span className="publish-mode-desc">会删除目标分支上快照之外的文件。</span>
        </button>
        <button
          type="button"
          className={`publish-mode${mode === 'overlay' ? ' is-selected' : ''}`}
          onClick={() => setMode('overlay')}
        >
          <span className="publish-mode-head">
            <span className="publish-mode-radio" aria-hidden="true" />
            <span className="publish-mode-title">追加</span>
          </span>
          <span className="publish-mode-desc">保留目标分支上已有、快照里没有的文件。</span>
        </button>
      </div>
      <p className="form-hint">
        发布任务同样是一次替身任务：先打包本目录、上传 OneDrive，再由替身生成提交并推送。
        {target ? null : ' 目标可以是已有仓库，也可以在这里创建一个新的空仓库（本地不产生 .git）。'}
      </p>
      {formError ? <p className="form-error">{formError}</p> : null}
    </Dialog>
  )
}
