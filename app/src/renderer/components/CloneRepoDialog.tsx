/**
 * "拉取到本地" dialog for a GitHub repo card (F15 / D76).
 *
 * Three ways to get a remote repository onto this machine:
 *  1. clone every branch in one task,
 *  2. clone the branches the user ticks (multi-select),
 *  3. copy one branch's files only — no `.git`, registered as a publish dir.
 *
 * The remote branch list is fetched when the dialog opens (never on mode
 * switch), with three automatic attempts; the list is not persisted anywhere.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ObjectRecord, TaskRecord } from '../../core/types'
import type { RemoteBranchView } from '../../core/api'
import { api } from '../api'
import { targetFromPickedDirectory } from '../cloneTarget'
import { useApp } from '../state'
import { Dialog } from './Dialog'

export interface CloneRepoDialogProps {
  owner: string
  repo: string
  onClose: () => void
  onCloned: (result: { task?: TaskRecord; object?: ObjectRecord }) => void
}

type Mode = 'branches' | 'files'
type ListState = 'loading' | 'ready' | 'failed'

const ROW_HEIGHT = 34
// Five rows keep the whole dialog inside a 720p window without scrolling.
const VIEWPORT_HEIGHT = 5 * ROW_HEIGHT
const OVERSCAN = 4
/** D76: fixed retry budget, no user intervention. */
const MAX_ATTEMPTS = 3

function joinPath(root: string | null, name: string): string {
  if (!root) return name
  const trimmed = root.replace(/[\\/]+$/u, '')
  return `${trimmed}\\${name}`
}

