/**
 * Sidebar — screen 1's permanent left rail (GUI.md §1, §2.1, §2.2).
 *
 *  - search
 *  - mixed object list (git repos + publish dirs, distinguished by icon and row
 *    tint only, D58)
 *  - "＋ 添加对象"
 *  - global status: storage used / active task count (both clickable)
 *  - bottom navigation: 任务中心 / 设置
 */

import { useMemo, useState } from 'react'
import type { ObjectView } from '../../core/types'
import { badgeLabel, formatBytes, formatRelativeTime, isActiveTask } from '../format'
import { useApp } from '../state'
import { Badge } from './Badge'
import { ObjectIcon } from './ObjectIcon'

function TaskIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="2.3" width="10" height="11.4" rx="1.6" />
      <path d="M5.6 6h4.8M5.6 8.6h4.8M5.6 11.2h2.8" />
    </svg>
  )
}

function SettingsIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" />
    </svg>
  )
}

function ChevronSortIcon({ active }: { active: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={active ? 'M4 6l4-4 4 4M4 10l4 4 4-4' : 'M4 6l4-4 4 4M12 10l-4 4-4-4'} opacity={active ? 1 : 0.55} />
    </svg>
  )
}

export function Sidebar({ onAdd }: { onAdd: () => void }) {
  const app = useApp()
  const { snapshot, view } = app
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<'activity' | 'name'>('activity')

  const objects = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const filtered = needle
      ? snapshot.objects.filter((object) => {
          const remote = object.remote ? `${object.remote.owner}/${object.remote.repo}` : ''
          return (
            object.name.toLowerCase().includes(needle) ||
            remote.toLowerCase().includes(needle) ||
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

  const activeTasks = snapshot.tasks.filter(isActiveTask).length
  const quota = snapshot.quota
  const selectedId = view.kind === 'object' ? view.id : null

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <div className="sidebar-brand-mark" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 13.2V2.8M3.8 7l4.2-4.2L12.2 7" />
          </svg>
        </div>
        <div className="sidebar-brand-text">
          <span className="sidebar-brand-name">Bighub</span>
          <span className="sidebar-brand-version">v{snapshot.app.version}</span>
        </div>
      </div>

      <div className="sidebar-search">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <circle cx="7" cy="7" r="4.3" />
          <path d="M10.3 10.3L13.5 13.5" />
        </svg>
        <input
          type="text"
          value={search}
          placeholder="搜索对象"
          spellCheck={false}
          onChange={(event) => setSearch(event.target.value)}
        />
        {search ? (
          <button type="button" className="sidebar-search-clear" aria-label="清除搜索" onClick={() => setSearch('')}>
            ×
          </button>
        ) : null}
      </div>

      <div className="sidebar-list-head">
        <span>对象 · {objects.length}</span>
        <button
          type="button"
          className="sidebar-sort"
          title={sort === 'activity' ? '按最近活动排序，点击切换为名称' : '按名称排序，点击切换为最近活动'}
          onClick={() => setSort(sort === 'activity' ? 'name' : 'activity')}
        >
          <ChevronSortIcon active={sort === 'name'} />
          {sort === 'activity' ? '最近活动' : '名称'}
        </button>
      </div>

      <div className="sidebar-list" role="list">
        {objects.length === 0 ? (
          <p className="sidebar-empty">{snapshot.objects.length === 0 ? '还没有对象' : '没有匹配的对象'}</p>
        ) : (
          objects.map((object) => (
            <ObjectRow
              key={object.id}
              object={object}
              active={object.id === selectedId}
              onClick={() => app.openObject(object.id)}
            />
          ))
        )}
      </div>

      <button type="button" className="sidebar-add" onClick={onAdd}>
        <span aria-hidden="true">＋</span> 添加对象
      </button>

      <div className="sidebar-status">
        <button type="button" className="sidebar-status-row" onClick={app.openSettings} title="前往设置">
          <span className="sidebar-status-key">存储</span>
          <span className="sidebar-status-value">
            {quota ? `已用 ${formatBytes(quota.used)} / ${formatBytes(quota.total)}` : '未获取'}
          </span>
        </button>
        {activeTasks > 0 ? (
          <button type="button" className="sidebar-status-row" onClick={app.openTaskCenter} title="前往任务中心">
            <span className="sidebar-status-key">任务</span>
            <span className="sidebar-status-value sidebar-status-value--live">{activeTasks} 进行中</span>
          </button>
        ) : null}
      </div>

      <nav className="sidebar-nav">
        <button
          type="button"
          className={`sidebar-nav-btn${view.kind === 'task-center' ? ' is-active' : ''}`}
          onClick={app.openTaskCenter}
        >
          <TaskIcon />
          任务中心
          {activeTasks > 0 ? <span className="sidebar-nav-count">{activeTasks}</span> : null}
        </button>
        <button
          type="button"
          className={`sidebar-nav-btn${view.kind === 'settings' ? ' is-active' : ''}`}
          onClick={app.openSettings}
        >
          <SettingsIcon />
          设置
        </button>
      </nav>
    </aside>
  )
}

function ObjectRow({
  object,
  active,
  onClick
}: {
  object: ObjectView
  active: boolean
  onClick: () => void
}) {
  const remoteText = object.remote ? `${object.remote.owner}/${object.remote.repo}` : object.kind === 'dir' ? '未关联' : '未关联'
  return (
    <button
      type="button"
      role="listitem"
      className={`object-row object-row--${object.kind}${active ? ' is-active' : ''}`}
      onClick={onClick}
      title={`${object.name}\n${object.path}\n上次检查：${formatRelativeTime(object.lastProbe?.at ?? null)}`}
    >
      <span className="object-row-icon">
        <ObjectIcon kind={object.kind} />
      </span>
      <span className="object-row-main">
        <span className="object-row-name">{object.name}</span>
        <span className="object-row-remote">{remoteText}</span>
      </span>
      <Badge tone={object.badge}>{badgeLabel(object)}</Badge>
    </button>
  )
}
