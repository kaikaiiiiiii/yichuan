/**
 * Local object index (DESIGN.md §4.5, D27–D29/D34/D78, D90).
 *
 * The SQLite `objects` table is the answer to "which directories does this
 * machine manage?". Each row stores the APP-owned data (transport choice,
 * probe/base cache, timestamps, 新增 flag); directory attributes (`kind`, name,
 * remotes, current branch) and the publish target are read from the directory
 * itself (`.git` / `.yic/publish`) on every scan.
 *
 * A legacy `index.json` is imported once and renamed to `.migrated`; a corrupt
 * one is renamed to `.bad` and an empty index is used.
 */

import { promises as fs, realpathSync } from 'node:fs'
import * as path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AppPaths, Clock, ObjectIndex } from '../ports'
import type { ObjectRecord } from '../types'
import { YichuanError } from '../errors'
import { readJsonStrict } from '../util/json'
import { openAppDatabase, withTransaction } from '../db/database'

interface IndexDocument {
  schema: number
  objects: StoredObjectRecord[]
}

/**
 * The index records *which directories* are managed plus APP-owned data
 * (transport override, probe/base cache) **and a cache of the directory's basic
 * attributes** (`kind`, `name`, `remote`, `remotes`, `currentBranch`, publish
 * target). Those change rarely, so persisting them lets a start-up show the real
 * state without re-inspecting every library (D105); a deep scan — new entry or
 * explicit refresh — rewrites them from disk.
 */
interface StoredObjectRecord {
  id: string
  path: string
  kind: ObjectRecord['kind']
  name: string
  remote: ObjectRecord['remote']
  remoteCount?: number
  remotes?: ObjectRecord['remotes']
  currentBranch: string | null
  target: ObjectRecord['target']
  transport?: ObjectRecord['transport']
  accountId?: string
  bases?: Record<string, string>
  lastProbe?: ObjectRecord['lastProbe']
  addedAt: number
  lastActivityAt: number
  /** D88: persisted "new" badge flag. */
  isNew?: boolean
}

function toStored(record: ObjectRecord): StoredObjectRecord {
  return {
    id: record.id,
    path: record.path,
    kind: record.kind,
    name: record.name,
    remote: record.remote,
    ...(record.remoteCount !== undefined ? { remoteCount: record.remoteCount } : {}),
    ...(record.remotes !== undefined ? { remotes: record.remotes } : {}),
    currentBranch: record.currentBranch,
    target: record.target,
    ...(record.transport !== undefined ? { transport: record.transport } : {}),
    ...(record.accountId !== undefined ? { accountId: record.accountId } : {}),
    bases: { ...record.bases },
    lastProbe: record.lastProbe,
    addedAt: record.addedAt,
    lastActivityAt: record.lastActivityAt,
    ...(record.isNew ? { isNew: true } : {})
  }
}

/** Normalized path used for all path identity comparisons. */
export function normalizeLocalPath(input: string): string {
  const resolved = path.resolve(input)
  let real = resolved
  try {
    real = realpathSync.native(resolved)
  } catch {
    try {
      real = realpathSync(resolved)
    } catch {
      // Path does not exist (yet): compare the resolved form.
      real = resolved
    }
  }
  return isWindows ? real.toLowerCase() : real
}

const isWindows = process.platform === 'win32'

export function sameLocalPath(a: string, b: string): boolean {
  return normalizeLocalPath(a) === normalizeLocalPath(b)
}

export function remoteKeyOf(owner: string, repo: string): string {
  return `${owner.trim().toLowerCase()}/${repo.trim().toLowerCase()}`
}

function isInsidePath(child: string, parent: string): boolean {
  const c = normalizeLocalPath(child)
  const p = normalizeLocalPath(parent)
  if (c === p) return false
  const withSep = p.endsWith(path.sep) ? p : p + path.sep
  return c.startsWith(withSep)
}

