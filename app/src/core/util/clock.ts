/**
 * Wall clock adapter for `ports.Clock`. Injecting it keeps time-dependent code
 * (logger timestamps, task ids, permission report timestamps) testable.
 */

import type { Clock } from '../ports'

export interface ClockOptions {
  /** Fixed "now" for tests: every `now()` call returns this epoch-ms value. */
  fixed?: number
  /** Offset added to the real clock (simulating skew). */
  offsetMs?: number
}

export function createClock(options: ClockOptions = {}): Clock {
  return {
    now(): number {
      return options.fixed !== undefined ? options.fixed : Date.now() + (options.offsetMs ?? 0)
    },
    iso(): string {
      return new Date(this.now()).toISOString()
    }
  }
}

/** A clock pinned to a single instant; handy in tests. */
export function fixedClock(at: number): Clock {
  return {
    now: () => at,
    iso: () => new Date(at).toISOString()
  }
}
