/**
 * Explicit multi-select state for one library screen (D81).
 *
 * Selection is independent per screen. `visibleIds` is the current filtered
 * order, which is what Shift-range and select-all operate on: hidden cards keep
 * their previous selection but are never added/removed by those bulk actions.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useApp } from './state'

export type MultiSelectScreen = 'objects' | 'github'

export function useMultiSelect(screen: MultiSelectScreen, visibleIds: string[]) {
  const app = useApp()
  const [active, setActive] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const anchor = useRef<string | null>(null)

  useEffect(() => {
    app.setBatchSelection(selected.size > 0 ? { screen, ids: [...selected] } : null)
  }, [selected, screen, app.setBatchSelection])

  useEffect(() => () => app.setBatchSelection(null), [app.setBatchSelection])

  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (document.querySelector('.modal-overlay') || document.querySelector('.context-menu')) return
      setActive(false)
      setSelected(new Set())
      anchor.current = null
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active])

  const enter = useCallback((): void => {
    setActive(true)
    setSelected(new Set())
    anchor.current = null
  }, [])

  const exit = useCallback((): void => {
    setActive(false)
    setSelected(new Set())
    anchor.current = null
  }, [])

  const toggle = useCallback(
    (id: string, event?: { shiftKey: boolean }): void => {
      setSelected((previous) => {
        const next = new Set(previous)
        const currentIndex = visibleIds.indexOf(id)
        const anchorIndex = anchor.current ? visibleIds.indexOf(anchor.current) : -1
        if (event?.shiftKey && currentIndex >= 0 && anchorIndex >= 0) {
          const [from, to] = currentIndex < anchorIndex ? [currentIndex, anchorIndex] : [anchorIndex, currentIndex]
          for (const visibleId of visibleIds.slice(from, to + 1)) next.add(visibleId)
          return next
        }
        if (next.has(id)) next.delete(id)
        else next.add(id)
        anchor.current = id
        return next
      })
    },
    [visibleIds]
  )

  const selectAll = useCallback((): void => {
    setSelected((previous) => {
      const next = new Set(previous)
      for (const id of visibleIds) next.add(id)
      return next
    })
  }, [visibleIds])

  const deselectAll = useCallback((): void => {
    setSelected((previous) => {
      const visible = new Set(visibleIds)
      return new Set([...previous].filter((id) => !visible.has(id)))
    })
  }, [visibleIds])

  return {
    active,
    selected,
    selectedCount: selected.size,
    visibleCount: visibleIds.length,
    isSelected: (id: string): boolean => selected.has(id),
    enter,
    exit,
    toggle,
    selectAll,
    deselectAll
  }
}
