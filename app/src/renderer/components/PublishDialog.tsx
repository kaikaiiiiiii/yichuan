/**
 * "发布…" dialog (F19/F20 / GUI.md §4).
 *
 * No "有变更" indicator: detecting change would mean hashing the whole
 * directory, which GUI.md §4 explicitly rejects. The user decides when to
 * publish; mirror is the default because publish dirs are usually generated
 * output where the snapshot is the truth.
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
  const [mode, setMode] = useState<'mirror' | 'overlay'>('mirror')
  const target = object.target
  const targetText = target ? `${target.owner}/${target.repo} · ${target.ref.replace(/^refs\/heads\//, '')}` : '未关联目标'

  const submit = async (): Promise<void> => {
    const task = await app.run('创建发布任务', () =>
      api.createTask({ kind: 'snapshot', objectId: object.id, mode })
    )
    if (task) {
      app.toast('发布任务已创建，可在任务中心查看进度。')
      void app.reload()
      app.openTaskCenter()
      onClose()
    }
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
        发布任务同样是一次替身任务，先打包本目录、上传 OneDrive，再由替身生成提交并推送。
      </p>
    </Dialog>
  )
}