function coerceRecord(value: unknown): ObjectRecord | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== 'string' || raw.id.length === 0) return null
  if (typeof raw.path !== 'string') return null
  const now = Date.now()
  const remote = (raw.remote ?? null) as ObjectRecord['remote']
  const target = (raw.target ?? null) as ObjectRecord['target']
  const basesRaw = raw.bases
  const bases: Record<string, string> = {}
  if (basesRaw && typeof basesRaw === 'object') {
    for (const [key, sha] of Object.entries(basesRaw as Record<string, unknown>)) {
      if (typeof sha === 'string') bases[key] = sha
    }
  }
  // Index schema 1 stored directory attributes in the index; schema 2 does
  // not. Keep whatever was loaded for one migration pass, then the service
  // re-inspects the directory and the derived fields are not written back.
  return {
    id: raw.id,
    kind: raw.kind === 'repo' ? 'repo' : 'dir',
    name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : path.basename(raw.path),
    path: raw.path,
    remote,
    target,
    ...(typeof raw.remoteCount === 'number' && Number.isFinite(raw.remoteCount)
      ? { remoteCount: Math.max(0, Math.trunc(raw.remoteCount)) }
      : {}),
    ...(Array.isArray(raw.remotes)
      ? {
          remotes: raw.remotes
            .filter(
              (entry): entry is { name: string; url: string; githubFullName?: unknown } =>
                typeof entry === 'object' &&
                entry !== null &&
                typeof (entry as Record<string, unknown>).name === 'string' &&
                typeof (entry as Record<string, unknown>).url === 'string'
            )
            .map((entry) => ({
              name: entry.name,
              url: entry.url,
              githubFullName:
                typeof entry.githubFullName === 'string' ? entry.githubFullName : null
            }))
        }
      : {}),
    bases,
    currentBranch: typeof raw.currentBranch === 'string' ? raw.currentBranch : null,
    ...(raw.transport === 'inherit' || raw.transport === 'relay' || raw.transport === 'git'
      ? { transport: raw.transport }
      : {}),
    ...(typeof raw.accountId === 'string' && raw.accountId.length > 0
      ? { accountId: raw.accountId }
      : {}),
    addedAt: typeof raw.addedAt === 'number' ? raw.addedAt : now,
    lastActivityAt: typeof raw.lastActivityAt === 'number' ? raw.lastActivityAt : now,
    ...(raw.isNew === true ? { isNew: true } : {}),
    lastProbe: (raw.lastProbe ?? null) as ObjectRecord['lastProbe'],
    credentialMode: 'account',
    remoteKey:
      typeof raw.remoteKey === 'string'
        ? raw.remoteKey
        : remote
          ? remoteKeyOf(remote.owner, remote.repo)
          : null
  }
}

export interface ObjectIndexOptions {
  /** Optional sink for the "corrupt index" warning (tests may capture it). */
  onCorrupt?: (error: unknown) => void
  /** Shared service database; tests may omit it and get a private connection. */
  database?: DatabaseSync
}

/**
 * Create the in-memory index backed by `paths.indexFile`.
 * The returned object is the `ObjectIndex` port; `load()` must be awaited once
 * before any other call (the service does that in `init()`).
 */
