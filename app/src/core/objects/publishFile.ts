/**
 * `.yic/publish` — the publish target is a property of the directory, not of
 * the APP's index. It is deliberately a tiny line-based text file so that a
 * one-field change touches one line (JSON would reflow everything):
 *
 *   remote: https://github.com/owner/repo.git
 *   branch: gh-pages
 *   lastUpdate: 2026-11-25T12:00:00.000Z
 *
 * `.yic/.gitignore` contains `*`, so git repositories that happen to live in a
 * publish directory do not see Yichuan's bookkeeping as untracked files.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { YichuanError } from '../errors'
import { ensureDir } from '../util/json'

export const YIC_DIR = '.yic'
export const YIC_PUBLISH_FILE = 'publish'
export const YIC_GITIGNORE_FILE = '.gitignore'
export const YIC_GITIGNORE_CONTENT = '*\n'

export interface PublishFile {
  remote: string
  branch: string
  /** Epoch ms from `lastUpdate`; null when the line is absent/invalid. */
  lastUpdate?: number | null
}

function publishPath(directory: string): string {
  return path.join(directory, YIC_DIR, YIC_PUBLISH_FILE)
}

function gitignorePath(directory: string): string {
  return path.join(directory, YIC_DIR, YIC_GITIGNORE_FILE)
}

/** Parse the line-oriented format; throws a repair-action error on bad input. */
export function parsePublishFile(text: string): PublishFile {
  let remote = ''
  let branch = ''
  let lastUpdate: number | null = null
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const colon = line.indexOf(':')
    if (colon <= 0) {
      throw new YichuanError('invalid_request', '.yic/publish 格式错误：每行应为 key: value。', {
        action: 'fix_workspace'
      })
    }
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (key === 'remote') remote = value
    else if (key === 'branch') branch = value.replace(/^refs\/heads\//u, '')
    else if (key === 'lastUpdate') {
      const parsed = Date.parse(value)
      lastUpdate = Number.isFinite(parsed) ? parsed : null
    }
    // Unknown keys are reserved for forward-compatible additions.
  }
  if (remote.length === 0) {
    throw new YichuanError('invalid_request', '.yic/publish 缺少 remote。', { action: 'fix_workspace' })
  }
  if (branch.length === 0) {
    throw new YichuanError('invalid_request', '.yic/publish 缺少 branch。', { action: 'fix_workspace' })
  }
  return { remote, branch, lastUpdate }
}

export function formatPublishFile(file: PublishFile, updatedAt = Date.now()): string {
  const lastUpdate = new Date(updatedAt).toISOString()
  return `remote: ${file.remote}\nbranch: ${file.branch}\nlastUpdate: ${lastUpdate}\n`
}

/** Read the publish file; `null` means this directory has no publish target. */
export async function readPublishFile(directory: string): Promise<PublishFile | null> {
  let text: string
  try {
    text = await fs.readFile(publishPath(directory), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new YichuanError('invalid_request', '无法读取 .yic/publish，请检查目录权限。', {
      action: 'fix_workspace',
      detail: error instanceof Error ? error.message : String(error)
    })
  }
  return parsePublishFile(text)
}

/** Atomically write `.yic/publish` plus the self-ignoring `.gitignore` marker. */
export async function writePublishFile(directory: string, file: PublishFile): Promise<void> {
  const dir = path.join(directory, YIC_DIR)
  try {
    await ensureDir(dir)
    const target = publishPath(directory)
    const tmp = `${target}.tmp`
    await fs.writeFile(tmp, formatPublishFile(file), 'utf8')
    await fs.rename(tmp, target)
    await fs.writeFile(gitignorePath(directory), YIC_GITIGNORE_CONTENT, 'utf8')
  } catch (error) {
    throw new YichuanError('invalid_request', '无法写入 .yic/publish，请检查目录权限。', {
      action: 'fix_workspace',
      detail: error instanceof Error ? error.message : String(error)
    })
  }
}

export async function removePublishFile(directory: string): Promise<void> {
  await fs.rm(publishPath(directory), { force: true }).catch(() => undefined)
}
