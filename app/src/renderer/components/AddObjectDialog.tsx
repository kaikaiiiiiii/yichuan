/**
 * Combined "add object" dialog.
 *
 * Two entry points live in one panel: register a local directory (the APP
 * inspects `.git`/`.yic` itself) or clone a remote repository. The clone half is
 * the shared `CloneForm`, so the standalone clone dialog and this panel cannot
 * drift apart.
 */

import { useState } from 'react'
import { api } from '../api'
import { useApp } from '../state'
import { CloneForm } from './CloneForm'
import { Dialog } from './Dialog'

export interface AddObjectDialogProps {
  onClose: () => void
  onAdded: (id: string | null) => void
}

export function AddObjectDialog({ onClose, onAdded }: AddObjectDialogProps) {
  const app = useApp()
  const [path, setPath] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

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

  return (
    <Dialog
      title="添加目录或克隆仓库"
      subtitle="从本地登记已有目录，或从远端克隆一个新仓库。两者都在同一个面板里完成。"
      onClose={onClose}
      footer={
        <button type="button" className="btn" onClick={onClose}>
          关闭
        </button>
      }
    >
      <div className="add-object-merged">
        <section className="add-object-section">
          <h3>从本地添加</h3>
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
              APP 会检查目录里是否有 .git：有就按 git 仓库登记，没有就按普通目录登记。不要求先填写发布目标。
            </p>
            {formError ? <p className="form-error">{formError}</p> : null}
            <button type="button" className="btn btn-primary form-submit" onClick={() => void submit()}>
              添加目录
            </button>
          </div>
        </section>

        <div className="add-object-divider" role="separator" />

        <section className="add-object-section">
          <h3>从远端克隆</h3>
          <CloneForm onCloned={(task) => onAdded(task.objectId ?? null)} />
        </section>
      </div>
    </Dialog>
  )
}
