/**
 * Screen 1 — the code library (GUI.md §2).
 *
 * The left rail is navigation only; this panel is the object surface: one
 * folder-shaped card per git repo / publish dir. Selecting a card opens the
 * property drawer on the right instead of replacing the whole screen.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ObjectView } from '../../core/types'
import { badgeLabel, badgeTitle, formatRelativeTime, isActiveTask, remoteLabel } from '../format'
import { api, openPath, openTerminal, pathForFile, platform as platformLabels } from '../api'
import { useApp } from '../state'
import { Badge } from '../components/Badge'
import { CloneDialog } from '../components/CloneDialog'
import type { CloneFormResult } from '../components/CloneForm'
import { ObjectIcon } from '../components/ObjectIcon'
import { ContextMenu, type ContextMenuItem } from '../components/ContextMenu'
import { Dialog } from '../components/Dialog'
import { PublishDialog } from '../components/PublishDialog'
import { useMultiSelect } from '../useMultiSelect'
import { isInScope, isWorkspaceRoot, workspaceLabel } from '../workspace'

function SortIcon({ byName }: { byName: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={byName ? 'M4 6l4-4 4 4M4 10l4 4 4-4' : 'M4 6l4-4 4 4M12 10l-4 4-4-4'} opacity={byName ? 1 : 0.55} />
    </svg>
  )
}

function RefreshLibraryIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? 'is-spinning' : undefined}
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13.2 6.4A5.4 5.4 0 1 0 13 10" />
      <path d="M13.2 2.8v3.6H9.6" />
    </svg>
  )
}

export function ObjectsScreen() {
  const app = useApp()
  const { snapshot, view } = app
  const sectionRef = useRef<HTMLElement | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; object: ObjectView } | null>(null)
  const [multiMenu, setMultiMenu] = useState<{ x: number; y: number } | null>(null)
  const [publishTarget, setPublishTarget] = useState<ObjectView | null>(null)
  const [removeTarget, setRemoveTarget] = useState<ObjectView | null>(null)
  const [labels, setLabels] = useState<{ fileManagerLabel: string; terminalLabel: string } | null>(null)

  useEffect(() => {
    void api
      platformLabels()
      .then((info) => setLabels(info))
      .catch(() => undefined)
  }, [])

  const fileManagerLabel = labels?.fileManagerLabel ?? '文件管理器'
  const terminalLabel = labels?.terminalLabel ?? '终端'
  const [cloneOpen, setCloneOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<'activity' | 'name'>('activity')
  /** D100: the sidebar owns the scope; this screen only renders it. */
  const { libraryScope } = app
  const workspaceRoots = snapshot.workspace.validRoots
  const scopeKey = libraryScope.kind === 'workspace' ? libraryScope.root : 'other'

  // D107: startup never traverses the workspace. The grid renders the cached
  // libraries immediately and verifies them (readdir + existence) once the page
  // is open; the scan reports changes through `snapshot-changed`.
  const verifiedRef = useRef(false)
  const reload = app.reload
  useEffect(() => {
    if (verifiedRef.current) return
    verifiedRef.current = true
    void api
      .verifyWorkspace()
      .then(() => reload())
      .catch(() => undefined)
  }, [reload])

  const selectedId = view.kind === 'object' ? view.id : null

  /**
   * 右键菜单：本地库的三种动作（D67）。
   * - 打开目录：任何有真实路径的对象
   * - 同步所有分支：仅 git 仓库，且只同步两边都存在的分支
   * - 发布：仅普通目录（发布不会把它变成 git 仓库，只记住目标）
   */
  const menuItems = (object: ObjectView) => {
    const isRemoteOnly = object.path.startsWith('remote://')
    const items: ContextMenuItem[] = [
      {
        icon: '📁',
        label: `在 ${fileManagerLabel} 中打开`,
        disabled: isRemoteOnly,
        onSelect: () => {
          void app.run('打开目录', async () => {
            await openPath(object.path)
            return true
          })
        }
      },
      {
        icon: '⌨',
        label: `在 ${terminalLabel} 中打开`,
        disabled: isRemoteOnly,
        onSelect: () => {
          void app.run('打开终端', async () => {
            await openTerminal(object.path)
            return true
          })
        }
      }
    ]
    if (object.kind === 'repo') {
      items.push({
        icon: '↻',
        label: '同步已映射分支',
        onSelect: () => {
          void app.run('同步已映射分支', async () => {
            const tasks = await api.syncObject(object.id)
            app.toast(
              tasks.length > 0
                ? `已创建 ${tasks.length} 个同步任务。`
                : '已映射的分支都已一致（未建立映射的分支不参与同步）。'
            )
            await app.reload()
            return tasks
          })
        }
      })
    }
    if (object.kind === 'dir') {
      items.push({
        icon: '⤴',
        label: object.target ? '修改发布设置…' : '发布…',
        onSelect: () => setPublishTarget(object)
      })
    }
    items.push({
      icon: '🗑',
      label: '移除…',
      onSelect: () => setRemoveTarget(object)
    })
    return items
  }


  const objects = useMemo(() => {
    const needle = search.trim().toLowerCase()
    // A one-letter query should match the object name, not every path. All
    // local paths start with `D:\...`, so including `path` here made a single
    // letter look like it did nothing.
    const nameOnly = needle.length === 1
    // D100: a workspace root is a container, never a library — and the sidebar
    // scope is applied before search, so search and multi-select only ever
    // operate on the visible workspace's objects.
    const scoped = snapshot.objects.filter(
      (object) =>
        !isWorkspaceRoot(object.path, workspaceRoots) && isInScope(object.path, libraryScope, workspaceRoots)
    )
    const filtered = needle
      ? scoped.filter((object) => {
          if (object.name.toLowerCase().includes(needle)) return true
          if (nameOnly) return false
          const remote = object.remote ? `${object.remote.owner}/${object.remote.repo}` : ''
          const target = object.target ? `${object.target.owner}/${object.target.repo}` : ''
          return (
            remote.toLowerCase().includes(needle) ||
            target.toLowerCase().includes(needle) ||
            object.path.toLowerCase().includes(needle)
          )
        })
      : scoped.slice()
    filtered.sort((a, b) => {
      if (sort === 'name') return a.name.localeCompare(b.name, 'zh-Hans-CN')
      return b.lastActivityAt - a.lastActivityAt
    })
    return filtered
  }, [snapshot.objects, search, sort, libraryScope, workspaceRoots])

  const visibleIds = useMemo(() => objects.map((object) => object.id), [objects])
  const multi = useMultiSelect('objects', visibleIds)

  // D100: a selection that is no longer visible must not survive a workspace
  // switch, otherwise the batch drawer would act on hidden libraries.
  const multiExit = multi.exit
  useEffect(() => {
    multiExit()
  }, [scopeKey, multiExit])

  // --- Drag & drop from the OS (D72) ---------------------------------------
  const [dropCount, setDropCount] = useState(0)
  const dragDepth = useRef(0)

  const carriedFiles = (event: React.DragEvent): number => {
    const items = event.dataTransfer?.items
    if (items) {
      let files = 0
      for (let index = 0; index < items.length; index += 1) {
        if (items[index]?.kind === 'file') files += 1
      }
      if (files > 0) return files
    }
    return event.dataTransfer?.files?.length ?? 0
  }

  const dragProps = {
    onDragEnter: (event: React.DragEvent): void => {
      const count = carriedFiles(event)
      if (count === 0) return
      event.preventDefault()
      dragDepth.current += 1
      setDropCount(count)
    },
    onDragOver: (event: React.DragEvent): void => {
      const count = carriedFiles(event)
      if (count === 0) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      if (count !== dropCount) setDropCount(count)
    },
    onDragLeave: (): void => {
      // dragleave carries no reliable payload (a child element can fire it), so
      // the counter alone decides when the drag really left the screen.
      if (dragDepth.current === 0) return
      dragDepth.current -= 1
      if (dragDepth.current === 0) setDropCount(0)
    },
    onDrop: (event: React.DragEvent): void => {
      const files = Array.from(event.dataTransfer?.files ?? [])
      if (files.length === 0) return
      event.preventDefault()
      dragDepth.current = 0
      setDropCount(0)
      const paths = [...new Set(files.map((file) => pathForFile(file)).filter((value) => value.length > 0))]
      if (paths.length === 0) return
      void app.run('添加目录', async () => {
        const result = await api.addDropped(paths)
        await app.reload()
        // Only counts: duplicates are a normal thing to do, not a problem.
        const parts: string[] = []
        if (result.added.length > 0) parts.push(`新增 ${result.added.length} 个`)
        if (result.duplicates.length > 0) parts.push(`重复 ${result.duplicates.length} 个`)
        if (parts.length > 0) app.toast(`${parts.join('，')}。`)
        if (result.failed.length > 0) {
          app.toast(`有 ${result.failed.length} 个没添加成功：\n${result.failed.map((item) => item.message).join('\n')}`)
        }
        return result.added.length
      })
    }
  }

  const dropTile =
    dropCount > 0 ? (
      <div className="library-drop" aria-hidden="true">
        <span className="library-drop-plus">＋</span>
        {dropCount > 1 ? <span className="library-drop-count">{dropCount}</span> : null}
      </div>
    ) : null
  const onCloned = (result: CloneFormResult): void => {
    setCloneOpen(false)
    void app.reload()
    if (result.object) {
      app.openObject(result.object.id)
      return
    }
    if (result.task?.objectId) app.openObject(result.task.objectId)
    else app.openTaskCenter()
  }

  const refreshingLibrary = app.busy.has('刷新本地库')
  const refreshLibrary = (): void => {
    void app.run('刷新本地库', async () => {
      // D104: the manual refresh is a deep scan of the workspace on screen.
      // D110: it also probes every GitHub-backed repo in that scope, so each
      // card's badge updates as soon as its own probe lands.
      const result = await api.refreshWorkspace(libraryScope.kind === 'workspace' ? libraryScope.root : null)
      const parts: string[] = []
      if (result.added > 0) parts.push(`新增 ${result.added} 个`)
      if (result.updated > 0) parts.push(`更新 ${result.updated} 个`)
      if (result.probed > 0) parts.push(`已检查远端 ${result.probed} 个`)
      if (result.failed > 0) parts.push(`${result.failed} 个远端检查失败`)
      if (result.missing > 0) parts.push(`${result.missing} 个目录缺失`)
      app.toast(parts.length > 0 ? `${parts.join('，')}。` : '已是最新。')
      await app.reload()
      return result
    })
  }

  if (snapshot.objects.length === 0) {
    return (
      <section className="library library--empty" ref={sectionRef} {...dragProps}>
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
            工作区下的一级子目录会自动加入本地库；也可以从远端克隆，或手动添加一个目录。
          </p>
          <div className="entry-row">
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
        {dropCount > 0 ? <div className="library-grid">{dropTile}</div> : null}
        {cloneOpen ? <CloneDialog onClose={() => setCloneOpen(false)} onDone={onCloned} /> : null}
      </section>
    )
  }

  const repoCount = objects.filter((object) => object.kind === 'repo').length
  const dirCount = objects.length - repoCount
  const scopeTitle = libraryScope.kind === 'workspace' ? libraryScope.root : '不属于任何工作区的本地库'

  return (
    <section className="library" ref={sectionRef} {...dragProps}>
      <header className="library-head">
        <div>
          {/* D100: the sidebar picks the scope; this line only names it. */}
          <div className="library-workspace">
            <span className="library-workspace-label">工作区</span>
            <span className="library-workspace-name" title={scopeTitle}>
              {libraryScope.kind === 'workspace' ? workspaceLabel(libraryScope.root) : '其他'}
            </span>
            <span className="library-workspace-path" title={scopeTitle}>
              {libraryScope.kind === 'workspace' ? libraryScope.root : '不属于任何工作区的本地库'}
            </span>
          </div>
          <h1 className="screen-title">本地库</h1>
          <p className="screen-subtitle">
            {repoCount} 个 git 仓库 · {dirCount} 个普通目录
          </p>
        </div>
        <div className="library-tools">
          <button type="button" className="library-add" onClick={app.openAddObject}>
            <span aria-hidden="true">＋</span> 添加库/目录
          </button>
          <button
            type="button"
            className={`library-sort${multi.active ? ' is-active' : ''}`}
            title={multi.active ? '退出批量操作并清空选择' : '批量操作：批量同步或发布'}
            onClick={() => {
              if (multi.active) {
                multi.exit()
                return
              }
              app.setView({ kind: 'objects' })
              multi.enter()
            }}
          >
            {multi.active ? `退出批量操作${multi.selectedCount > 0 ? `（${multi.selectedCount}）` : ''}` : '批量操作'}
          </button>
          <button
            type="button"
            className="library-refresh"
            title="重新扫描本地库，并检查每个 git 库与远端是否一致（只读远端，不改任何东西）"
            aria-label="刷新本地库"
            disabled={refreshingLibrary}
            onClick={refreshLibrary}
          >
            <RefreshLibraryIcon spinning={refreshingLibrary} />
          </button>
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
        <p className="library-empty">
          {search.trim().length > 0
            ? '没有匹配的代码库。'
            : libraryScope.kind === 'workspace'
              ? '这个工作区还没有本地库。'
              : '没有工作区之外的本地库。'}
        </p>
      ) : (
        <div className="library-grid">
          {objects.map((object) => (
            <RepoFolder
              key={object.id}
              object={object}
              selected={!multi.active && object.id === selectedId}
              multiMode={multi.active}
              multiSelected={multi.isSelected(object.id)}
              onClick={(event) => {
                if (multi.active) {
                  multi.toggle(object.id, event)
                  return
                }
                if (object.isNew) {
                  void api
                    .markObjectSeen(object.id)
                    .then(() => app.reload())
                    .catch(() => undefined)
                }
                app.openObject(object.id)
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                if (multi.active) {
                  setMultiMenu({ x: event.clientX, y: event.clientY })
                  return
                }
                setMenu({ x: event.clientX, y: event.clientY, object })
              }}
            />
          ))}
          {dropTile}
        </div>
      )}

      {multiMenu ? (
        <ContextMenu
          x={multiMenu.x}
          y={multiMenu.y}
          host={sectionRef.current}
          items={[
            { icon: '✓', label: '全选', onSelect: multi.selectAll },
            { icon: '—', label: '全不选', onSelect: multi.deselectAll }
          ]}
          onClose={() => setMultiMenu(null)}
        />
      ) : null}
      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          host={sectionRef.current}
          items={menuItems(menu.object)}
          onClose={() => setMenu(null)}
        />
      ) : null}
      {publishTarget ? (
        <PublishDialog object={publishTarget} onClose={() => setPublishTarget(null)} />
      ) : null}
      {removeTarget ? (
        <Dialog
          title={`移除「${removeTarget.name}」`}
          subtitle="只从本地库索引移除，不动磁盘目录，不动远端，也不删 .yic。"
          onClose={() => setRemoveTarget(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setRemoveTarget(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  const target = removeTarget
                  void app.run('移除对象', async () => {
                    await api.removeObject(target.id)
                    return true
                  }).then((done) => {
                    if (!done) return
                    setRemoveTarget(null)
                    if (view.kind === 'object' && view.id === target.id) app.setView({ kind: 'objects' })
                    app.toast(`已从本地库移除「${target.name}」，磁盘目录未改动。`)
                    void app.reload()
                  })
                }}
              >
                确认移除
              </button>
            </>
          }
        >
          <p className="muted">之后可以重新添加。已经创建的远端分支与仓库不受影响。</p>
        </Dialog>
      ) : null}
      {cloneOpen ? <CloneDialog onClose={() => setCloneOpen(false)} onDone={onCloned} /> : null}
    </section>
  )
}

