/**
 * "从远端克隆" dialog (F15 / GUI.md §2.3).
 *
 * The clone is a task: the APP creates the placeholder directory, the relay does
 * the real clone on GitHub Actions, then the result is applied locally. So this
 * dialog immediately returns a task id and the UI goes back to the task center.
 */

import { useState } from 'react'
import type { TaskRecord } from '../../core/types'
import { api } from '../api'
import { useApp } from '../state'
import { Dialog } from './Dialog'

export interface CloneDialogProps {
  onClose: () => void
  onCloned: (task: TaskRecord) => void
}

export function CloneDialog({ onClose, onCloned }: CloneDialogProps) {
  const app = useApp()
  const [url, setUrl] = useState('')
  const [destination, setDestination] = useState('')
  const [ref, setRef] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const pick = async (): Promise<void> => {
    const picked = await api.pickDirectory({
      title: '选择克隆落点',
      defaultPath: app.snapshot.workspace.root ?? undefined
    })
    if (picked) setDestination(picked)
  }

  const submit = async (): Promise<void> => {
    if (!url.trim()) {
      setFormError('请填写远端仓库地址（https://github.com/owner/repo.git）。')
      return
    }
    if (!destination.trim()) {
      setFormError('请选择克隆到的本地目录。')
      return
    }
    const task = await app.run('克隆仓库', () =>
      api.cloneRemote({
        url: url.trim(),
        destination: destination.trim(),
        ...(ref.trim() ? { ref: ref.trim() } : {})
      })
    )
    if (task) {
      app.toast('克隆任务已创建，可在任务中心查看进度。')
      void app.reload()
      onCloned(task)
    }
  }

  return (
    <Dialog
      title="从远端克隆"
      subtitle="克隆在 GitHub Actions 上执行，数据经 OneDrive 回传，可能需要几分钟。"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()}>
            开始克隆
          </button>
        </>
      }
    >
      <div className="form">
        <label className="form-label" htmlFor="clone-url">
          远端地址
        </label>
        <input
          id="clone-url"
          className="input"
          type="text"
          value={url}
          placeholder="https://github.com/owner/repo.git"
          spellCheck={false}
          onChange={(event) => setUrl(event.target.value)}
        />

        <label className="form-label" htmlFor="clone-destination">
          本地目录
        </label>
        <div className="form-row">
          <input
            id="clone-destination"
            className="input"
            type="text"
            value={destination}
            placeholder={app.snapshot.workspace.root ?? 'D:\\code\\repo'}
            spellCheck={false}
            onChange={(event) => setDestination(event.target.value)}
          />
          <button type="button" className="btn" onClick={() => void pick()}>
            选择…
          </button>
        </div>

        <label className="form-label" htmlFor="clone-ref">
          分支（可选，默认远端默认分支）
        </label>
        <input
          id="clone-ref"
          className="input"
          type="text"
          value={ref}
          placeholder="main"
          spellCheck={false}
          onChange={(event) => setRef(event.target.value)}
        />

        <p className="form-hint">目标目录必须不存在；APP 会先建一个空目录占位，失败时自动删除。</p>
        {formError ? <p className="form-error">{formError}</p> : null}
      </div>
    </Dialog>
  )
}
