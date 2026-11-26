/**
 * Relay template loader (OPERATIONS.md §11, DECISIONS D35).
 *
 * The relay template is a directory tree copied verbatim into the user's relay
 * repo: `.github/workflows/yic.yml` plus `relay/**` (zero-dependency ESM).
 *
 * Source priority: the dev checkout's `relay/` directory when it looks like a
 * template; otherwise the packaged `resources/relay-template` (electron-builder
 * `extraResources` maps `../relay` there). Dev-only content (`test/`,
 * `node_modules/`, `*.test.mjs`) is excluded so the deployed repo stays clean.
 */

import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { YichuanError } from '../errors'
import type { Logger, RelayTemplate, RelayTemplateLoader, TemplateFile } from '../ports'

export interface TemplateLoaderOptions {
  /** Dev: `<repo>/relay`. */
  devDir: string
  /** Packaged: directory that contains `relay-template/` (app resources). */
  resourcesDir?: string
  logger?: Logger
}

const EXCLUDED_DIRS = new Set(['test', 'node_modules', '.git'])
const VERSION_FILE = path.posix.join('relay', 'version.mjs')

function isWorkflowFile(relativePath: string): boolean {
  return relativePath.startsWith('.github/workflows/') && /\.ya?ml$/iu.test(relativePath)
}

function isRelayScript(relativePath: string): boolean {
  return relativePath.startsWith('relay/') && relativePath.endsWith('.mjs')
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

async function looksLikeTemplate(dir: string): Promise<boolean> {
  if (!(await pathExists(dir))) return false
  const candidates = [path.join(dir, VERSION_FILE), path.join(dir, 'relay'), path.join(dir, '.github', 'workflows')]
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return true
  }
  return false
}

async function collectFiles(baseDir: string, currentDir: string, out: TemplateFile[]): Promise<void> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const absolute = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue
      await collectFiles(baseDir, absolute, out)
      continue
    }
    if (!entry.isFile()) continue
    const relative = path.relative(baseDir, absolute).split(path.sep).join('/')
    if (relative.endsWith('.test.mjs')) continue
    if (!isWorkflowFile(relative) && !isRelayScript(relative)) continue
    const content = await fs.readFile(absolute)
    out.push({
      path: relative,
      content,
      // GitHub handles workflow execution; the flag is informational for
      // callers that map template files to git modes.
      executable: isWorkflowFile(relative)
    })
  }
}

function parseVersion(text: string, what: string): number {
  const match = what === 'version'
    ? /RELAY_VERSION\s*=\s*(\d+)/u.exec(text)
    : /MANIFEST_SCHEMA\s*=\s*(\d+)/u.exec(text)
  if (match === null || match[1] === undefined) {
    throw new YichuanError('not_configured', `替身模板缺少 ${what === 'version' ? 'RELAY_VERSION' : 'MANIFEST_SCHEMA'} 声明。`, {
      detail: `${VERSION_FILE} does not declare ${what === 'version' ? 'RELAY_VERSION' : 'MANIFEST_SCHEMA'}`
    })
  }
  const value = Number.parseInt(match[1], 10)
  if (!Number.isFinite(value) || value <= 0) {
    throw new YichuanError('not_configured', '替身模板版本号不合法。', { detail: `${what}=${match[1]}` })
  }
  return value
}

export function createTemplateLoader(options: TemplateLoaderOptions): RelayTemplateLoader {
  let cached: RelayTemplate | null = null

  const resolveBaseDir = async (): Promise<string> => {
    if (await looksLikeTemplate(options.devDir)) return options.devDir
    if (options.resourcesDir !== undefined && options.resourcesDir.length > 0) {
      const packaged = path.join(options.resourcesDir, 'relay-template')
      if (await looksLikeTemplate(packaged)) return packaged
    }
    throw new YichuanError('not_configured', '替身模板缺失，无法部署替身。请重新安装 Yichuan 或检查资源目录。', {
      action: 'open_settings',
      detail: `looked in: ${options.devDir}${options.resourcesDir ? `, ${path.join(options.resourcesDir, 'relay-template')}` : ''}`
    })
  }

  return {
    async load(): Promise<RelayTemplate> {
      if (cached !== null) return cached
      const baseDir = await resolveBaseDir()
      const files: TemplateFile[] = []
      await collectFiles(baseDir, baseDir, files)
      const versionPath = path.join(baseDir, VERSION_FILE)
      let versionText: string
      try {
        versionText = await fs.readFile(versionPath, 'utf8')
      } catch (err) {
        throw new YichuanError('not_configured', '替身模板缺少 relay/version.mjs，无法部署替身。', {
          detail: err instanceof Error ? err.message : String(err)
        })
      }
      const template: RelayTemplate = {
        version: parseVersion(versionText, 'version'),
        schema: parseVersion(versionText, 'schema'),
        files
      }
      if (files.length === 0) {
        throw new YichuanError('not_configured', '替身模板内容为空，无法部署替身。', { detail: baseDir })
      }
      options.logger?.debug('relay-template', 'loaded', {
        baseDir,
        files: files.length,
        version: template.version,
        schema: template.schema
      })
      cached = template
      return template
    }
  }
}