function RepoFolder({
  object,
  selected,
  multiMode,
  multiSelected,
  onClick,
  onContextMenu
}: {
  object: ObjectView
  selected: boolean
  multiMode: boolean
  multiSelected: boolean
  onClick: (event: React.MouseEvent) => void
  onContextMenu: (event: React.MouseEvent) => void
}) {
  const app = useApp()
  const remoteText =
    object.kind === 'repo' && (object.remoteCount ?? 0) > 1
      ? '多个远端'
      : object.remote
        ? `${object.remote.owner}/${object.remote.repo}`
        : object.target
          ? `${object.target.owner}/${object.target.repo}`
          : // A non-GitHub remote is still a remote (D73): show its host/path.
            (object.remotes?.[0] ? remoteLabel(object.remotes[0].url) : '未关联')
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
      className={`repo-folder repo-folder--${object.kind}${selected ? ' is-selected' : ''}${multiMode ? ' is-multi' : ''}${multiSelected ? ' is-multi-selected' : ''}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
      aria-pressed={multiMode ? multiSelected : selected}
      title={object.path}
    >
      {multiMode ? (
        <span className={`repo-select-mark${multiSelected ? ' is-checked' : ''}`} aria-hidden="true">
          {multiSelected ? '✓' : ''}
        </span>
      ) : null}
      <span className="repo-folder-badges">
        {object.isNew ? (
          <Badge tone="accent" title="自动扫描新增；点击打开后消失">
            新增
          </Badge>
        ) : null}
        {object.missing ? (
          <span className="repo-folder-missing" title={`目录不存在：${object.path}`}>
            本地缺失
          </span>
        ) : null}
        <Badge
          tone={isPlainDirectory || isPublishDirectory ? 'neutral' : object.badge}
          title={isPlainDirectory || isPublishDirectory ? undefined : badgeTitle(object)}
        >
          {isPlainDirectory ? '普通目录' : isPublishDirectory ? '发布目录' : badgeLabel(object)}
        </Badge>
      </span>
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
