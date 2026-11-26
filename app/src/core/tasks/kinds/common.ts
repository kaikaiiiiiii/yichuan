/**
 * Shared plumbing for the task kinds (push / snapshot / fetch / export /
 * doctor). Everything here is stateless: package layout, manifest assembly,
 * credential sealing, remote-ref reading and error vocabulary.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { ErrorClass, PermissionItem, TaskError, TaskPackageInfo, TaskRecord, TaskTarget, RemoteInfo } from '../../types'
import { APP_VERSION } from '../../types'
import type { ManifestAuthor, ManifestOd, ManifestOptions, ManifestTarget, TaskManifest } from '../../protocol'
import { MANIFEST_SCHEMA, PKG_MANIFEST } from '../../protocol'
import { YichuanError, DEFAULT_ACTION, classifyNetworkError, isYichuanError, toYichuanError } from '../../errors'
import { sealString } from '../../crypto/seal'
import { sha256File } from '../../util/sha256'
import { ensureDir, writeJsonAtomic } from '../../util/json'
import type { EngineTaskOptions, KindContext } from '../types'
import { packageDirOf, packageFileOf } from '../types'

// ---------------------------------------------------------------------------
// Refs & strings
// ---------------------------------------------------------------------------

/** `main` → `refs/heads/main`; already-full refs pass through. */
export function fullRef(ref: string | null | undefined): string | null {
  if (!ref || ref.trim().length === 0) return null
  const value = ref.trim()
  if (value.startsWith('refs/')) return value
  return `refs/heads/${value}`
}

/** `refs/heads/main` → `main`. */
export function shortRef(ref: string | null | undefined): string {
  if (!ref) return ''
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
  if (ref.startsWith('refs/')) return ref.slice('refs/'.length)
  return ref
}

export function refOfBranch(branch: string): string {
  return `refs/heads/${branch}`
}

export function isoAt(ms: number): string {
  return new Date(ms).toISOString()
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms))
    timer.unref?.()
  })
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

