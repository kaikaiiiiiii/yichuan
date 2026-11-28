/**
 * tar-based package tool (IMPLEMENTATION.md P1 decision: use tar everywhere).
 *
 * The relay host and Windows both ship a `tar` that understands `-cf` / `-tf` /
 * `-xf` with `-C`, so the app and the relay agree on the package format without
 * any npm dependency. Failures are `local_git` when the archive itself is
 * wrong, mirroring the relay's error taxonomy for local tooling.
 */

import * as path from 'node:path'
import { promises as fs } from 'node:fs'
import { YichuanError } from '../errors'
import type { ArchiveTool, CommandResult, CommandRunner } from '../ports'
import { ensureDir } from './json'

export function createArchiveTool(runner: CommandRunner): ArchiveTool {
  const tar = async (args: string[], what: string): Promise<CommandResult> => {
    const result = await runner.run('tar', args, { timeoutMs: 30 * 60 * 1000 })
    if (result.code !== 0) {
      throw new YichuanError('local_git', `本地打包工具执行失败（${what}）。`, {
        detail: `tar ${args.join(' ')} (exit ${result.code}): ${result.stderr.trim().slice(0, 2000)}`
      })
    }
    return result
  }

  return {
    async pack(dir: string, outFile: string, entries?: string[]): Promise<void> {
      await ensureDir(path.dirname(outFile))
      // An explicitly empty entry list means "publish an empty tree", not
      // "archive the whole directory" (which would leak .git / .yic).
      if (entries !== undefined && entries.length === 0) {
        await fs.writeFile(outFile, Buffer.alloc(1024))
        return
      }
      const members = entries && entries.length > 0 ? entries : ['.']
      await tar(['-cf', outFile, '-C', dir, ...members], '打包')
    },

    async extract(archiveFile: string, destDir: string): Promise<void> {
      await ensureDir(destDir)
      await tar(['-xf', archiveFile, '-C', destDir], '解包')
    },

    async list(archiveFile: string): Promise<string[]> {
      const result = await tar(['-tf', archiveFile], '列出包内容')
      return result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    }
  }
}
