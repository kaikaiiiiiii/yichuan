/**
 * `fetch` downlink (OPERATIONS.md §4.2, FUNCTIONS F15/F16, D49/D52).
 *
 * APP side: dispatch (no package), then download the result package, apply the
 * bundle to the standard remote-tracking refs and — only for the current
 * branch — merge exactly like `git pull` (D52). A clone is the same task with
 * a `destination` and no indexed object (F15).
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { ObjectRecord } from '../../types'
import { YichuanError } from '../../errors'
import { PKG_BUNDLE, odOutPath } from '../../protocol'
import { newObjectId } from '../../util/ids'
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
  sealWithRelayKey,
  shortRef
} from './common'

export async function prepareFetch(ctx: KindContext, task: TaskRecord): Promise<TaskPlan> {
  const object = task.objectId ? ctx.deps.index.get(task.objectId) : undefined
  let target = task.target
  if (!target) throw new YichuanError('invalid_request', '拉取目标缺失，请检查对象或目标地址。', { action: 'check_target' })
  const requestedRef = target.ref.trim()
  let ref = fullRef(requestedRef) ?? requestedRef
  let targetPatch: Partial<TaskRecord> | undefined
  if (requestedRef === 'HEAD' || requestedRef === '') {
    // Clone/export without an explicit branch: ask the remote for its default.
    ref = await resolveDefaultBranch(ctx, target)
    target = { ...target, ref }
    targetPatch = { target }
  }

  // A clone may ask for several branches at once (context menu → 克隆所有分支):
  // the relay bundles every requested head, the apply step maps them all to
  // refs/remotes/origin/*.
  const requestedRefs = Array.isArray(optionsOf(task).refs)
    ? (optionsOf(task).refs as unknown[]).map((entry) => fullRef(String(entry))).filter((entry): entry is string => entry !== null)
    : []
  const refs = requestedRefs.length > 0 ? requestedRefs : [ref]

  const base = object?.bases[ref] ?? null
  // D3: public repos work anonymously; a missing pull PAT is not an error here.
  const pullPat = await resolvePat(ctx, ['repo.pull'])
  const credential = pullPat ? await sealWithRelayKey(ctx, pullPat) : null

  const manifest = buildManifest(ctx, {
    txn: task.id,
    kind: 'fetch',
    target: manifestTarget(target),
    base,
    depth: null,
    credential,
    odIn: null,
    odOut: odOutPath(task.id),
    author: null,
    options: { refs }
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

function cloneObjectRecord(input: {
  destination: string
  target: { owner: string; repo: string; url: string }
  ref: string
  branch: string
  sha: string | null
  now: number
}): ObjectRecord {
  return {
    id: newObjectId(input.now),
    kind: 'repo',
    name: path.basename(input.destination) || `${input.target.owner}-${input.target.repo}`,
    path: input.destination,
    remote: { owner: input.target.owner, repo: input.target.repo, url: input.target.url },
    target: null,
    bases: input.sha ? { [input.ref]: input.sha } : {},
    currentBranch: input.branch,
    addedAt: input.now,
    lastActivityAt: input.now,
    lastProbe: null,
    credentialMode: 'account',
    remoteKey: `${input.target.owner}/${input.target.repo}`.toLowerCase()
  }
}

async function applyClone(
  ctx: KindContext,
  task: TaskRecord,
  result: ResultPackage,
  bundlePath: string
): Promise<ApplyOutcome> {
  const target = task.target
  if (!target) {
    return { state: 'invalid', error: { class: 'invalid_request', message: '克隆目标缺失。', action: 'check_target' } }
  }
  const destination = optionsOf(task).destination
  if (!destination) {
    return { state: 'invalid', error: { class: 'invalid_request', message: '克隆目录缺失。', action: 'check_target' } }
  }
  const ref = fullRef(target.ref) ?? target.ref
  const branch = shortRef(ref)
  const sha = result.status?.sha ?? null
  const now = ctx.clock.now()

  try {
    const alreadyRepo = await ctx.deps.git.isRepo(destination).catch(() => false)
    if (!alreadyRepo) {
      await ctx.deps.git.init(destination)
      await ctx.deps.git.addRemote(destination, 'origin', target.url)
    }
    await ctx.deps.git.fetchBundleIntoNewRepo(destination, bundlePath)

    // Check out the branch; fall back to the remote-tracking ref / sha for odd
    // repositories (e.g. the remote's default branch differs from the request).
    try {
      await ctx.deps.git.checkout(destination, branch)
    } catch {
      try {
        await ctx.deps.git.checkout(destination, `refs/remotes/origin/${branch}`)
      } catch {
        const fallback = sha ?? (await ctx.deps.git.revParse(destination, `refs/remotes/origin/${branch}`).catch(() => null))
        if (fallback) await ctx.deps.git.checkout(destination, fallback)
      }
    }

    // D70: record the explicit mapping so the branch counts as tracked and can
    // take part in later syncs.
    await ctx.deps.git.setUpstream(destination, branch).catch(() => undefined)

    const headSha = (await ctx.deps.git.headSha(destination).catch(() => null)) ?? sha
    const bases = headSha ? { [ref]: headSha } : {}
    const creating = !task.objectId
    return {
      state: 'done',
      bases,
      targetSha: headSha,
      note: `已克隆到 ${destination}`,
      ...(creating
        ? { newObject: cloneObjectRecord({ destination, target, ref, branch, sha: headSha, now }) }
        : { objectPatch: { bases, currentBranch: branch, lastActivityAt: now } })
    }
  } catch (error) {
    return {
      state: 'failed',
      error: {
        class: 'local_git',
        message: '克隆失败：无法写入本地目录，请检查路径与权限。',
        action: 'fix_workspace',
        detail: error instanceof Error ? error.message : String(error)
      }
    }
  }
}

export async function applyFetch(ctx: KindContext, task: TaskRecord, result: ResultPackage): Promise<ApplyOutcome> {
  const status = result.status
  if (!status) {
    return {
      state: 'invalid',
      error: { class: 'package_corrupt', message: '结果包缺少 status.json。', action: 'retry' }
    }
  }
  const target = task.target
  if (!target) {
    return { state: 'invalid', error: { class: 'invalid_request', message: '拉取目标缺失。', action: 'check_target' } }
  }
  const bundlePath = path.join(result.resultDir, PKG_BUNDLE)
  if (!(await pathExists(bundlePath))) {
    return {
      state: 'invalid',
      error: { class: 'package_corrupt', message: '结果包中缺少 bundle，请重发。', action: 'retry' }
    }
  }

  if (optionsOf(task).destination) return applyClone(ctx, task, result, bundlePath)

  const object = task.objectId ? ctx.deps.index.get(task.objectId) : undefined
  if (!object) {
    return { state: 'invalid', error: { class: 'invalid_request', message: '对象不存在或已被移除。', action: 'check_target' } }
  }

  const ref = fullRef(target.ref) ?? target.ref
  const branch = shortRef(ref)
  const now = ctx.clock.now()

  try {
    await ctx.deps.git.fetchBundle(object.path, bundlePath, ['+refs/heads/*:refs/remotes/origin/*'])
  } catch (error) {
    return {
      state: 'failed',
      error: {
        class: 'local_git',
        message: '应用 bundle 失败，请检查本地仓库状态。',
        action: 'fix_local_repo',
        detail: error instanceof Error ? error.message : String(error)
      }
    }
  }

  const remoteSha =
    status.sha ?? (await ctx.deps.git.revParse(object.path, `refs/remotes/origin/${branch}`).catch(() => null))
  const bases = remoteSha ? { ...object.bases, [ref]: remoteSha } : { ...object.bases }

  // D52: current branch behaves like `git pull` (fetch + merge); others only
  // move the remote-tracking ref. D70: a mapped branch merges into its local
  // branch even when the remote branch is named differently.
  const mergeInto = optionsOf(task).mergeInto ?? branch
  if (object.currentBranch && object.currentBranch === mergeInto) {
    const merge = await ctx.deps.git.merge(object.path, `refs/remotes/origin/${branch}`).catch((error) => ({
      code: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error)
    }))
    if (merge.code !== 0) {
      return {
        state: 'failed',
        error: {
          class: 'merge_conflict',
          message: '拉取后合并产生冲突，请在本地解决后继续。',
          action: 'fix_local_repo',
          detail: merge.stderr.slice(0, 2000)
        },
        bases,
        applied: { branch, merge: 'merge', conflict: true },
        objectPatch: { bases, lastActivityAt: now }
      }
    }
    const after = await ctx.deps.git.headSha(object.path).catch(() => null)
    const fastForward = Boolean(after && remoteSha && after === remoteSha)
    return {
      state: 'done',
      bases,
      targetSha: remoteSha,
      applied: { branch, merge: fastForward ? 'fast_forward' : 'merge', conflict: false },
      objectPatch: { bases, lastActivityAt: now },
      note: fastForward ? '已快进到远端最新。' : '已合并远端更新。'
    }
  }

  return {
    state: 'done',
    bases,
    targetSha: remoteSha,
    applied: { branch, merge: 'none', conflict: false },
    objectPatch: { bases, lastActivityAt: now },
    note: '已更新远端跟踪 ref。'
  }
}

/** Remove a clone placeholder after a failed clone (F15: 失败→删除占位目录). */
export async function removeClonePlaceholder(ctx: KindContext, task: TaskRecord): Promise<void> {
  const destination = optionsOf(task).destination
  if (!destination || optionsOf(task).createdPlaceholder !== true) return
  try {
    const entries = await fs.readdir(destination)
    if (entries.every((name) => name === '.git')) {
      await fs.rm(destination, { recursive: true, force: true })
    }
  } catch {
    // best effort only
  }
}
