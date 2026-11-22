/**
 * "添加目录" dialog.
 *
 * There is no type choice anymore: the APP checks `.git` in the selected path.
 * A git checkout becomes a repo object; every other directory becomes a plain
 * directory whose actions (publish / local git init) live in its detail drawer.
 */

import { useState } from 'react'
import { api } from '../api'
import { useApp } from '../state'
import { Dialog } from './Dialog'
import { CloneDialog } from './CloneDialog'

export interface AddObjectDialogProps {
  onClose: () => void
  onAdded: (id: string | null) => void
}

export function AddObjectDialog({ onClose, onAdded }: AddObjectDialogProps) {
  const app = useApp()
  const [path, setPath] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const [cloneOpen, setCloneOpen] = useState(false)

  const pick = async (): Promise<void> => {
    const picked = await api.pickDirectory({ title: '选择目录', defaultPath: app.snapshot.workspace.root ?? undefined })
    if (picked) setPath(picked)
  }

  const submit = async (): Promise<void> => {
    if (!path.trim()) {
      setFormError('请选择或输入本地目录路径。')
      return
    }
    const record = await app.run('添加目录', () => api.addDirectory({ path: path.trim() }))
    if (record) {
      app.toast(`已添加「${record.name}」`)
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
      title="添加目录"
      subtitle="选择一个本地目录。APP 会检查其中是否有 .git：有就按 git 仓库登记，没有就按普通目录登记。"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()}>
            添加目录
          </button>
        </>
      }
    >
      <div className="form">
        <label className="form-label" htmlFor="add-directory-path">
          本地目录路径
        </label>
        <div className="form-row">
          <input
            id="add-directory-path"
            className="input"
            type="text"
            value={path}
            placeholder="D:\code\my-repo 或 D:\blog\public"
            spellCheck={false}
            onChange={(event) => {
              setPath(event.target.value)
              setFormError(null)
            }}
          />
          <button type="button" className="btn" onClick={() => void pick()}>
            选择…
          </button>
        </div>
        <p className="form-hint">
          添加时不再要求选择类型，也不要求填写发布目标。登记后可在详情面板里发布，或把普通目录初始化为 git 仓库。
        </p>
        <button type="button" className="link-btn" onClick={() => setCloneOpen(true)}>
          本地还没有仓库？从远端克隆…
        </button>
      </div>
      {formError ? <p className="form-error">{formError}</p> : null}
    </Dialog>
  )
}
