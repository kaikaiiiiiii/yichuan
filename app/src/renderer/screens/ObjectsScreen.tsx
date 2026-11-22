/**
 * Screen 1 — the code library (GUI.md §2).
 *
 * The left rail is navigation only; this panel is the object surface: one
 * folder-shaped card per git repo / publish dir. Selecting a card opens the
 * property drawer on the right instead of replacing the whole screen.
 */

import { useMemo, useState } from 'react'
import type { ObjectView, TaskRecord } from '../../core/types'
import { badgeLabel, badgeTitle, formatRelativeTime, isActiveTask } from '../format'
import { useApp } from '../state'
import { Badge } from '../components/Badge'
import { CloneDialog } from '../components/CloneDialog'
import { ObjectIcon } from '../components/ObjectIcon'
import { ScanDialog } from '../components/ScanDialog'

function SortIcon({ byName }: { byName: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={byName ? 'M4 6l4-4 4 4M4 10l4 4 4-4' : 'M4 6l4-4 4 4M12 10l-4 4-4-4'} opacity={byName ? 1 : 0.55} />
    </svg>
  )
}

export function ObjectsScreen() {
  const app = useApp()
  const { snapshot, view } = app
  const [scanOpen, setScanOpen] = useState(false)
  const [cloneOpen, setCloneOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<'activity' | 'name'>('activity')

  const selectedId = view.kind === 'object' ? view.id : null

  const objects = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const filtered = needle
      ? snapshot.objects.filter((object) => {
          const remote = object.remote ? `${object.remote.owner}/${object.remote.repo}` : ''
          const target = object.target ? `${object.target.owner}/${object.target.repo}` : ''
          return (
            object.name.toLowerCase().includes(needle) ||
            remote.toLowerCase().includes(needle) ||
            target.toLowerCase().includes(needle) ||
            object.path.toLowerCase().includes(needle)
          )
        })
      : snapshot.objects.slice()
    filtered.sort((a, b) => {
      if (sort === 'name') return a.name.localeCompare(b.name, 'zh-Hans-CN')
      return b.lastActivityAt - a.lastActivityAt
    })
    return filtered
  }, [snapshot.objects, search, sort])

  const onCloned = (task: TaskRecord): void => {
    setCloneOpen(false)
    void app.reload()
    if (task.objectId) app.openObject(task.objectId)
    else app.openTaskCenter()
  }

  if (snapshot.objects.length === 0) {
    return (
      <section className="library library--empty">
        <header className="library-head">
          <div>
            <h1 className="screen-title">本地库</h1>
            <p className="screen-subtitle">git 仓库与普通目录都在这里，按卡片排列。</p>
          </div>
        </header>
        <div className="empty-library">
          <div className="empty-library-folder" aria-hidden="true">
            <ObjectIcon kind="repo" size={22} />
          </div>
          <h2 className="empty-title">还没有本地库</h2>
          <p className="empty-subtitle">
            把已有的 git 仓库加进来，或登记一个用来发布的文件夹。未配置的动作会直接报错，并指向设置里的具体分区。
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
                <span className="entry-card-title">添加目录</span>
                <span className="entry-card-desc">登记已有仓库，或一个用来发布的文件夹</span>
              </span>
            </button>
          </div>
        </div>
        <div className="library-footer">
          <button type="button" className="library-add" onClick={app.openAddObject}>
            <span aria-hidden="true">＋</span> 添加目录
          </button>
        </div>
        {scanOpen ? <ScanDialog onClose={() => setScanOpen(false)} /> : null}
        {cloneOpen ? <CloneDialog onClose={() => setCloneOpen(false)} onCloned={onCloned} /> : null}
      </section>
    )
  }

  const repoCount = snapshot.objects.filter((object) => object.kind === 'repo').length
  const dirCount = snapshot.objects.length - repoCount

  return (
    <section className="library">
      <header className="library-head">
        <div>
          <h1 className="screen-title">本地库</h1>
          <p className="screen-subtitle">
            {repoCount} 个 git 仓库 · {dirCount} 个普通目录
          </p>
        </div>
        <div className="library-tools">
          <label className="library-search">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <circle cx="7" cy="7" r="4.3" />
              <path d="M10.3 10.3L13.5 13.5" />
            </svg>
            <input
              type="text"
              value={search}
              placeholder="搜索代码库"
              spellCheck={false}
              onChange={(event) => setSearch(event.target.value)}
              aria-label="搜索代码库"
            />
            {search ? (
              <button type="button" className="library-search-clear" aria-label="清除搜索" onClick={() => setSearch('')}>
                ×
              </button>
            ) : null}
          </label>
          <button
            type="button"
            className="library-sort"
            title={sort === 'activity' ? '按最近活动排序，点击切换为名称' : '按名称排序，点击切换为最近活动'}
            onClick={() => setSort(sort === 'activity' ? 'name' : 'activity')}
          >
            <SortIcon byName={sort === 'name'} />
            {sort === 'activity' ? '最近活动' : '名称'}
          </button>
        </div>
      </header>

      {objects.length === 0 ? (
        <p className="library-empty">没有匹配的代码库。</p>
      ) : (
        <div className="library-grid">
          {objects.map((object) => (
            <RepoFolder
              key={object.id}
              object={object}
              selected={object.id === selectedId}
              onClick={() => app.openObject(object.id)}
            />
          ))}
        </div>
      )}

      <div className="library-footer">
        <button type="button" className="library-add" onClick={app.openAddObject}>
          <span aria-hidden="true">＋</span> 添加目录
        </button>
      </div>
      {scanOpen ? <ScanDialog onClose={() => setScanOpen(false)} /> : null}
      {cloneOpen ? <CloneDialog onClose={() => setCloneOpen(false)} onCloned={onCloned} /> : null}
    </section>
  )
}