export function optionsOf(task: TaskRecord): EngineTaskOptions {
  return (task.options ?? {}) as unknown as EngineTaskOptions
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const RELAY_CLASS_MESSAGES: Record<ErrorClass, string> = {
  auth: '凭据无效或权限不足，请检查账号设置。',
  target_not_found: '目标仓库或分支不存在，请检查地址。',
  non_fast_forward: '远端分支已被更新，请先拉取。',
  package_corrupt: '任务包损坏或校验失败，请重发。',
  od_error: 'OneDrive 读写失败，请稍后重试。',
  unsupported_schema: '替身版本过旧，不支持该任务，请升级替身。',
  unsupported_kind: '替身不支持该任务类型，请升级替身。',
  timeout: '任务执行超时，请重试或拆分任务。',
  internal: '替身执行失败，请导出日志后排查。',
  network: '网络请求失败，请检查网络后重试。',
  not_configured: '尚未完成必要配置，请到设置中补全。',
  invalid_request: '请求不合法。',
  quota_exceeded: 'OneDrive 空间不足，请清理云端任务包。',
  ref_not_found: '远端分支不存在，请检查目标分支。',
  diverged: '本地与远端已分叉，请先拉取并处理合并。',
  merge_conflict: '合并产生冲突，请在本地解决后重试。',
  local_git: '本地 git 操作失败，请检查仓库状态。',
  unsupported: '不支持的操作。'
}

export function defaultMessageForClass(errorClass: ErrorClass): string {
  return RELAY_CLASS_MESSAGES[errorClass] ?? RELAY_CLASS_MESSAGES.internal
}

/** Turn a relay `status.json` into the task error vocabulary (OPERATIONS.md §7). */
export function errorFromRelayStatus(status: { error_class: ErrorClass | null; message: string | null }): TaskError {
  const errorClass: ErrorClass = status.error_class ?? 'internal'
  return {
    class: errorClass,
    message: status.message && status.message.trim().length > 0 ? status.message : defaultMessageForClass(errorClass),
    action: DEFAULT_ACTION[errorClass] ?? 'retry'
  }
}

export function toTaskError(error: unknown, fallback: ErrorClass = 'internal'): TaskError {
  if (isYichuanError(error)) return error.toTaskError()
  const normalized = toYichuanError(error, fallback)
  return normalized.toTaskError()
}

/** Convert any thrown value into a YichuanError (never returns a raw Error). */
export function ensureYichuanError(error: unknown, fallback: ErrorClass = 'internal'): YichuanError {
  return isYichuanError(error) ? error : toYichuanError(error, fallback)
}

// ---------------------------------------------------------------------------
// Credentials / tokens
// ---------------------------------------------------------------------------

/** First PAT covering any of `items`, or null (D43 allows many items ↔ one PAT). */
export async function resolvePat(ctx: KindContext, items: PermissionItem[]): Promise<string | null> {
  for (const item of items) {
    try {
      const pat = await (ctx.patManager ?? ctx.deps.patManager).resolve(item)
      if (pat) return pat
    } catch (error) {
      ctx.logger.debug('engine', `凭据解析失败：${item}`, { error: ensureYichuanError(error).message })
    }
  }
  return null
}

/** Seal a string with the permanent relay key (D14/D4). */
export async function sealWithRelayKey(ctx: KindContext, plaintext: string): Promise<string> {
  const key = await (ctx.clients ?? ctx.deps.clients).yicKey()
  return sealString(key, plaintext)
}

function requirePat(pat: string | null, item: PermissionItem): string {
  if (pat) return pat
  const names: Record<string, string> = {
    'repo.push': '推送权限',
    'repo.dispatch': '派发权限',
    'github.read': '读取权限',
    'repo.pull': '拉取权限'
  }
  throw new YichuanError('not_configured', `尚未配置 GitHub ${names[item] ?? '凭据'}。请到 设置 → 账号 完成配置。`, {
    action: 'open_settings',
    detail: `missing: ${item}`
  })
}

/** PAT for sending a downlink manifest to the relay (repo.dispatch). */
export async function requireDispatchPat(ctx: KindContext): Promise<string> {
  return requirePat(await resolvePat(ctx, ['repo.dispatch']), 'repo.dispatch')
}

// ---------------------------------------------------------------------------
// Remote refs
// ---------------------------------------------------------------------------

export interface RemoteShaReading {
  ok: boolean
  sha: string | null
  error: YichuanError | null
}

/**
 * Read one remote ref: GitHub API first (read/pull PAT, anonymous public
 * fallback), `git ls-remote` second (DESIGN §5.7 / D41).
 */
export async function readRemoteSha(
  ctx: KindContext,
  target: Pick<RemoteInfo, 'owner' | 'repo' | 'url'> & { ref: string }
): Promise<RemoteShaReading> {
  let apiError: unknown = null
  try {
    const pat = await resolvePat(ctx, ['github.read', 'repo.pull'])
    const api = (ctx.clients ?? ctx.deps.clients).github(pat)
    const sha = await api.getRef(target.owner, target.repo, target.ref)
    return { ok: true, sha, error: null }
  } catch (error) {
    apiError = error
    ctx.logger.warn('engine', 'GitHub API 读取远端 ref 失败，退回 ls-remote', {
      ref: target.ref,
      error: ensureYichuanError(error).message
    })
  }

  const lsRemote = await ctx.deps.git.lsRemote(target.url).catch(() => null)
  if (lsRemote) {
    const found = lsRemote.find((entry) => entry.ref === target.ref)
    return { ok: true, sha: found?.sha ?? null, error: null }
  }

  const cause = apiError ?? new YichuanError('network', '無法读取远端 ref')
  const normalized = classifyNetworkError(cause)
  return {
    ok: false,
    sha: null,
    error: new YichuanError(normalized.errorClass, '无法读取远端仓库状态，请检查网络后重试。', {
      action: normalized.action,
      detail: normalized.detail
    })
  }
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export interface ManifestInput {
  txn: string
  kind: TaskManifest['kind']
  target: ManifestTarget | null
  base: string | null
  depth: number | null
  credential: string | null
  odIn: string | null
  odOut: string | null
  author: ManifestAuthor | null
  options: ManifestOptions
}

export function buildManifest(ctx: KindContext, input: ManifestInput): TaskManifest {
  const od: ManifestOd = {
    token: '',
    in: input.odIn,
    out: input.odOut
  }
  return {
    schema: MANIFEST_SCHEMA,
    txn: input.txn,
    kind: input.kind,
    target: input.target,
    base: input.base,
    depth: input.depth,
    credential: input.credential,
    od,
    package: null,
    author: input.author,
    options: input.options,
    app: { version: ctx.appVersion || APP_VERSION, created_at: isoAt(ctx.clock.now()) }
  }
}

/** Attach the sealed OneDrive access token to a manifest (D13/P5). */
export async function attachOdToken(ctx: KindContext, manifest: TaskManifest): Promise<TaskManifest> {
  const accessToken = await (ctx.clients ?? ctx.deps.clients).odAccessToken()
  manifest.od = { ...manifest.od, token: await sealWithRelayKey(ctx, accessToken) }
  return manifest
}

export async function writeManifest(packageDir: string, manifest: TaskManifest): Promise<void> {
  await ensureDir(packageDir)
  await writeJsonAtomic(path.join(packageDir, PKG_MANIFEST), manifest)
}

/** Wrapper value used to keep `TaskTarget` construction explicit at call sites. */
export function manifestTarget(target: TaskTarget): ManifestTarget {
  return { url: target.url, ref: target.ref }
}

// ---------------------------------------------------------------------------
// Uplink packaging
// ---------------------------------------------------------------------------

export interface UplinkPackage {
  packageInfo: TaskPackageInfo
  manifest: TaskManifest
}

/**
 * Write `manifest.json`, pack `<pkgDir>` into `<packagesDir>/<txn>.tar`,
 * compute the fingerprint and enforce `advanced.maxPackageBytes`.
 *
 * Note: the tar therefore contains the pre-fingerprint manifest (the
 * fingerprint cannot include itself). The authoritative manifest is always the
 * one carried in `YIC_TASK`; the in-package copy exists so a package can
 * identify itself (IMPLEMENTATION P4).
 */
export async function buildUplinkPackage(ctx: KindContext, task: TaskRecord, manifest: TaskManifest): Promise<UplinkPackage> {
  const pkgDir = packageDirOf(ctx.deps, task.id)
  const pkgFile = packageFileOf(ctx.deps, task.id)
  await ensureDir(pkgDir)
  await ensureDir(path.dirname(pkgFile))

  await writeManifest(pkgDir, manifest)
  await ctx.deps.archive.pack(pkgDir, pkgFile)

  const stat = await fs.stat(pkgFile)
  const sha256 = await sha256File(pkgFile)
  const maxBytes = ctx.deps.configStore.get().advanced.maxPackageBytes
  if (maxBytes > 0 && stat.size > maxBytes) {
    throw new YichuanError('quota_exceeded', `任务包过大（${formatBytes(stat.size)}），超过上限 ${formatBytes(maxBytes)}。`, {
      action: 'clear_quota',
      detail: `package ${stat.size} > max ${maxBytes}`
    })
  }

  const packageInfo: TaskPackageInfo = { path: pkgFile, size: stat.size, sha256 }
  const finalManifest: TaskManifest = {
    ...manifest,
    package: { name: path.basename(pkgFile), size: stat.size, sha256 }
  }
  // Keep a reference copy of the final manifest next to the payload (the tar
  // itself holds the placeholder copy; see the note above).
  await writeManifest(pkgDir, finalManifest)
  return { packageInfo, manifest: finalManifest }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/** Author identity for snapshot commits: git config, else the yichuan default. */
export async function resolveGitAuthor(ctx: KindContext, dir: string): Promise<ManifestAuthor> {
  const readConfig = async (key: string): Promise<string | null> => {
    const local = await ctx.deps.runner
      .run('git', ['-C', dir, 'config', key], { timeoutMs: 10_000 })
      .catch(() => null)
    if (local && local.code === 0 && local.stdout.trim().length > 0) return local.stdout.trim()
    const global = await ctx.deps.runner
      .run('git', ['config', '--global', key], { timeoutMs: 10_000 })
      .catch(() => null)
    if (global && global.code === 0 && global.stdout.trim().length > 0) return global.stdout.trim()
    return null
  }
  const name = (await readConfig('user.name')) ?? 'Yichuan'
  const email = (await readConfig('user.email')) ?? 'yichuan@localhost'
  return { name, email }
}

/** Resolve a `HEAD` sentinel to the remote default branch (F15/F21). */
export async function resolveDefaultBranch(
  ctx: KindContext,
  target: Pick<RemoteInfo, 'owner' | 'repo' | 'url'>
): Promise<string> {
  try {
    const pat = await resolvePat(ctx, ['github.read', 'repo.pull'])
    const api = (ctx.clients ?? ctx.deps.clients).github(pat)
    const repo = await api.getRepo(target.owner, target.repo)
    if (repo.defaultBranch) return `refs/heads/${repo.defaultBranch}`
  } catch (error) {
    ctx.logger.debug('engine', '读取默认分支失败，退回 ls-remote 推断', {
      error: ensureYichuanError(error).message
    })
  }
  const branches = await ctx.deps.git.lsRemote(target.url).catch(() => null)
  if (branches) {
    const heads = branches.filter((entry) => entry.ref.startsWith('refs/heads/'))
    const chosen =
      heads.find((entry) => entry.ref === 'refs/heads/main') ??
      heads.find((entry) => entry.ref === 'refs/heads/master') ??
      heads[0]
    if (chosen) return chosen.ref
  }
  return 'refs/heads/main'
}
