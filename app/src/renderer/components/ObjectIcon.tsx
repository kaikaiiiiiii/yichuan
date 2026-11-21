/**
 * Object type icon (GUI.md §2.1 / D58): git repo and publish directory must be
 * distinguishable at a glance **by icon and row tint**, never by a text label.
 */

import type { ObjectKind } from '../../core/types'

export function ObjectIcon({ kind, size = 16 }: { kind: ObjectKind; size?: number }) {
  if (kind === 'repo') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="4.5" cy="3.5" r="1.9" />
        <circle cx="4.5" cy="12.5" r="1.9" />
        <circle cx="11.5" cy="6.5" r="1.9" />
        <path d="M4.5 5.4v5.2" />
        <path d="M11.5 8.4v.6a3 3 0 0 1-3 3h-4" />
      </svg>
    )
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.2 4.4a1.4 1.4 0 0 1 1.4-1.4h3l1.5 1.8h4.3a1.4 1.4 0 0 1 1.4 1.4v6.4a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4z" />
      <path d="M2.4 7.2h11.2" />
    </svg>
  )
}

/** Small inline arrow used by entry cards and buttons. */
export function ArrowIcon({ direction = 'up' }: { direction?: 'up' | 'down' }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {direction === 'up' ? <path d="M8 13V3M4 7l4-4 4 4" /> : <path d="M8 3v10M4 9l4 4 4-4" />}
    </svg>
  )
}
