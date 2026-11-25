/**
 * `download` downlink (D68): fetch one absolute https URL through the relay and
 * write the bytes to a local path.
 *
 * The relay side is kind-agnostic: it just returns `payload/file.bin`. This kind
 * is the APP half of that contract — it exists so the app can pull files that
 * its own network cannot reach (avatars are the first user, but nothing here
 * knows what an avatar is).
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { YichuanError } from '../../errors'
import { odOutPath } from '../../protocol'
import type { ApplyOutcome, KindContext, ResultPackage, TaskPlan } from '../types'
import type { TaskRecord } from '../../types'
import { attachOdToken, buildManifest, optionsOf, pathExists } from './common'

/** Must match `relay/kinds/download.mjs`. */
export const DOWNLOAD_PAYLOAD_FILE = 'payload/file.bin'

function urlOf(task: TaskRecord): string {
  const raw = optionsOf(task).url
  return typeof raw === 'string' ? raw.trim() : ''
}

export async function prepareDownload(ctx: KindContext, task: TaskRecord): Promise<TaskPlan> {
  const url = urlOf(task)
  if (!/^https:\/\//u.test(url)) {
    throw new YichuanError('invalid_request', '下载地址必须是 https。', {
      action: 'check_target',
      detail: url
    })
  }
  const manifest = buildManifest(ctx, {
    txn: task.id,
    kind: 'download',
    target: null,
    base: null,
    depth: null,
    credential: null,
    odIn: null,
    odOut: odOutPath(task.id),
    author: null,
    options: { url }
  })
  await attachOdToken(ctx, manifest)

  return {
    manifest,
    packagePath: null,
    odIn: null,
    odOut: odOutPath(task.id),
    base: null,
    targetSha: null
  }
}

export async function applyDownload(ctx: KindContext, task: TaskRecord, result: ResultPackage): Promise<ApplyOutcome> {
  const destination = optionsOf(task).destination
  if (typeof destination !== 'string' || destination.length === 0) {
    return {
      state: 'invalid',
      error: { class: 'invalid_request', message: '未指定下载落点。', action: 'check_target' }
    }
  }
  if (!result.status) {
    return { state: 'invalid', error: { class: 'package_corrupt', message: '结果包缺少 status.json。', action: 'retry' } }
  }

  const file = path.join(result.resultDir, DOWNLOAD_PAYLOAD_FILE)
  if (!(await pathExists(file))) {
    return {
      state: 'invalid',
      error: { class: 'package_corrupt', message: '结果包中缺少下载的文件。', action: 'retry' }
    }
  }

  try {
    await fs.mkdir(path.dirname(destination), { recursive: true })
    // Write through a temp name so a reader never sees a half-written file.
    const tmp = `${destination}.part`
    await fs.copyFile(file, tmp)
    await fs.rename(tmp, destination)
  } catch (error) {
    return {
      state: 'failed',
      error: {
        class: 'local_git',
        message: '下载结果写入本地失败，请检查路径与权限。',
        action: 'fix_workspace',
        detail: error instanceof Error ? error.message : String(error)
      }
    }
  }

  return { state: 'done', note: '已保存到本地' }
}
