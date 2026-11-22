/**
 * Local object index (DESIGN.md §4.5, D27–D29/D34).
 *
 * `index.json` is the answer to "which repos and publish directories does this
 * machine manage?". It is a plain JSON document, written atomically, and it is
 * deliberately dumb: no derived state, no probes — everything that can be
 * recomputed lives outside (see `lastProbe`, which is a cache).
 *
 * Invariants:
 *  - one object per normalized local path,
 *  - one `repo` object per remote (a directory object may point wherever it
 *    likes — the same remote can be a push target for several snapshots),
 *  - a corrupt file never blocks the app: it is renamed to `index.json.bad`
 *    and an empty index is used.
 */

import { promises as fs, realpathSync } from 'node:fs'
import * as path from 'node:path'
import type { AppPaths, Clock, ObjectIndex } from '../ports'
import type { ObjectRecord } from '../types'
import { INDEX_SCHEMA } from '../types'
import { BighubError } from '../errors'
import { ensureDir, readJsonStrict, writeJsonAtomic } from '../util/json'

interface IndexDocument {
  schema: number
  objects: ObjectRecord[]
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
  if (raw.kind !== 'repo' && raw.kind !== 'dir') return null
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
  return {
    id: raw.id,
    kind: raw.kind,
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
    addedAt: typeof raw.addedAt === 'number' ? raw.addedAt : now,
    lastActivityAt: typeof raw.lastActivityAt === 'number' ? raw.lastActivityAt : now,
    lastProbe: (raw.lastProbe ?? null) as ObjectRecord['lastProbe'],
    credentialMode: raw.credentialMode === 'anonymous' ? 'anonymous' : 'account',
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
  let objects: ObjectRecord[] = []

  async function backupCorrupt(): Promise<void> {
    try {
      const stat = await fs.stat(file).catch(() => null)
      if (!stat) return
      await fs.rename(file, `${file}.bad`)
    } catch {
      // If even the rename fails there is nothing useful left to do.
    }
  }

  async function persist(): Promise<void> {
    await ensureDir(path.dirname(file))
    await writeJsonAtomic(file, { schema: INDEX_SCHEMA, objects } satisfies IndexDocument)
  }

  // Serialize writes: engine tick + drive may update different objects at the
  // same time; two concurrent atomic renames of index.json can fail on Windows.
  let writeChain: Promise<void> = Promise.resolve()
  function persistSerialized(): Promise<void> {
    const snapshot: IndexDocument = { schema: INDEX_SCHEMA, objects: objects.slice() }
    const run = writeChain.then(async () => {
      await ensureDir(path.dirname(file))
      await writeJsonAtomic(file, snapshot)
    })
    writeChain = run.catch(() => undefined)
    return run
  }

  const index: ObjectIndex = {
    async load(): Promise<void> {
      objects = []
      await ensureDir(path.dirname(file)).catch(() => undefined)
      try {
        const doc = await readJsonStrict<IndexDocument>(file)
        if (doc === null || doc === undefined) {
          // No file yet, or the platform already backed up a corrupt file.
          return
        }
        if (typeof doc !== 'object' || !Array.isArray((doc as IndexDocument).objects)) {
          throw new Error('index.json: objects is not an array')
        }
        const coerced: ObjectRecord[] = []
        for (const entry of (doc as IndexDocument).objects) {
          const record = coerceRecord(entry)
          if (record) coerced.push(record)
        }
        objects = coerced
      } catch (error) {
        options.onCorrupt?.(error)
        await backupCorrupt()
        objects = []
      }
    },

    list(): ObjectRecord[] {
      return objects.slice()
    },

    get(id: string): ObjectRecord | undefined {
      return objects.find((entry) => entry.id === id)
    },

    findByPath(input: string): ObjectRecord | undefined {
      const wanted = normalizeLocalPath(input)
      return objects.find((entry) => normalizeLocalPath(entry.path) === wanted)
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
        throw new BighubError('invalid_request', `该路径已登记（${existingByPath.name}），请勿重复添加。`, {
          detail: `path: ${record.path}`
        })
      }
      if (objects.some((entry) => entry.id === record.id)) {
        throw new BighubError('invalid_request', '对象标识冲突，请重试。', { detail: `id: ${record.id}` })
      }
      if (record.kind === 'repo' && record.remote) {
        const existing = index.findByRemote(record.remote.owner, record.remote.repo)
        if (existing && existing.kind === 'repo') {
          throw new BighubError('invalid_request', `该仓库已登记（${existing.name}），请勿重复添加。`, {
            detail: `remote: ${record.remote.owner}/${record.remote.repo}`
          })
        }
      }
      const next: ObjectRecord = {
        ...record,
        bases: { ...record.bases },
        remoteKey: record.remote ? remoteKeyOf(record.remote.owner, record.remote.repo) : record.remoteKey
      }
      objects.push(next)
      await persistSerialized()
      return next
    },

    async update(id: string, patch: Partial<ObjectRecord>): Promise<ObjectRecord> {
      const position = objects.findIndex((entry) => entry.id === id)
      if (position < 0) {
        throw new BighubError('invalid_request', '对象不存在或已被移除。', { detail: `id: ${id}` })
      }
      const current = objects[position] as ObjectRecord
      const next: ObjectRecord = { ...current, ...patch, id: current.id }
      objects[position] = next
      await persistSerialized()
      return next
    },

    async remove(id: string): Promise<void> {
      const position = objects.findIndex((entry) => entry.id === id)
      if (position < 0) {
        throw new BighubError('invalid_request', '对象不存在或已被移除。', { detail: `id: ${id}` })
      }
      objects.splice(position, 1)
      await persistSerialized()
    },

    async touch(id: string, at?: number): Promise<void> {
      await index.update(id, { lastActivityAt: at ?? clock.now() })
    },

    async save(): Promise<void> {
      await persistSerialized()
    }
  }

  return index
}

/** Exported for scanner/tests: is `child` strictly inside `parent`? */
export { isInsidePath }
