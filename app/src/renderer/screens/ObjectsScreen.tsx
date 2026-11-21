/**
 * Screen 1's main area (GUI.md §2.3).
 *
 * With zero objects: three parallel entries — 扫描工作目录 (only when a
 * workspace is configured), 从远端克隆, 添加本地目录. No onboarding: if
 * something is unconfigured the service returns an error that points at the
 * settings section (D57).
 *
 * With objects but none selected: a short overview, since the sidebar is where
 * selection happens.
 */

import { useState } from 'react'
import type { TaskRecord } from '../../core/types'
import { isActiveTask } from '../format'
import { useApp } from '../state'
import { CloneDialog } from '../components/CloneDialog'
import { ObjectIcon } from '../components/ObjectIcon'
import { ScanDialog } from '../components/ScanDialog'

export function ObjectsScreen() {
  const app = useApp()
  const { snapshot } = app
  const [scanOpen, setScanOpen] = useState(false)
  const [cloneOpen, setCloneOpen] = useState(false)

  const onCloned = (task: TaskRecord): void => {
    setCloneOpen(false)
    void app.reload()
    if (task.objectId) app.openObject(task.objectId)
    else app.openTaskCenter()
  }

  if (snapshot.objects.length === 0) {
    return (
      <section className="screen screen--empty">
        <div className="empty-hero">
          <h1 className="empty-title">开始管理你的第一个对象</h1>
          <p className="empty-subtitle">
            仓库与发布目录同屏混排。这里的操作不会做前置检查——未配置时点下去会直接报错，错误会指向设置里的具体分区。
          </p>
          <div className="entry-row">
            {snapshot.workspace.root ? (
              <button type="button" className="entry-card" onClick={() => setScanOpen(true)}>
                <span className="entry-card-icon entry-card-icon--scan">
                  <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M2.2 5.4V3.6a1.4 1.4 0 0 1 1.4-1.4h1.8M10.6 2.2h1.8a1.4 1.4 0 0 1 1.4 1.4v1.8M13.8 10.6v1.8a1.4 1.4 0 0 1-1.4 1.4h-1.8M5.4 13.8H3.6a1.4 1.4 0 0 1-1.4-1.4v-1.8" />
                    <circle cx="8" cy="8" r="2.2" />
                  </svg>
                </span>
                <span className="entry-card-body">
                  <span className="entry-card-title">扫描工作目录</span>
                  <span className="entry-card-desc">找出工作目录下所有含 .git 的仓库</span>
                </span>
              </button>
            ) : null}
            <button type="button" className="entry-card" onClick={() => setCloneOpen(true)}>
              <span className="entry-card-icon entry-card-icon--clone">
                <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M8 2.4v7.2M5 6.6L8 9.6l3-3" />
                  <path d="M2.6 10.4v1.8a1.4 1.4 0 0 0 1.4 1.4h8a1.4 1.4 0 0 0 1.4-1.4v-1.8" />
                </svg>
              </span>
              <span className="entry-card-body">
                <span className="entry-card-title">从远端克隆</span>
                <span className="entry-card-desc">先在远端克隆，结果回传到本地目录</span>
              </span>
            </button>
            <button type="button" className="entry-card" onClick={app.openAddObject}>
              <span className="entry-card-icon entry-card-icon--add">
                <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                  <path d="M8 3.2v9.6M3.2 8h9.6" />
                </svg>
              </span>
              <span className="entry-card-body">
                <span className="entry-card-title">添加本地目录</span>
                <span className="entry-card-desc">登记已有仓库，或一个用来发布的文件夹</span>
              </span>
            </button>
          </div>
        </div>
        {scanOpen ? <ScanDialog onClose={() => setScanOpen(false)} /> : null}
        {cloneOpen ? <CloneDialog onClose={() => setCloneOpen(false)} onCloned={onCloned} /> : null}
      </section>
    )
  }

  const repoCount = snapshot.objects.filter((object) => object.kind === 'repo').length
  const dirCount = snapshot.objects.length - repoCount
  const activeCount = snapshot.tasks.filter(isActiveTask).length

  return (
    <section className="screen">
      <header className="screen-header">
        <div>
          <h1 className="screen-title">对象总览</h1>
          <p className="screen-subtitle">从左侧选择一个对象，查看分支与任务。</p>
        </div>
        <button type="button" className="btn" onClick={app.openAddObject}>
          ＋ 添加对象
        </button>
      </header>

      <div className="overview-grid">
        <div className="overview-card">
          <span className="overview-card-label">对象总数</span>
          <span className="overview-card-value">{snapshot.objects.length}</span>
        </div>
        <div className="overview-card">
          <span className="overview-card-label">git 仓库</span>
          <span className="overview-card-value">
            <ObjectIcon kind="repo" /> {repoCount}
          </span>
        </div>
        <div className="overview-card">
          <span className="overview-card-label">发布目录</span>
          <span className="overview-card-value">
            <ObjectIcon kind="dir" /> {dirCount}
          </span>
        </div>
        <button type="button" className="overview-card overview-card--button" onClick={app.openTaskCenter}>
          <span className="overview-card-label">进行中任务</span>
          <span className="overview-card-value">{activeCount}</span>
        </button>
      </div>

      <div className="placeholder-panel">
        <h2>选择一个对象</h2>
        <p>
          git 仓库的详情页以分支表为主体：哪个分支要推、哪个要拉，一眼可见。发布目录的详情页只有一个发布入口。
        </p>
      </div>
    </section>
  )
}