export function createObjectIndex(
  paths: AppPaths,
  clock: Clock,
  options: ObjectIndexOptions = {}
): ObjectIndex {
  const file = paths.indexFile
  const db = options.database ?? openAppDatabase(paths.databaseFile)
  const ownsDatabase = options.database === undefined
  let objects: ObjectRecord[] = []
  /**
   * D106: normalized-path / id lookups.
   *
   * `normalizeLocalPath` calls `realpathSync.native` (~55µs on Windows). Doing
   * that for every stored object inside `findByPath` turned a workspace scan into
   * O(entries × objects) realpath syscalls (≈5s for 400 libraries). Build these
   * maps once and keep them current instead; `findByPath` then costs one realpath
   * for the input plus a Map lookup.
   */
  let byId: Map<string, ObjectRecord> | null = null
  let byPath: Map<string, string> | null = null

  function ensureLookups(): { byId: Map<string, ObjectRecord>; byPath: Map<string, string> } {
    if (byId === null || byPath === null) {
      byId = new Map()
      byPath = new Map()
      for (const record of objects) {
        byId.set(record.id, record)
        byPath.set(normalizeLocalPath(record.path), record.id)
      }
    }
    return { byId, byPath }
  }

  function invalidateLookups(): void {
    byId = null
    byPath = null
  }

  function rowsToObjects(): ObjectRecord[] {
    const rows = db.prepare('SELECT data FROM objects').all() as Array<{ data: string }>
    const loaded: ObjectRecord[] = []
    for (const row of rows) {
      try {
        const record = coerceRecord(JSON.parse(row.data))
        if (record) loaded.push(record)
      } catch {
        // A single broken row must not hide the rest.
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
    let doc: IndexDocument | null = null
    try {
      doc = await readJsonStrict<IndexDocument>(file)
    } catch (error) {
      options.onCorrupt?.(error)
      await backupLegacy('.bad')
      return
    }
    if (doc === null || doc === undefined) return
    if (typeof doc !== 'object' || !Array.isArray((doc as IndexDocument).objects)) {
      options.onCorrupt?.(new Error('index.json: objects is not an array'))
      await backupLegacy('.bad')
      return
    }
    const records: ObjectRecord[] = []
    for (const entry of (doc as IndexDocument).objects) {
      const record = coerceRecord(entry)
      if (record) records.push(record)
    }
    const insert = db.prepare('INSERT OR REPLACE INTO objects(id, path, data) VALUES (?, ?, ?)')
    withTransaction(db, () => {
      for (const record of records) insert.run(record.id, record.path, JSON.stringify(toStored(record)))
    })
    await backupLegacy('.migrated')
  }

  const index: ObjectIndex = {
    async load(): Promise<void> {
      objects = rowsToObjects()
      if (objects.length === 0) {
        await migrateLegacyJson()
        objects = rowsToObjects()
      }
      invalidateLookups()
    },

    list(): ObjectRecord[] {
      return objects.slice()
    },

    get(id: string): ObjectRecord | undefined {
      return ensureLookups().byId.get(id)
    },

    findByPath(input: string): ObjectRecord | undefined {
      const lookups = ensureLookups()
      const id = lookups.byPath.get(normalizeLocalPath(input))
      return id === undefined ? undefined : lookups.byId.get(id)
    },

    findByRemote(owner: string, repo: string): ObjectRecord | undefined {
      const key = remoteKeyOf(owner, repo)
      return objects.find((entry) => {
        const candidates = [entry.remote, entry.target]
        return candidates.some((remoteInfo) => remoteInfo && remoteKeyOf(remoteInfo.owner, remoteInfo.repo) === key)
      })
    },

    async add(record: ObjectRecord): Promise<ObjectRecord> {
      const existingByPath = index.findByPath(record.path)
      if (existingByPath) {
        throw new YichuanError('invalid_request', `该路径已登记（${existingByPath.name}）。`, {
          detail: `path: ${record.path}`
        })
      }
      if (objects.some((entry) => entry.id === record.id)) {
        throw new YichuanError('invalid_request', '对象标识冲突，请重试。', { detail: `id: ${record.id}` })
      }
      if (record.kind === 'repo' && record.remote) {
        const existing = index.findByRemote(record.remote.owner, record.remote.repo)
        if (existing && existing.kind === 'repo') {
          throw new YichuanError('invalid_request', `该仓库已登记（${existing.name}）。`, {
            detail: `remote: ${record.remote.owner}/${record.remote.repo}`
          })
        }
      }
      const next: ObjectRecord = {
        ...record,
        bases: { ...record.bases },
        remoteKey: record.remote ? remoteKeyOf(record.remote.owner, record.remote.repo) : record.remoteKey
      }
      db.prepare('INSERT INTO objects(id, path, data) VALUES (?, ?, ?)').run(
        next.id,
        next.path,
        JSON.stringify(toStored(next))
      )
      objects.push(next)
      if (byId !== null && byPath !== null) {
        byId.set(next.id, next)
        byPath.set(normalizeLocalPath(next.path), next.id)
      }
      return next
    },

    async update(id: string, patch: Partial<ObjectRecord>): Promise<ObjectRecord> {
      const position = objects.findIndex((entry) => entry.id === id)
      if (position < 0) {
        throw new YichuanError('invalid_request', '对象不存在或已被移除。', { detail: `id: ${id}` })
      }
      const current = objects[position] as ObjectRecord
      const next: ObjectRecord = { ...current, ...patch, id: current.id }
      db.prepare('UPDATE objects SET path = ?, data = ? WHERE id = ?').run(
        next.path,
        JSON.stringify(toStored(next)),
        id
      )
      objects[position] = next
      if (byId !== null && byPath !== null) {
        byId.set(id, next)
        byPath.delete(normalizeLocalPath(current.path))
        byPath.set(normalizeLocalPath(next.path), id)
      }
      return next
    },

    async remove(id: string): Promise<void> {
      const position = objects.findIndex((entry) => entry.id === id)
      if (position < 0) {
        throw new YichuanError('invalid_request', '对象不存在或已被移除。', { detail: `id: ${id}` })
      }
      const current = objects[position] as ObjectRecord
      db.prepare('DELETE FROM objects WHERE id = ?').run(id)
      objects.splice(position, 1)
      if (byId !== null && byPath !== null) {
        byId.delete(id)
        byPath.delete(normalizeLocalPath(current.path))
      }
    },

    async touch(id: string, at?: number): Promise<void> {
      await index.update(id, { lastActivityAt: at ?? clock.now() })
    },

    async save(): Promise<void> {
      // SQLite writes are durable at statement level; kept for the port.
    },

    close(): void {
      if (ownsDatabase) db.close()
    }
  }

  return index
}

/** Exported for scanner/tests: is `child` strictly inside `parent`? */
export { isInsidePath }
