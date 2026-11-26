/**
 * "从远端克隆" dialog (F15 / GUI.md §2.3).
 *
 * The clone is a task: the APP creates the placeholder directory, the relay does
 * the real clone on GitHub Actions, then the result is applied locally. So this
 * dialog immediately returns a task id and the UI goes back to the task center.
 */

import type { TaskRecord } from '../../core/types'
import { Dialog } from './Dialog'
import { CloneForm } from './CloneForm'

export interface CloneDialogProps {
  onClose: () => void
  onCloned: (task: TaskRecord) => void
}

export function CloneDialog({ onClose, onCloned }: CloneDialogProps) {
  return (
    <Dialog
      title="从远端克隆"
      subtitle="克隆在 GitHub Actions 上执行，数据经 OneDrive 回传，可能需要几分钟。"
      onClose={onClose}
      footer={
        <button type="button" className="btn" onClick={onClose}>
          关闭
        </button>
      }
    >
      <CloneForm onCloned={onCloned} />
    </Dialog>
  )
}
