/**
 * D81 multi-select drawer for the remote (GitHub) library.
 *
 * Clone/download are convenience loops: a destination that already exists is
 * skipped without inspecting its contents; otherwise each repo becomes the same
 * task the single-repo dialog would create.
 */

import { useState } from 'react'
import type { BatchOperationResult } from '../../core/api'
import type { GithubRepo } from '../../core/types'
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

export function BatchRemoteDrawer({ repos }: { repos: GithubRepo[] }) {
  const app = useApp()
  const defaultRoot = app.snapshot.workspace.root ?? ''
  const [destinationRoot, setDestinationRoot] = useState(defaultRoot)
  const targets = repos.map((repo) => ({
    owner: repo.owner,
    name: repo.name,
    defaultBranch: repo.defaultBranch
  }))
  const root = destinationRoot.trim()

  const run = (label: string, operation: () => Promise<BatchOperationResult>): void => {
    void app.run(label, async () => {
      const result = await operation()
      app.toast(summarize(result))
      await app.reload()
      return result
    })
  }

  const cloneDisabled = app.busy.has('批量克隆') || !root || repos.length === 0
  const downloadDisabled = app.busy.has('批量下载文件') || !root || repos.length === 0

  return (
    <section className="screen batch-screen">
      <header className="screen-header detail-header">
        <div>
          <h1 className="screen-title">批量操作</h1>
          <p className="screen-subtitle">已选 {repos.length} 个远端库</p>
        </div>
      </header>

      <section className="card">
        <header className="card-head">
          <h2>git 操作</h2>
        </header>
        <p className="muted batch-hint">
          Clone 到本地：按默认分支克隆，落地到「工作目录/仓库名」。本地已有同名目录的直接跳过。
        </p>
        <p className="muted batch-hint mono">目标根目录：{defaultRoot || '未设置工作目录'}</p>
        <button
          type="button"
          className="btn"
          disabled={cloneDisabled}
          onClick={() => run('批量克隆', () => api.batchCloneRepos(targets, root))}
        >
          {app.busy.has('批量克隆') ? '克隆中…' : 'Clone 到本地'}
        </button>
        {!defaultRoot ? <p className="form-error">尚未设置默认工作目录，请先到设置里配置。</p> : null}
      </section>

      <section className="card">
        <header className="card-head">
          <h2>下载操作</h2>
        </header>
        <p className="muted batch-hint">
          只下载默认分支下的文件，并建立 <code>.yic</code> 发布目录；本地已有同名目录的直接跳过。
        </p>
        <div className="field">
          <label className="form-label" htmlFor="batch-download-root">
            目标根目录
          </label>
          <input
            id="batch-download-root"
            className="input"
            type="text"
            value={destinationRoot}
            placeholder="D:\\Coding"
            spellCheck={false}
            onChange={(event) => setDestinationRoot(event.target.value)}
          />
        </div>
        <button
          type="button"
          className="btn"
          disabled={downloadDisabled}
          onClick={() => run('批量下载文件', () => api.batchDownloadRepos(targets, root))}
        >
          {app.busy.has('批量下载文件') ? '下载中…' : '下载分支文件到本地'}
        </button>
      </section>
    </section>
  )
}
