/**
 * `export` downlink (OPERATIONS.md §4.4, FUNCTIONS F21).
 *
 * The relay ships `payload/files.tar`; APP extracts it into a plain directory
 * (no `.git`). The destination is the dir object's own path or an explicit
 * request destination.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { YichuanError } from '../../errors'
import { PKG_FILES_TAR, odOutPath } from '../../protocol'
import type { ApplyOutcome, KindContext, ResultPackage, TaskPlan } from '../types'
import type { TaskRecord } from '../../types'
import {
  attachOdToken,
  buildManifest,
  fullRef,
  manifestTarget,
  optionsOf,
  pathExists,
  resolveDefaultBranch,
  resolvePat,
  sealWithRelayKey
} from './common'

export async function prepareExport(ctx: KindContext, task: TaskRecord): Promise<TaskPlan> {
  const object = task.objectId ? ctx.deps.index.get(task.objectId) : undefined
  let target = task.target
  if (!target) throw new YichuanError('invalid_request', '导出目标缺失，请检查目标仓库与分支。', { action: 'check_target' })
  let ref = fullRef(target.ref) ?? target.ref
  const requestedRef = target.ref.trim()
  let targetPatch: Partial<TaskRecord> | undefined
  if (requestedRef === 'HEAD' || requestedRef === '') {
    ref = await resolveDefaultBranch(ctx, target)
    target = { ...target, ref }
    targetPatch = { target }
  }
  const base = object?.bases[ref] ?? null

  const pullPat = await resolvePat(ctx, ['repo.pull'])
  const credential = pullPat ? await sealWithRelayKey(ctx, pullPat) : null

  const manifest = buildManifest(ctx, {
    txn: task.id,
    kind: 'export',
    target: manifestTarget(target),
    base,
    depth: null,
    credential,
    odIn: null,
    odOut: odOutPath(task.id),
    author: null,
    options: { refs: [ref] }
  })
  await attachOdToken(ctx, manifest)

  return {
    manifest,
    packagePath: null,
    odIn: null,
    odOut: odOutPath(task.id),
    base,
    targetSha: null,
    ...(targetPatch ? { patch: targetPatch } : {})
  }
}

export async function applyExport(ctx: KindContext, task: TaskRecord, result: ResultPackage): Promise<ApplyOutcome> {
  const object = task.objectId ? ctx.deps.index.get(task.objectId) : undefined
  const destination = optionsOf(task).destination ?? (object && object.kind === 'dir' ? object.path : null)
  if (!destination) {
    return {
      state: 'invalid',
      error: { class: 'invalid_request', message: '未指定导出目录。', action: 'check_target' }
    }
  }
  if (!result.status) {
    return { state: 'invalid', error: { class: 'package_corrupt', message: '结果包缺少 status.json。', action: 'retry' } }
  }

  const filesTar = path.join(result.resultDir, PKG_FILES_TAR)
  if (!(await pathExists(filesTar))) {
    return {
      state: 'invalid',
      error: { class: 'package_corrupt', message: '结果包中缺少文件树，请重发。', action: 'retry' }
    }
  }

  try {
    await fs.mkdir(destination, { recursive: true })
    await ctx.deps.archive.extract(filesTar, destination)
  } catch (error) {
    return {
      state: 'failed',
      error: {
        class: 'local_git',
        message: '导出失败：无法写入目标目录，请检查路径与权限。',
        action: 'fix_workspace',
        detail: error instanceof Error ? error.message : String(error)
      }
    }
  }

  return { state: 'done', note: `已导出到 ${destination}` }
}
