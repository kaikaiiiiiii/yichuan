/**
 * A ticking "now" for relative times ("3 分钟前") and elapsed task durations.
 * One interval per screen (not per row), so the task list stays cheap.
 */

import { useEffect, useState } from 'react'

export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])
  return now
}
