/**
 * `snapshot` uplink (OPERATIONS.md §4.3, FUNCTIONS F18–F20).
 *
 * A plain directory has no git history: APP packs the file tree, the relay
 * builds a deterministic commit (author + `options.created_at` come from APP,
 * never from the clock) and pushes it. Mirror vs overlay only affects the
 * relay; APP always sends the full snapshot.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { YichuanError } from '../../errors'
import { odInPath } from '../../protocol'
import type { KindContext, TaskPlan } from '../types'
import { packageDirOf } from '../types'
import type { TaskRecord } from '../../types'
import {
  attachOdToken,
  buildManifest,
  buildUplinkPackage,
  fullRef,
  isoAt,
  manifestTarget,
  resolveGitAuthor,
  resolvePat,
  sealWithRelayKey
} from './common'

/** Directories that must never end up in a published snapshot. */
const SNAPSHOT_EXCLUDES = new Set(['.git', '.yic'])

export async function prepareSnapshot(ctx: KindContext, task: TaskRecord): Promise<TaskPlan> {
  const object = task.objectId ? ctx.deps.index.get(task.objectId) : undefined
  if (!object) throw new YichuanError('invalid_request', '对象不存在或已被移除。', { action: 'check_target' })
  const target = task.target
  if (!target) throw new YichuanError('invalid_request', '该发布目录尚未关联目标仓库。', { action: 'check_target' })
  const ref = fullRef(target.ref) ?? target.ref

  const sourceStat = await fs.stat(object.path).catch(() => null)
  if (!sourceStat || !sourceStat.isDirectory()) {
    throw new YichuanError('invalid_request', '发布目录不存在，请检查本地路径。', { action: 'fix_workspace' })
  }

  // Publish always needs a write credential (D3/D37).
  const pushPat = await resolvePat(ctx, ['repo.push'])
  if (!pushPat) {
    throw new YichuanError('not_configured', '尚未配置发布凭据。请到 设置 → 账号 完成配置。', {
      action: 'open_settings',
      detail: 'missing: repo.push'
    })
  }
  const credential = await sealWithRelayKey(ctx, pushPat)

  const base = object.bases[ref] ?? null
  const author = await resolveGitAuthor(ctx, object.path)

  const pkgDir = packageDirOf(ctx.deps, task.id)
  await fs.rm(pkgDir, { recursive: true, force: true }).catch(() => undefined)
  const payloadDir = path.join(pkgDir, 'payload')
  const filesDir = path.join(payloadDir, 'files')
  await fs.mkdir(filesDir, { recursive: true })

  // Pack the source tree and unpack it into payload/files so the package keeps
  // the documented `payload/files/**` layout (not a nested tar).
  const tmpTar = path.join(payloadDir, 'files.tmp.tar')
  const entries = (await fs.readdir(object.path)).filter((name) => !SNAPSHOT_EXCLUDES.has(name))
  try {
    await ctx.deps.archive.pack(object.path, tmpTar, entries)
    await ctx.deps.archive.extract(tmpTar, filesDir)
  } catch (error) {
    throw new YichuanError('local_git', '打包发布目录失败，请检查目录是否可读。', {
      action: 'fix_workspace',
      detail: error instanceof Error ? error.message : String(error)
    })
  } finally {
    await fs.rm(tmpTar, { force: true }).catch(() => undefined)
  }

  const mode = task.options.mode === 'overlay' ? 'overlay' : 'mirror'
  const message = task.options.message ?? `Yichuan snapshot ${object.name}`
  const createdAt = task.options.createdAt ?? isoAt(task.createdAt)

  const manifest = buildManifest(ctx, {
    txn: task.id,
    kind: 'snapshot',
    target: manifestTarget(target),
    base,
    depth: null,
    credential,
    odIn: odInPath(task.id),
    odOut: null,
    author,
    options: {
      mode,
      message,
      force: task.options.force === true,
      created_at: createdAt
    }
  })
  await attachOdToken(ctx, manifest)

  const packaged = await buildUplinkPackage(ctx, task, manifest)
  return {
    manifest: packaged.manifest,
    packagePath: packaged.packageInfo.path,
    packageInfo: packaged.packageInfo,
    odIn: odInPath(task.id),
    odOut: null,
    base,
    // The resulting SHA cannot be known locally (the relay builds the commit).
    targetSha: null,
    patch: {
      author,
      options: { ...task.options, mode, message, createdAt }
    }
  }
}
