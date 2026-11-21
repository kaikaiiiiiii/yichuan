/** Status pills. The six words come from GUI.md §8 via shared/labels.ts. */

import type { ReactNode } from 'react'
import type { SyncBadge } from '../../core/types'

export function Badge({
  tone,
  children,
  title
}: {
  tone: SyncBadge | 'neutral' | 'accent' | 'success' | 'danger'
  children: ReactNode
  title?: string
}) {
  return (
    <span className={`badge badge--${tone.replace(/_/g, '-')}`} title={title}>
      {children}
    </span>
  )
}

/** Green / red / grey status chip used by 设置 → 账号 and 危险区域. */
export function StateChip({ tone, children }: { tone: 'ok' | 'warn' | 'bad' | 'muted'; children: ReactNode }) {
  return <span className={`state-chip state-chip--${tone}`}>{children}</span>
}
