/**
 * JSON persistence helpers (IMPLEMENTATION.md §2).
 *
 * All state files are plain JSON written atomically (write a temp file in the
 * same directory, then rename). The service may be killed at any moment
 * (DECISIONS §4), so a torn write must never destroy a good file. Corrupt
 * files are moved aside as `*.bad` for diagnosis instead of being trusted.
 */

import { promises as fs } from 'node:fs'
import { randomBytes } from 'node:crypto'
import * as path from 'node:path'

/** `mkdir -p`. */
export async function ensureDir(dir: string): Promise<void> {
  if (!dir) return
  await fs.mkdir(dir, { recursive: true })
}

async function backupCorrupt(file: string): Promise<void> {
  try {
    await fs.copyFile(file, `${file}.bad`)
  } catch {
    // Best effort only; the caller still gets the fallback value.
  }
}

/**
 * Read JSON, returning `fallback` when the file is missing or unparseable.
 * A parseable-but-corrupt file is copied to `<file>.bad` first.
 */
export async function readJson<T>(file: string, fallback: T): Promise<T> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') await backupCorrupt(file)
    return fallback
  }
  try {
    return JSON.parse(text) as T
  } catch {
    await backupCorrupt(file)
    return fallback
  }
}

/**
 * Strict variant: `null` when the file is missing or unparseable (corrupt
 * content is still backed up to `*.bad`). Never throws for I/O problems so
 * callers can decide on defaults explicitly.
 */
export async function readJsonStrict<T>(file: string): Promise<T | null> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') await backupCorrupt(file)
    return null
  }
  try {
    return JSON.parse(text) as T
  } catch {
    await backupCorrupt(file)
    return null
  }
}

// ---------------------------------------------------------------------------
// Atomic write with in-process serialisation + Windows rename retry
// ---------------------------------------------------------------------------

/**
 * Why the serialisation: on Windows `MoveFileEx` over a target that another
 * writer (in the same process) just opened can fail with `EPERM`. The e2e
 * harness reproduced this with 300 concurrent writes to the same file (85
 * failures). The service, the HTTP handlers and the renderer all share one
 * process, so a **per-target promise queue** is sufficient to remove the
 * self-inflicted contention; the retry loop covers external interference
 * (antivirus / indexer holding a handle briefly).
 */
const writeQueues = new Map<string, Promise<void>>()

const RENAME_RETRY_ATTEMPTS = 5
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Run `task` after every previously queued write for the same file finished. */
function enqueueFileWrite<T>(file: string, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(file)
  const previous = writeQueues.get(key) ?? Promise.resolve()
  // `previous` is always a swallowed tail, so both callbacks are equivalent;
  // passing `task` twice keeps the chain alive if an older caller rejected.
  const run = previous.then(task, task)
  const tail: Promise<void> = run.then(
    () => undefined,
    () => undefined
  )
  writeQueues.set(key, tail)
  void tail.then(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key)
  })
  return run
}

/**
 * Rename with a bounded retry for the Windows-specific transient codes.
 * Any other error (or exhausted retries) is rethrown unchanged so the caller
 * keeps the original code/message.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < RENAME_RETRY_ATTEMPTS; attempt += 1) {
    try {
      await fs.rename(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      const retryable = code !== undefined && RETRYABLE_RENAME_CODES.has(code)
      if (!retryable || attempt === RENAME_RETRY_ATTEMPTS - 1) throw err
      // 15–25 ms, slightly increasing: long enough for a transient handle to
      // close, short enough that a 300-write burst still finishes quickly.
      await sleep(15 + Math.floor(Math.random() * 8) + attempt * 2)
    }
  }
}

/**
 * Atomic JSON write: `<dir>/.<name>.<pid>.<rand>.tmp` then rename over the
 * target. `mkdir -p` on the parent. Trailing newline so the file is friendly
 * to `git diff` / human inspection.
 *
 * Concurrent calls for the **same target path** are serialised in-process and
 * the rename retries `EPERM/EBUSY/EACCES` briefly (Windows AV/indexer), so a
 * burst of saves cannot lose a write or leave a `.tmp` behind. The temporary
 * file is always cleaned up on failure.
 */
export function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  return enqueueFileWrite(file, async () => {
    const dir = path.dirname(file)
    await ensureDir(dir)
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
    const text = `${JSON.stringify(value, null, 2)}\n`
    try {
      await fs.writeFile(tmp, text, 'utf8')
      await renameWithRetry(tmp, file)
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined)
      throw err
    }
  })
}

/** Small helper: read a JSON file and return it parsed, or throw a useful error. */
export async function readJsonOrThrow<T>(file: string): Promise<T> {
  const text = await fs.readFile(file, 'utf8')
  return JSON.parse(text) as T
}
