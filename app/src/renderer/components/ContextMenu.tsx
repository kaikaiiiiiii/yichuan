/**
 * Right-click menu for library cards (GUI.md §2, D67).
 *
 * The menu is a **child of the library container**, positioned absolutely in the
 * container's own coordinate space. That is what makes it follow the card while
 * the list scrolls: the scroll container moves the whole subtree, so no wheel
 * listener (and no re-positioning on scroll) is needed.
 *
 * `x` / `y` are viewport coordinates from the contextmenu event; the component
 * converts them once, against the host's current rect.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'

export interface ContextMenuItem {
  label: string
  onSelect: () => void
  disabled?: boolean
  /** Font glyph shown before the label (no images, no per-OS assets). */
  icon?: string
}

export interface ContextMenuProps {
  /** Viewport coordinates of the right-click. */
  x: number
  y: number
  /** The library container the menu lives in; coordinates are made relative to it. */
  host: HTMLElement | null
  items: ContextMenuItem[]
  onClose: () => void
}

export function ContextMenu({ x, y, host, items, onClose }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)

  useLayoutEffect(() => {
    const element = ref.current
    if (!element || !host) return
    const hostRect = host.getBoundingClientRect()
    const menuRect = element.getBoundingClientRect()
    const margin = 8
    const left = x - hostRect.left
    const top = y - hostRect.top
    // Clamp against the visible area, expressed in host coordinates.
    const maxLeft = window.innerWidth - hostRect.left - menuRect.width - margin
    const maxTop = window.innerHeight - hostRect.top - menuRect.height - margin
    setPosition({
      left: Math.max(margin, Math.min(left, maxLeft)),
      top: Math.max(margin, Math.min(top, maxTop))
    })
  }, [x, y, host])

  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onClose)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])

  return (
    <div
      ref={ref}
      className="context-menu"
      role="menu"
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        visibility: position === null ? 'hidden' : 'visible'
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          className="context-menu-item"
          disabled={item.disabled === true}
          onClick={() => {
            if (item.disabled === true) return
            onClose()
            item.onSelect()
          }}
        >
          <span className="context-menu-icon" aria-hidden="true">
            {item.icon ?? ''}
          </span>
          <span className="context-menu-label">{item.label}</span>
        </button>
      ))}
    </div>
  )
}
