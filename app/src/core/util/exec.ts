/**
 * The one place that spawns external programs (`git`, `tar`) — DECISIONS D12 /
 * BUILD §1: no npm runtime dependencies, just `child_process.spawn`.
 *
 * Contract (ports.ts): `run` **never rejects** for a non-zero exit code; the
 * caller decides what the exit code means. Timeouts resolve with `code: -1`.
 * Only a spawn failure (missing executable) also resolves `code: -1`, so callers
 * can treat "could not run" and "timed out" the same way.
 */

import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { CommandOptions, CommandResult, CommandRunner } from '../ports'

/** Cap collected output so a runaway process cannot exhaust memory. */
export const MAX_CAPTURE_BYTES = 8 * 1024 * 1024

export interface CommandRunnerOptions {
  /** Applied when a call does not pass `timeoutMs`. Default 120s. */
  defaultTimeoutMs?: number
  /** Extra environment variables merged into every call. */
  env?: Record<string, string>
}

const DEFAULT_TIMEOUT_MS = 120_000

function isAbsoluteExecutable(file: string): boolean {
  return path.isAbsolute(file) || file.includes(path.sep) || file.includes('/')
}

export function createCommandRunner(options: CommandRunnerOptions = {}): CommandRunner {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
  const baseEnv = options.env ?? {}

  const run = (file: string, args: string[], callOptions: CommandOptions = {}): Promise<CommandResult> => {
    const timeoutMs = callOptions.timeoutMs ?? defaultTimeoutMs
    return new Promise<CommandResult>((resolve) => {
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(file, args, {
          cwd: callOptions.cwd,
          env: { ...process.env, ...baseEnv, ...(callOptions.env ?? {}) },
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      } catch (err) {
        resolve({ code: -1, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
        return
      }

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let settled = false
      let timer: NodeJS.Timeout | null = null

      const finish = (code: number, extraStderr?: string): void => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        const parts = stderrChunks.map((chunk) => chunk.toString('utf8'))
        if (extraStderr !== undefined && extraStderr.length > 0) parts.push(extraStderr)
        resolve({
          code,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: parts.join('')
        })
      }

      const pushChunk = (target: Buffer[], chunk: Buffer, size: number): number => {
        const room = MAX_CAPTURE_BYTES - size
        if (room <= 0) return size
        const slice = chunk.length <= room ? chunk : chunk.subarray(0, room)
        target.push(slice)
        return size + slice.length
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBytes = pushChunk(stdoutChunks, chunk, stdoutBytes)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBytes = pushChunk(stderrChunks, chunk, stderrBytes)
      })
      child.on('error', (err: Error) => {
        finish(-1, `spawn ${file}: ${err.message}`)
      })
      child.on('close', (code: number | null) => {
        finish(typeof code === 'number' ? code : -1)
      })

      if (callOptions.input !== undefined) {
        try {
          child.stdin?.write(callOptions.input)
        } catch {
          // The pipe may be gone; the exit code tells the story.
        }
      }
      try {
        child.stdin?.end()
      } catch {
        // Ignore.
      }

      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Process already gone.
        }
        finish(-1, `timeout after ${timeoutMs}ms`)
      }, timeoutMs)
    })
  }

  const which = async (file: string): Promise<string | null> => {
    if (isAbsoluteExecutable(file)) {
      try {
        const stat = await fs.stat(file)
        return stat.isFile() ? file : null
      } catch {
        return null
      }
    }
    const pathValue = process.env.PATH ?? ''
    const extensions =
      process.platform === 'win32'
        ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => ext.length > 0)
        : ['']
    const hasExtension = process.platform === 'win32' && path.extname(file).length > 0
    const names = hasExtension ? [file] : extensions.map((ext) => `${file}${ext}`)
    for (const dir of pathValue.split(path.delimiter)) {
      if (!dir) continue
      for (const name of names) {
        const candidate = path.join(dir, name)
        try {
          const stat = await fs.stat(candidate)
          if (stat.isFile()) return candidate
        } catch {
          // Keep looking.
        }
      }
    }
    return null
  }

  return { run, which }
}
