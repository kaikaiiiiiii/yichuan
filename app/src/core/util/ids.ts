/**
 * Task / object identifiers (DESIGN §4.1, DECISIONS D30/D31).
 *
 * A transaction id is `YYYYMMDDTHHMMSS-<6 hex>` in **UTC**: lexicographically
 * sortable, human readable and unique enough across machines (6 random hex
 * bytes). It names the task package on OneDrive and the `workflow_dispatch`
 * input, so it must never contain path separators or characters that need
 * escaping.
 */

import { randomBytes } from 'node:crypto'

const TXN_ID_RE = /^\d{8}T\d{6}-[0-9a-f]{6}$/

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** UTC `YYYYMMDDTHHMMSS` for the given epoch-ms timestamp. */
function utcStamp(now: number): string {
  const date = new Date(now)
  return (
    `${date.getUTCFullYear()}` +
    `${pad2(date.getUTCMonth() + 1)}` +
    `${pad2(date.getUTCDate())}` +
    `T` +
    `${pad2(date.getUTCHours())}` +
    `${pad2(date.getUTCMinutes())}` +
    `${pad2(date.getUTCSeconds())}`
  )
}

/** New unique transaction id. `now` exists so tests can pin the time. */
export function newTxnId(now: number = Date.now()): string {
  return `${utcStamp(now)}-${randomBytes(3).toString('hex')}`
}

/** Structural check only (does not prove uniqueness). */
export function isValidTxnId(value: string): boolean {
  return typeof value === 'string' && TXN_ID_RE.test(value)
}

/** Epoch ms encoded in a transaction id, or null when malformed. */
export function txnIdTime(value: string): number | null {
  if (!isValidTxnId(value)) return null
  const stamp = value.slice(0, 15)
  const year = Number(stamp.slice(0, 4))
  const month = Number(stamp.slice(4, 6))
  const day = Number(stamp.slice(6, 8))
  const hour = Number(stamp.slice(9, 11))
  const minute = Number(stamp.slice(11, 13))
  const second = Number(stamp.slice(13, 15))
  const time = Date.UTC(year, month - 1, day, hour, minute, second)
  return Number.isNaN(time) ? null : time
}

/**
 * New object id. Base36 timestamp keeps ids roughly sortable while the random
 * suffix makes collisions across machines negligible.
 */
export function newObjectId(now: number = Date.now()): string {
  return `obj_${now.toString(36)}_${randomBytes(3).toString('hex')}`
}

const OBJECT_ID_RE = /^obj_[0-9a-z]+_[0-9a-f]{6}$/

export function isValidObjectId(value: string): boolean {
  return typeof value === 'string' && OBJECT_ID_RE.test(value)
}
