/**
 * Inline "from remote" form.
 *
 * Shared by the standalone clone dialog and the combined add-object dialog, so
 * the two entry points cannot drift apart. Two operations are offered:
 *
 *  - clone the repository into a new local directory (optionally all branches),
 *  - download one branch's files only into a new publish directory.
 *
 * The native folder picker can only select an existing directory, so it is
 * treated as the *parent*: the repository name is appended automatically. The
 * text field still accepts an exact full target path.
 */

import { useEffect, useState } from 'react'
import type { ObjectRecord, TaskRecord } from '../../core/types'
import type { RemoteBranchView } from '../../core/api'
import { api } from '../api'
import { joinLocalPath, parseGithubTarget, targetFromPickedDirectory } from '../cloneTarget'
import { useApp } from '../state'
import { primaryWorkspaceRoot } from '../workspace'

type CloneMode = 'clone' | 'download'
type BranchListState = 'idle' | 'loading' | 'ready' | 'failed'

export interface CloneFormResult {
  task?: TaskRecord
  object?: ObjectRecord
}

export interface CloneFormProps {
  onDone: (result: CloneFormResult) => void
}

export function CloneForm({ onDone }: CloneFormProps) {
  const app = useApp()
  const [url, setUrl] = useState('')
  const [destination, setDestination] = useState('')
  const [destinationTouched, setDestinationTouched] = useState(false)
  const [mode, setMode] = useState<CloneMode>('clone')
  const [allBranches, setAllBranches] = useState(false)
  const [branches, setBranches] = useState<RemoteBranchView[]>([])
  const [branchListState, setBranchListState] = useState<BranchListState>('idle')
  const [branchRef, setBranchRef] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  const parsed = parseGithubTarget(url)

  useEffect(() => {
    if (mode !== 'download' || !parsed) {
      setBranchListState('idle')
      setBranches([])
      setBranchRef('')
      return
    }
    let alive = true
    setBranchListState('loading')
    setBranches([])
    setBranchRef('')
    api
      .listRemoteBranches(parsed.owner, parsed.repo)
      .then((list) => {
        if (!alive) return
        setBranches(list)
        // Once the real branch list is available, drop the synthetic
        // "默认分支" option and preselect the remote default branch (the one
        // a plain `git clone` would check out).
        setBranchRef(list.find((branch) => branch.isDefault)?.ref ?? list[0]?.ref ?? '')
        setBranchListState('ready')
      })
      .catch(() => {
        if (!alive) return
        setBranches([])
        setBranchListState('failed')
      })
    return () => {
      alive = false
    }
  }, [mode, parsed?.owner, parsed?.repo])

  const pick = async (): Promise<void> => {
    const picked = await api.pickDirectory({
      title: '选择克隆父目录',
      defaultPath: primaryWorkspaceRoot(app.snapshot.workspace) ?? undefined
    })
    if (picked) {
      setDestination(targetFromPickedDirectory(picked, parsed?.repo ?? null))
      setDestinationTouched(true)
    }
  }

  const submit = async (): Promise<void> => {
    if (!url.trim()) {
      setFormError('请填写远端仓库地址（https://github.com/owner/repo.git）。')
      return
    }
    if (!parsed) {
      setFormError('目标地址不是 GitHub 仓库，v1 只支持 GitHub。')
      return
    }
    if (!destination.trim()) {
      setFormError('请选择克隆到的本地目录。')
      return
    }

    if (mode === 'download') {
      const explicit = branches.find((branch) => branch.ref === branchRef)
      const defaultRef = branches.find((branch) => branch.isDefault)?.ref ?? ''
      const object = await app.run('下载文件', () =>
        api.pullFilesToLocal({
          owner: parsed.owner,
          repo: parsed.repo,
          ref: explicit?.ref ?? defaultRef,
          destination: destination.trim()
        })
      )
      if (object) {
        app.toast('文件已下载，已登记为发布目录。')
        void app.reload()
        onDone({ object })
      }
      return
    }

    const task = await app.run('克隆仓库', () =>
      api.cloneRemote({
        url: url.trim(),
        destination: destination.trim(),
        ...(allBranches ? { allBranches: true } : {})
      })
    )
    if (task) {
      app.toast('克隆任务已创建，可在任务中心查看进度。')
      void app.reload()
      onDone({ task })
    }
  }

  const busy = app.busy.has('克隆仓库') || app.busy.has('下载文件')
  const branchHint =
    branchListState === 'loading'
      ? '正在读取远端分支列表…'
      : branchListState === 'failed'
        ? '分支列表读取失败，将按默认分支下载。'
        : null

  return (
    <div className="form">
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
            const repoName = parseGithubTarget(next)?.repo
            const root = primaryWorkspaceRoot(app.snapshot.workspace)
            setDestination(repoName && root ? joinLocalPath(root, repoName) : '')
          }
        }}
      />

      <label className="form-label" htmlFor="clone-destination">
        目标存放位置
      </label>
      <div className="form-row">
        <input
          id="clone-destination"
          className="input"
          type="text"
          value={destination}
          placeholder={primaryWorkspaceRoot(app.snapshot.workspace) ?? 'D:\\code\\repo'}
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
      <p className="form-hint">不能使用已经存在的目录，无须输入仓库名称。</p>

      <div className="clone-mode-row" role="radiogroup" aria-label="操作类型">
        <span className="clone-mode-prefix">选择下载方式：</span>
        <label className="clone-mode">
          <input
            type="radio"
            name="clone-mode"
            checked={mode === 'clone'}
            onChange={() => {
              setMode('clone')
              setFormError(null)
            }}
          />
          克隆到本地
        </label>
        <label className="clone-mode">
          <input
            type="radio"
            name="clone-mode"
            checked={mode === 'download'}
            onChange={() => {
              setMode('download')
              setFormError(null)
            }}
          />
          下载代码库内文件到本地
        </label>
      </div>

      {mode === 'clone' ? (
        <label className="clone-check">
          <input type="checkbox" checked={allBranches} onChange={(event) => setAllBranches(event.target.checked)} />
          克隆所有分支
        </label>
      ) : (
        <div className="clone-branch-row">
          <span className="clone-branch-label">选择分支：</span>
          <select
            className="input clone-branch-select"
            value={branchRef}
            onChange={(event) => setBranchRef(event.target.value)}
            disabled={branchListState === 'loading'}
            aria-label="下载分支"
          >
            {branchListState === 'ready' && branches.length > 0 ? (
              branches.map((branch) => (
                <option key={branch.ref} value={branch.ref}>
                  {branch.name}
                </option>
              ))
            ) : (
              <option value="">默认分支</option>
            )}
          </select>
        </div>
      )}
      {branchHint ? <p className="form-hint">{branchHint}</p> : null}

      {formError ? <p className="form-error">{formError}</p> : null}
      <button type="button" className="btn btn-primary form-submit" disabled={busy} onClick={() => void submit()}>
        {mode === 'download' ? (busy ? '下载中…' : '开始下载') : busy ? '克隆中…' : '开始克隆'}
      </button>
    </div>
  )
}
