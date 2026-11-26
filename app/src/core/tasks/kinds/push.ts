/**
 * `push` uplink (OPERATIONS.md §4.1, FUNCTIONS F17).
 *
 * APP side: D55 precheck → incremental bundle → package → (engine uploads and
 * dispatches). The precheck is the important part: refs that are doomed
 * (remote ahead, base object missing locally) fail here without spending an
 * OD transfer or a dispatch.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { YichuanError } from '../../errors'
import { PKG_BUNDLE, PKG_PAYLOAD_DIR, odInPath } from '../../protocol'
import type { KindContext, TaskPlan } from '../types'
import { packageDirOf } from '../types'
import type { TaskRecord } from '../../types'
import {
  attachOdToken,
  buildManifest,
  buildUplinkPackage,
  ensureYichuanError,
  fullRef,
  manifestTarget,
  readRemoteSha,
  optionsOf,
  resolvePat,
  sealWithRelayKey
} from './common'

export async function preparePush(ctx: KindContext, task: TaskRecord): Promise<TaskPlan> {
  const object = task.objectId ? ctx.deps.index.get(task.objectId) : undefined
  if (!object) throw new YichuanError('invalid_request', '对象不存在或已被移除。', { action: 'check_target' })
  const target = task.target
  if (!target) throw new YichuanError('invalid_request', '该对象尚未关联远端仓库。', { action: 'check_target' })
  const ref = fullRef(target.ref) ?? target.ref
  // D70: a branch may be mapped to a differently-named remote branch; local git
  // operations then resolve the local ref instead of the remote name.
  const localRef = optionsOf(task).localRef ?? ref

  if (!(await ctx.deps.git.isRepo(object.path))) {
    throw new YichuanError('local_git', '本地目录不是 git 仓库，无法推送。', { action: 'fix_workspace' })
  }
  const head = await ctx.deps.git.revParse(object.path, localRef)
  if (!head) {
    throw new YichuanError('invalid_request', `本地分支 ${localRef.replace(/^refs\/heads\//, '')} 不存在或没有提交，无法推送。`, {
      action: 'fix_local_repo'
    })
  }

  // ---- D55 precheck: read the remote ref before spending a transfer -------
  const reading = await readRemoteSha(ctx, { ...target, ref })
  if (!reading.ok) throw reading.error ?? new YichuanError('network', '无法读取远端仓库状态，请稍后重试。')
  const remoteSha = reading.sha

  if (remoteSha && remoteSha === head) {
    // F26: the remote already is at the target — success without a run.
    return {
      manifest: null,
      packagePath: null,
      odIn: null,
      odOut: null,
      base: remoteSha,
      targetSha: head,
      outcome: {
        state: 'done',
        note: '远端已是最新，无需推送。',
        bases: { [ref]: head },
        objectPatch: { lastActivityAt: ctx.clock.now() }
      }
    }
  }

  if (remoteSha && !(await ctx.deps.git.catFileExists(object.path, remoteSha).catch(() => false))) {
    return {
      manifest: null,
      packagePath: null,
      odIn: null,
      odOut: null,
      base: remoteSha,
      targetSha: head,
      outcome: {
        state: 'failed',
        error: {
          class: 'diverged',
          message: '远端有本机没有的提交，请先拉取。',
          action: 'pull_first'
        },
        bases: { [ref]: remoteSha }
      }
    }
  }

  const base = remoteSha ?? object.bases[ref] ?? null
  if (base && !(await ctx.deps.git.catFileExists(object.path, base).catch(() => false))) {
    return {
      manifest: null,
      packagePath: null,
      odIn: null,
      odOut: null,
      base,
      targetSha: head,
      outcome: {
        state: 'failed',
        error: {
          class: 'diverged',
          message: '记录的基点提交已不在本地，请先拉取后再推送。',
          action: 'pull_first'
        }
      }
    }
  }

  const depth = base ? (await ctx.deps.git.revListCount(object.path, `${base}..${head}`).catch(() => 1)) + 1 : null

  // ---- credentials (D37/F17: push always needs a target credential) ------
  const pushPat = await resolvePat(ctx, ['repo.push'])
  if (!pushPat) {
    throw new YichuanError('not_configured', '尚未配置推送凭据。请到 设置 → 账号 完成配置。', {
      action: 'open_settings',
      detail: 'missing: repo.push'
    })
  }
  const credential = await sealWithRelayKey(ctx, pushPat)

  // ---- bundle -------------------------------------------------------------
  const pkgDir = packageDirOf(ctx.deps, task.id)
  const payloadDir = path.join(pkgDir, PKG_PAYLOAD_DIR)
  await fs.rm(pkgDir, { recursive: true, force: true }).catch(() => undefined)
  await fs.mkdir(payloadDir, { recursive: true })
  const bundlePath = path.join(pkgDir, PKG_BUNDLE)
  const range = base ? `${base}..${localRef}` : localRef
  try {
    await ctx.deps.git.bundleCreate(object.path, bundlePath, range)
  } catch (error) {
    const normalized = ensureYichuanError(error, 'local_git')
    throw new YichuanError('local_git', '生成 git bundle 失败，请检查仓库状态。', {
      action: 'fix_local_repo',
      detail: normalized.message
    })
  }

  // ---- manifest -----------------------------------------------------------
  const manifest = buildManifest(ctx, {
    txn: task.id,
    kind: 'push',
    target: manifestTarget(target),
    base,
    depth,
    credential,
    odIn: odInPath(task.id),
    odOut: null,
    author: null,
    options: { force: task.options.force === true }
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
    targetSha: head
  }
}
