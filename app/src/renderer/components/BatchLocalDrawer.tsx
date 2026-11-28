/**
 * D81 multi-select drawer for the local library.
 *
 * The drawer is a convenience loop over existing per-object operations: each
 * selected object is validated independently, eligible ones enqueue normal
 * tasks, and ineligible ones become `skipped` task records with a reason.
 */

import { useEffect, useState } from 'react'
import type { BatchOperationResult } from '../../core/api'
import type { ObjectView } from '../../core/types'
import { api } from '../api'
import { useApp } from '../state'

function summarize(result: BatchOperationResult): string {
  const queued = result.items.filter((item) => item.state === 'queued').length
  const skipped = result.items.filter((item) => item.state === 'skipped').length
  const failed = result.items.filter((item) => item.state === 'failed').length
  const parts = [`已创建 ${queued} 个任务`]
  if (skipped > 0) parts.push(`跳过 ${skipped} 个`)
  if (failed > 0) parts.push(`失败 ${failed} 个`)
  return `${parts.join('，')}。可在任务中心查看详情。`
}

export function BatchLocalDrawer({ objects }: { objects: ObjectView[] }) {
  const app = useApp()
  const accounts = app.snapshot.github.accounts
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '')
  const [branch, setBranch] = useState('main')
  const ids = objects.map((object) => object.id)

  useEffect(() => {
    setAccountId((current) =>
      accounts.some((account) => account.id === current) ? current : accounts[0]?.id ?? ''
    )
  }, [accounts])

  const run = (label: string, operation: () => Promise<BatchOperationResult>): void => {
    void app.run(label, async () => {
      const result = await operation()
      app.toast(summarize(result))
      await app.reload()
      return result
    })
  }

  const branchValue = branch.trim()
  const publishDisabled =
    app.busy.has('批量发布') || !accountId || branchValue.length === 0 || objects.length === 0

  return (
    <section className="screen batch-screen">
      <header className="screen-header detail-header">
        <div>
          <h1 className="screen-title">批量操作</h1>
          <p className="screen-subtitle">已选 {objects.length} 个本地库</p>
        </div>
      </header>

      <section className="card">
        <header className="card-head">
          <h2>git 操作</h2>
        </header>
        <p className="muted batch-hint">只处理已建立 upstream 映射的分支；不适合的库会记录为「已跳过」。</p>
        <div className="form-row">
          <button
            type="button"
            className="btn"
            disabled={app.busy.has('批量同步当前分支')}
            onClick={() => run('批量同步当前分支', () => api.batchSyncObjects(ids, false))}
          >
            {app.busy.has('批量同步当前分支') ? '同步中…' : '同步当前分支'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={app.busy.has('批量同步所有分支')}
            onClick={() => run('批量同步所有分支', () => api.batchSyncObjects(ids, true))}
          >
            {app.busy.has('批量同步所有分支') ? '同步中…' : '同步所有分支'}
          </button>
        </div>
      </section>

      <section className="card">
        <header className="card-head">
          <h2>发布操作</h2>
        </header>
        <p className="muted batch-hint">
          已有 <code>.yic</code> 的发布目录按原目标和差分更新发布；普通目录会发布到
          <code> 账号/目录名/分支 </code>，远端已存在则跳过。
        </p>
        <div className="field">
          <label className="form-label" htmlFor="batch-publish-account">
            发布用 GitHub 账号
          </label>
          <select
            id="batch-publish-account"
            className="input"
            value={accountId}
            onChange={(event) => setAccountId(event.target.value)}
          >
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.displayName}（{account.login ?? account.id}）
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="form-label" htmlFor="batch-publish-branch">
            远程分支名称
          </label>
          <input
            id="batch-publish-branch"
            className="input"
            type="text"
            value={branch}
            placeholder="main"
            spellCheck={false}
            onChange={(event) => setBranch(event.target.value)}
          />
        </div>
        <button
          type="button"
          className="btn btn-primary"
          disabled={publishDisabled}
          onClick={() =>
            run('批量发布', () =>
              api.batchPublishObjects(ids, { accountId, branch: branchValue })
            )
          }
        >
          {app.busy.has('批量发布') ? '发布中…' : '发布'}
        </button>
        {accounts.length === 0 ? <p className="form-error">尚未添加 GitHub 账号。</p> : null}
      </section>
    </section>
  )
}