function RepoFolder({
  object,
  selected,
  onClick
}: {
  object: ObjectView
  selected: boolean
  onClick: () => void
}) {
  const app = useApp()
  const remoteText =
    object.kind === 'repo' && (object.remoteCount ?? 0) > 1
      ? '多个远端'
      : object.remote
        ? `${object.remote.owner}/${object.remote.repo}`
        : object.target
          ? `${object.target.owner}/${object.target.repo}`
          : '未关联'
  const activeTasks = app.snapshot.tasks.filter(
    (task) => task.objectId === object.id && isActiveTask(task)
  ).length
  const isPlainDirectory = object.kind === 'dir' && !object.target
  const isPublishDirectory = object.kind === 'dir' && Boolean(object.target)
  const lastPublish = app.snapshot.tasks
    .filter((task) => task.objectId === object.id && task.kind === 'snapshot' && task.state === 'done')
    .sort((a, b) => b.createdAt - a.createdAt)[0]
  const lastCheck = object.lastProbe
    ? object.lastProbe.ok
      ? formatRelativeTime(object.lastProbe.at)
      : `${formatRelativeTime(object.lastProbe.at)}（失败）`
    : '尚未检查'
  const footText = isPlainDirectory
    ? '未初始化 git'
    : isPublishDirectory
      ? lastPublish
        ? `上次发布 ${formatRelativeTime(lastPublish.createdAt)}`
        : '尚未发布'
      : lastCheck

  return (
    <button
      type="button"
      className={`repo-folder repo-folder--${object.kind}${selected ? ' is-selected' : ''}`}
      onClick={onClick}
      aria-pressed={selected}
      title={object.path}
    >
      <Badge
        tone={isPlainDirectory || isPublishDirectory ? 'neutral' : object.badge}
        title={isPlainDirectory || isPublishDirectory ? undefined : badgeTitle(object)}
      >
        {isPlainDirectory ? '普通目录' : isPublishDirectory ? '发布目录' : badgeLabel(object)}
      </Badge>
      <span className="repo-folder-name">{object.name}</span>
      <span className="repo-folder-remote">
        <ObjectIcon kind={object.kind} size={12} />
        <span>{remoteText}</span>
      </span>
      <span className="repo-folder-foot">
        <span>{footText}</span>
        {activeTasks > 0 ? <span className="repo-folder-live">同步中 · {activeTasks}</span> : null}
      </span>
    </button>
  )
}
