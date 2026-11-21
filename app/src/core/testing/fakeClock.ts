/**
 * Deterministic clock for tests (ports.ts `Clock`).
 *
 * The task engine uses the clock for timestamps, "created after" run matching,
 * upload-visibility deadlines and run-lookup grace. Unit tests want those to be
 * controllable; end-to-end tests use the real clock (a real relay process and
 * real git commits must agree on wall time).
 */

import type { Clock } from '../ports'

export interface FakeClock extends Clock {
  /** Move the clock forward by `ms` and return the new now. */
  advance(ms: number): number
  /** Jump to an absolute epoch-ms value. */
  set(ms: number): void
  /** Current epoch-ms value (same as `now()`). */
  readonly ms: number
}

export function createFakeClock(startMs: number = Date.now()): FakeClock {
  let current = startMs
  return {
    now(): number {
      return current
    },
    iso(): string {
      return new Date(current).toISOString()
    },
    advance(ms: number): number {
      current += ms
      return current
    },
    set(ms: number): void {
      current = ms
    },
    get ms(): number {
      return current
    }
  }
}
