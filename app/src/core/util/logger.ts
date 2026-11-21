/**
 * Structured JSONL logger (IMPLEMENTATION.md §2, BUILD M1).
 *
 * One JSON object per line, appended; the file is ring-trimmed to `maxLines`
 * by rewriting the last half when it grows past the limit. An in-memory ring
 * buffer backs `recent()` for the diagnostics UI and log export. **Logging must
 * never break the service**: any write error is swallowed.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { Clock, LogEntry, Logger, LogLevel } from '../ports'

export interface LoggerOptions {
  /** Absolute JSONL path. */
  file: string
  clock: Clock
  /** Ring limit, default 2000 (IMPLEMENTATION.md §2). */
  maxLines?: number
  /** Also echo to the console (dev / tests). */
  mirrorToConsole?: boolean
}

export function createLogger(options: LoggerOptions): Logger {
  const maxLines = Math.max(10, Math.floor(options.maxLines ?? 2000))
  const file = options.file
  const resumeLines = Math.max(1, Math.floor(maxLines / 2))
  const ring: LogEntry[] = []
  let chain: Promise<void> = Promise.resolve()
  let lineCount = 0
  let initialized = false

  const truncate = async (): Promise<void> => {
    let lines: string[] = []
    try {
      const text = await fs.readFile(file, 'utf8')
      lines = text.split('\n').filter((line) => line.length > 0)
    } catch {
      return
    }
    const kept = lines.slice(-resumeLines)
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.trunc.tmp`)
    try {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(tmp, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8')
      await fs.rename(tmp, file)
      lineCount = kept.length
      if (ring.length > resumeLines) ring.splice(0, ring.length - resumeLines)
    } catch {
      // Swallow: a failed trim must not affect the app.
    }
  }

  const init = async (): Promise<void> => {
    if (initialized) return
    initialized = true
    try {
      const text = await fs.readFile(file, 'utf8')
      const lines = text.split('\n').filter((line) => line.length > 0)
      lineCount = lines.length
      const restored: LogEntry[] = []
      for (const line of lines.slice(-maxLines)) {
        try {
          const entry = JSON.parse(line) as LogEntry
          if (entry && typeof entry.at === 'number' && typeof entry.message === 'string') restored.push(entry)
        } catch {
          // Ignore individual bad lines (the file may be from an older schema).
        }
      }
      // Entries written before the file finished loading were appended after
      // the restored ones, so restore by prepending (keeps newest-last order).
      ring.unshift(...restored)
      if (ring.length > maxLines) ring.splice(0, ring.length - maxLines)
      if (lineCount > maxLines) await truncate()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return
    }
  }

  const append = (entry: LogEntry): void => {
    chain = chain.then(async () => {
      await init()
      try {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8')
        lineCount += 1
        if (lineCount > maxLines) await truncate()
      } catch {
        // Swallow (see module docs).
      }
    })
  }

  const write = (level: LogLevel, category: string, message: string, data?: Record<string, unknown>): void => {
    const entry: LogEntry = { at: options.clock.now(), level, category, message }
    if (data !== undefined) entry.data = data
    ring.push(entry)
    if (ring.length > maxLines) ring.splice(0, ring.length - maxLines)
    if (options.mirrorToConsole) {
      try {
        const line = `[${level}] ${category}: ${message}`
        if (level === 'error') console.error(line)
        else if (level === 'warn') console.warn(line)
        else console.log(line)
      } catch {
        // Ignore console failures (closed stdio in packaged builds).
      }
    }
    append(entry)
  }

  return {
    debug: (category, message, data) => write('debug', category, message, data),
    info: (category, message, data) => write('info', category, message, data),
    warn: (category, message, data) => write('warn', category, message, data),
    error: (category, message, data) => write('error', category, message, data),
    recent(limit?: number): LogEntry[] {
      if (limit === undefined) return ring.slice()
      if (limit <= 0) return []
      return ring.slice(-Math.floor(limit))
    },
    get file(): string {
      return options.file
    }
  }
}
