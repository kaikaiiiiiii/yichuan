/**
 * Task record store (DESIGN.md §5.1, IMPLEMENTATION.md §3, D90).
 *
 * Only the *fact that a task was created* and its inputs are authoritative;
 * everything else is a cached derivation that reconciliation may overwrite.
 *
 * One SQLite row per task replaces the old whole-file `tasks.json` rewrite.
 * A legacy JSON file is imported once and renamed to `.migrated`.
 *
 * D59 retention: the task centre keeps the newest configured number of
 * completed tasks (default 999). Tasks still in flight and tasks in a
 * failed/invalid state are never trimmed (they are the ones a user might
 * still act on).
 */

import { promises as fs } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { AppPaths, Clock, TaskStore } from '../ports'
import type { TaskRecord } from '../types'
import { YichuanError } from '../errors'
import { readJsonStrict } from '../util/json'
import { openAppDatabase, withTransaction } from '../db/database'

interface TasksDocument {
  schema: number
  tasks: TaskRecord[]
}

/** D59: how many finished (done) task records are kept. */
export const TASK_HISTORY_LIMIT = 999

/** D59: only successfully completed tasks count toward the retention limit. */
export function isHistoricTask(task: TaskRecord): boolean {
  return task.state === 'done'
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
  /** Shared service database; tests may omit it and get a private connection. */
  database?: DatabaseSync
}

export function createTaskStore(paths: AppPaths, clock: Clock, options: TaskStoreOptions = {}): TaskStore {
  const file = paths.tasksFile
  const db = options.database ?? openAppDatabase(paths.databaseFile)
  const ownsDatabase = options.database === undefined
  let tasks: TaskRecord[] = []

  function rowsToTasks(): TaskRecord[] {
    const rows = db.prepare('SELECT data FROM tasks').all() as Array<{ data: string }>
    const loaded: TaskRecord[] = []
    for (const row of rows) {
      try {
        const task = coerceTask(JSON.parse(row.data))
        if (task) loaded.push(task)
      } catch {
        // One broken row must not hide the rest.
      }
    }
    return loaded
  }

  async function backupLegacy(suffix: '.bad' | '.migrated'): Promise<void> {
    try {
      const stat = await fs.stat(file).catch(() => null)
      if (stat) await fs.rename(file, `${file}${suffix}`)
    } catch {
      // If even the rename fails there is nothing useful left to do.
    }
  }

  async function migrateLegacyJson(): Promise<void> {
    let doc: TasksDocument | null = null
    try {
      doc = await readJsonStrict<TasksDocument>(file)
    } catch (error) {
      options.onCorrupt?.(error)
      await backupLegacy('.bad')
      return
    }
    if (doc === null || doc === undefined) return
    if (typeof doc !== 'object' || !Array.isArray((doc as TasksDocument).tasks)) {
      options.onCorrupt?.(new Error('tasks.json: tasks is not an array'))
      await backupLegacy('.bad')
      return
    }
    const insert = db.prepare('INSERT OR REPLACE INTO tasks(id, created_at, state, data) VALUES (?, ?, ?, ?)')
    withTransaction(db, () => {
      for (const entry of (doc as TasksDocument).tasks) {
        const task = coerceTask(entry)
        if (task) insert.run(task.id, task.createdAt ?? 0, task.state, JSON.stringify(task))
      }
    })
    await backupLegacy('.migrated')
  }

  function writeTask(task: TaskRecord): void {
    db.prepare(
      'INSERT INTO tasks(id, created_at, state, data) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, state = excluded.state, data = excluded.data'
    ).run(task.id, task.createdAt ?? 0, task.state, JSON.stringify(task))
  }

  const store: TaskStore = {
    async load(): Promise<void> {
      tasks = rowsToTasks()
      if (tasks.length === 0) {
        await migrateLegacyJson()
        tasks = rowsToTasks()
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
      writeTask(task)
      tasks.push(task)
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
      writeTask(next)
      tasks[position] = next
      return next
    },

    async trim(limit = TASK_HISTORY_LIMIT): Promise<void> {
      const historic = tasks
        .filter(isHistoricTask)
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt)
      if (historic.length <= limit) return
      const keep = new Set(historic.slice(0, limit).map((task) => task.id))
      const removed = tasks.filter((task) => isHistoricTask(task) && !keep.has(task.id))
      withTransaction(db, () => {
        const remove = db.prepare('DELETE FROM tasks WHERE id = ?')
        for (const task of removed) remove.run(task.id)
      })
      tasks = tasks.filter((task) => !isHistoricTask(task) || keep.has(task.id))
    },

    async clearCompleted(): Promise<number> {
      const removed = tasks.filter((task) => task.state === 'done')
      if (removed.length === 0) return 0
      withTransaction(db, () => {
        const remove = db.prepare('DELETE FROM tasks WHERE id = ?')
        for (const task of removed) remove.run(task.id)
      })
      tasks = tasks.filter((task) => task.state !== 'done')
      return removed.length
    },

    async save(): Promise<void> {
      // SQLite writes are durable at statement level; kept for the port.
    },

    close(): void {
      if (ownsDatabase) db.close()
    }
  }

  return store
}
