/**
 * Inline "from remote" clone form.
 *
 * Shared by the standalone clone dialog and the combined add-object dialog, so
 * the two entry points cannot drift apart. The form owns only the clone inputs;
 * the surrounding dialog/section owns titles and close behavior.
 */

import { useState } from 'react'
import type { TaskRecord } from '../../core/types'
import { api } from '../api'
import { joinLocalPath, repoNameFromUrl, targetFromPickedDirectory } from '../cloneTarget'
import { useApp } from '../state'

export interface CloneFormProps {
  onCloned: (task: TaskRecord) => void
  submitLabel?: string
}

export function CloneForm({ onCloned, submitLabel = '开始克隆' }: CloneFormProps) {
  const app = useApp()
  const [url, setUrl] = useState('')
  const [destination, setDestination] = useState('')
  const [destinationTouched, setDestinationTouched] = useState(false)
  const [ref, setRef] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const pick = async (): Promise<void> => {
    const picked = await api.pickDirectory({
      title: '选择克隆父目录',
      defaultPath: app.snapshot.workspace.root ?? undefined
    })
    if (picked) {
      setDestination(targetFromPickedDirectory(picked, repoNameFromUrl(url)))
      setDestinationTouched(true)
    }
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
        onChange={(event) => {
          const next = event.target.value
          setUrl(next)
          setFormError(null)
          if (!destinationTouched) {
            const repoName = repoNameFromUrl(next)
            const root = app.snapshot.workspace.root
            setDestination(repoName && root ? joinLocalPath(root, repoName) : '')
          }
        }}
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
          onChange={(event) => {
            setDestination(event.target.value)
            setDestinationTouched(true)
            setFormError(null)
          }}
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
        onChange={(event) => {
          setRef(event.target.value)
          setFormError(null)
        }}
      />

      <p className="form-hint">
        选择父目录后会自动追加仓库名；也可以直接输入完整目标路径。目标目录必须不存在；APP 会先建一个空目录占位，失败时自动删除。
      </p>
      {formError ? <p className="form-error">{formError}</p> : null}
      <button type="button" className="btn btn-primary form-submit" onClick={() => void submit()}>
        {submitLabel}
      </button>
    </div>
  )
}