export function CloneRepoDialog({ owner, repo, onClose, onCloned }: CloneRepoDialogProps) {
  const app = useApp()
  const fullName = `${owner}/${repo}`
  const [mode, setMode] = useState<Mode>('branches')
  const [destination, setDestination] = useState(joinPath(app.snapshot.workspace.root, repo))
  const [formError, setFormError] = useState<string | null>(null)

  const [listState, setListState] = useState<ListState>('loading')
  const [branches, setBranches] = useState<RemoteBranchView[]>([])
  // D76: the two modes keep independent selections; switching does not clear.
  const [cloneRefs, setCloneRefs] = useState<Set<string>>(() => new Set())
  const [filesRef, setFilesRef] = useState<string | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    let attempt = 0
    let timer: ReturnType<typeof setTimeout> | null = null

    const load = async (): Promise<void> => {
      attempt += 1
      try {
        const list = await api.listRemoteBranches(owner, repo)
        if (!alive.current) return
        setBranches(list)
        setListState('ready')
        setCloneRefs((current) => (current.size === 0 ? new Set(list.map((branch) => branch.ref)) : current))
        setFilesRef((current) => current ?? list.find((branch) => branch.isDefault)?.ref ?? list[0]?.ref ?? null)
      } catch {
        if (!alive.current) return
        if (attempt >= MAX_ATTEMPTS) {
          setListState('failed')
          return
        }
        timer = setTimeout(() => void load(), 800 * attempt)
      }
    }
    void load()
    return () => {
      alive.current = false
      if (timer) clearTimeout(timer)
    }
  }, [owner, repo])

  const branchLabel = (branch: RemoteBranchView): string => `${fullName}/${branch.name}`

  const toggleCloneRef = (ref: string): void => {
    setCloneRefs((current) => {
      const next = new Set(current)
      if (next.has(ref)) next.delete(ref)
      else next.add(ref)
      return next
    })
  }

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
  const end = Math.min(branches.length, Math.ceil((scrollTop + VIEWPORT_HEIGHT) / ROW_HEIGHT) + OVERSCAN)
  const visible = useMemo(() => branches.slice(start, end), [branches, start, end])

  const allSelected = branches.length > 0 && cloneRefs.size === branches.length
  const allInput = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    if (allInput.current) allInput.current.indeterminate = cloneRefs.size > 0 && cloneRefs.size < branches.length
  }, [cloneRefs, branches.length])

  const toggleAll = (): void => {
    setCloneRefs(allSelected ? new Set() : new Set(branches.map((branch) => branch.ref)))
  }

  const needsList = true
  const selectedCount = cloneRefs.size

  const pick = async (): Promise<void> => {
    const picked = await api.pickDirectory({
      title: '选择克隆父目录',
      defaultPath: app.snapshot.workspace.root ?? undefined
    })
    if (picked) setDestination(targetFromPickedDirectory(picked, repo))
  }

  const submit = async (): Promise<void> => {
    const target = destination.trim()
    if (!target) {
      setFormError('请填写本地路径。')
      return
    }
    if (mode === 'branches' && selectedCount === 0) {
      setFormError('请至少勾选一个分支。')
      return
    }
    if (mode === 'files' && !filesRef) {
      setFormError('请选择要复制文件的分支。')
      return
    }

    if (mode === 'files') {
      const object = await app.run('拉取文件', () =>
        api.pullFilesToLocal({ owner, repo, ref: filesRef ?? '', destination: target })
      )
      if (object) {
        app.toast('文件已拉取，已登记为发布目录。')
        void app.reload()
        onCloned({ object })
      }
      return
    }

    const task = await app.run('拉取仓库', () =>
      api.cloneRemote({
        url: `https://github.com/${fullName}.git`,
        destination: target,
        refs: [...cloneRefs]
      })
    )
    if (task) {
      app.toast(`拉取任务已创建（${selectedCount} 个分支）。`)
      void app.reload()
      onCloned({ task })
    }
  }

  return (
    <Dialog
      title={`拉取 ${fullName}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()}>
            开始拉取
          </button>
        </>
      }
    >
      <div className="field">
        <span className="field-label">拉取方式</span>
        <div className="radio-stack">
          <label className="switch-row">
            <input type="radio" name="pull-mode" checked={mode === 'branches'} onChange={() => setMode('branches')} />
            <span>clone 分支到本地</span>
          </label>
          <label className="switch-row">
            <input type="radio" name="pull-mode" checked={mode === 'files'} onChange={() => setMode('files')} />
            <span>仅复制指定分支的文件到本地</span>
          </label>
        </div>
      </div>

      {needsList ? (
        <div className="field">
          <span className="field-label">
            分支
            {listState === 'ready' && mode === 'branches' ? `（已选 ${selectedCount}）` : ''}
          </span>
          {listState === 'loading' ? (
            <div className="branch-picker branch-picker--state">
              <span className="spinner" aria-hidden="true" />
              <span className="muted">正在读取远端分支…</span>
            </div>
          ) : listState === 'failed' ? (
            <div className="branch-picker branch-picker--state">
              <span className="inline-error">远端分支列表拉取失败。</span>
            </div>
          ) : (
            <>
              {mode === 'branches' ? (
                <label className="branch-picker-all">
                  <input ref={allInput} type="checkbox" checked={allSelected} onChange={toggleAll} />
                  <span>全选（{branches.length}）</span>
                </label>
              ) : null}
            <div
              className="branch-picker"
              style={{ height: VIEWPORT_HEIGHT }}
              onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            >
              <div style={{ height: branches.length * ROW_HEIGHT, position: 'relative' }}>
                {visible.map((branch, index) => {
                  const rowIndex = start + index
                  const checked = mode === 'branches' ? cloneRefs.has(branch.ref) : filesRef === branch.ref
                  return (
                    <label
                      key={branch.ref}
                      className="branch-picker-row"
                      style={{ top: rowIndex * ROW_HEIGHT, height: ROW_HEIGHT }}
                    >
                      <input
                        type={mode === 'branches' ? 'checkbox' : 'radio'}
                        name={mode === 'files' ? 'files-branch' : undefined}
                        checked={checked}
                        onChange={() => {
                          if (mode === 'branches') toggleCloneRef(branch.ref)
                          else setFilesRef(branch.ref)
                        }}
                      />
                      <span className="branch-picker-name">{branchLabel(branch)}</span>
                      {branch.isDefault ? <span className="branch-other-tag">默认</span> : null}
                    </label>
                  )
                })}
              </div>
            </div>
            </>
          )}
        </div>
      ) : null}

      <div className="field">
        <span className="field-label">本地路径</span>
        <div className="inline-row">
          <input
            className="input"
            value={destination}
            onChange={(event) => setDestination(event.target.value)}
            placeholder="D:\Coding\<仓库名>"
          />
          <button type="button" className="btn btn-sm" onClick={() => void pick()}>
            选择…
          </button>
        </div>
        <p className="form-hint">
          默认是「工作目录 / 仓库名」；选择父目录会自动追加仓库名，也可以直接输入完整路径。
        </p>
      </div>

      {formError ? <p className="inline-error">{formError}</p> : null}
    </Dialog>
  )
}
