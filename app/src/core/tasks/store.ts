/**
 * Task record store (DESIGN.md §5.1, IMPLEMENTATION.md §3).
 *
 * Only the *fact that a task was created* and its inputs are authoritative;
 * everything else is a cached derivation that reconciliation may overwrite.
 *
 * D59 retention: the task centre keeps the newest **999 completed** tasks.
 * Tasks still in flight and tasks in a failed/invalid state are never trimmed
 * (they are the ones a user might still act on).
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { AppPaths, Clock, TaskStore } from '../ports'
import type { TaskRecord } from '../types'
import { TASKS_SCHEMA } from '../types'
import { YichuanError } from '../errors'
import { ensureDir, readJsonStrict, writeJsonAtomic } from '../util/json'

interface TasksDocument {
  schema: number
  tasks: TaskRecord[]
}

/** D59: how many finished (done) task records are kept. */
export const TASK_HISTORY_LIMIT = 999

/** Terminal state in which a task counts as "history" (trimmable). */
export function isHistoricTask(task: TaskRecord): boolean {
  return task.state === 'done' || task.state === 'skipped' || task.state === 'cancelled'
}

export function isTerminalTask(task: Pick<TaskRecord, 'state'>): boolean {
  return (
    task.state === 'done' ||
    task.state === 'failed' ||
    task.state === 'invalid' ||
    task.state === 'skipped' ||
    task.state === 'cancelled'
  )
}

function coerceTask(value: unknown): TaskRecord | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== 'string' || raw.id.length === 0) return null
  if (typeof raw.kind !== 'string') return null
  if (typeof raw.state !== 'string') return null
  return raw as unknown as TaskRecord
}

export interface TaskStoreOptions {
  onCorrupt?: (error: unknown) => void
}

export function createTaskStore(paths: AppPaths, clock: Clock, options: TaskStoreOptions = {}): TaskStore {
  const file = paths.tasksFile
  let tasks: TaskRecord[] = []

  async function persist(): Promise<void> {
    await ensureDir(path.dirname(file))
    await writeJsonAtomic(file, { schema: TASKS_SCHEMA, tasks } satisfies TasksDocument)
  }

  // The engine updates tasks from both the serial drive loop and the
  // reconciliation tick; two concurrent renames of tasks.json can hit EPERM on
  // Windows, so all writes go through one promise chain (with a snapshot).
  let writeChain: Promise<void> = Promise.resolve()
  function persistSerialized(): Promise<void> {
    const snapshot: TasksDocument = { schema: TASKS_SCHEMA, tasks: tasks.slice() }
    const run = writeChain.then(async () => {
      await ensureDir(path.dirname(file))
      await writeJsonAtomic(file, snapshot)
    })
    writeChain = run.catch(() => undefined)
    return run
  }

  async function backupStructuralCorruption(): Promise<void> {
    try {
      const stat = await fs.stat(file).catch(() => null)
      if (stat) await fs.rename(file, `${file}.bad`)
    } catch {
      // nothing else to do
    }
  }

  const store: TaskStore = {
    async load(): Promise<void> {
      tasks = []
      await ensureDir(path.dirname(file)).catch(() => undefined)
      try {
        const doc = await readJsonStrict<TasksDocument>(file)
        if (doc === null || doc === undefined) return
        if (typeof doc !== 'object' || !Array.isArray((doc as TasksDocument).tasks)) {
          throw new Error('tasks.json: tasks is not an array')
        }
        const coerced: TaskRecord[] = []
        for (const entry of (doc as TasksDocument).tasks) {
          const task = coerceTask(entry)
          if (task) coerced.push(task)
        }
        tasks = coerced
      } catch (error) {
        options.onCorrupt?.(error)
        await backupStructuralCorruption()
        tasks = []
      }
    },

    list(): TaskRecord[] {
      // Newest first, like the task centre.
      return tasks.slice().sort((a, b) => b.createdAt - a.createdAt)
    },

    get(id: string): TaskRecord | undefined {
      return tasks.find((task) => task.id === id)
    },

    async add(task: TaskRecord): Promise<void> {
      if (tasks.some((entry) => entry.id === task.id)) {
        throw new YichuanError('invalid_request', '任务标识重复，请重试。', { detail: `id: ${task.id}` })
      }
      tasks.push(task)
      await persistSerialized()
    },

    async update(id: string, patch: Partial<TaskRecord>): Promise<TaskRecord> {
      const position = tasks.findIndex((task) => task.id === id)
      if (position < 0) {
        throw new YichuanError('invalid_request', '任务不存在或已被清理。', { detail: `id: ${id}` })
      }
      const current = tasks[position] as TaskRecord
      const next: TaskRecord = {
        ...current,
        ...patch,
        id: current.id,
        updatedAt: clock.now()
      }
      tasks[position] = next
      await persistSerialized()
      return next
    },

    async trim(): Promise<void> {
      const historic = tasks
        .filter(isHistoricTask)
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt)
      if (historic.length <= TASK_HISTORY_LIMIT) return
      const keep = new Set(historic.slice(0, TASK_HISTORY_LIMIT).map((task) => task.id))
      tasks = tasks.filter((task) => !isHistoricTask(task) || keep.has(task.id))
      await persistSerialized()
    },

    async save(): Promise<void> {
      await persistSerialized()
    }
  }

  return store
}
