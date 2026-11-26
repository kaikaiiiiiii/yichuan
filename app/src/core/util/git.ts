/**
 * Typed wrapper over the `git` executable (ports.GitPort).
 *
 * Safety/perf flags on every command:
 *  - `-c core.hooksPath=`  — never run repository hooks (OPERATIONS.md §12);
 *  - `GIT_TERMINAL_PROMPT=0` — never block waiting for credentials;
 *  - `-c core.quotepath=false` — keep non-ASCII branch names readable.
 *
 * Reads return `null`/`false` for "no answer" (that is the normal case for
 * probes); mutating commands throw `local_git` because the caller asked for an
 * effect that did not happen. `merge` is the exception: the caller interprets
 * its raw outcome (conflicts are a normal result, not an error).
 */

import * as path from 'node:path'
import { YichuanError } from '../errors'
import type { CommandResult, CommandRunner, GitPort } from '../ports'
import { ensureDir } from './json'

const GIT_FLAGS = ['-c', 'core.hooksPath=', '-c', 'core.quotepath=false']
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0' }

function trimDetail(text: string): string {
  return text.trim().slice(0, 2000)
}

export function createGit(runner: CommandRunner): GitPort {
  const git = (cwd: string | undefined, args: string[]): Promise<CommandResult> =>
    runner.run('git', [...GIT_FLAGS, ...args], { cwd, env: GIT_ENV })

  const must = async (cwd: string | undefined, args: string[], what: string): Promise<CommandResult> => {
    const result = await git(cwd, args)
    if (result.code !== 0) {
      throw new YichuanError('local_git', `${what}失败。`, {
        detail: `git ${args.join(' ')} (exit ${result.code}): ${trimDetail(result.stderr)}`
      })
    }
    return result
  }

  async function init(repoPath: string): Promise<void> {
    await ensureDir(repoPath)
    await must(repoPath, ['init', '-q'], '初始化本地 git 仓库')
  }

  return {
    async isRepo(repoPath: string): Promise<boolean> {
      const result = await git(repoPath, ['rev-parse', '--git-dir'])
      return result.code === 0
    },

    async currentBranch(repoPath: string): Promise<string | null> {
      const result = await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
      if (result.code !== 0) return null
      const name = result.stdout.trim()
      return name.length > 0 && name !== 'HEAD' ? name : null
    },

    async headSha(repoPath: string): Promise<string | null> {
      const result = await git(repoPath, ['rev-parse', '--verify', 'HEAD'])
      if (result.code !== 0) return null
      const sha = result.stdout.trim()
      return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null
    },

    async pushRemote(repoPath: string): Promise<{ code: number; stdout: string; stderr: string }> {
      // D74: exactly what the user would type in a terminal, so git's own
      // upstream/credential machinery applies.
      return git(repoPath, ['push'])
    },

    async pullRemote(repoPath: string): Promise<{ code: number; stdout: string; stderr: string }> {
      return git(repoPath, ['pull', '--ff-only'])
    },
    async setUpstream(repoPath: string, branch: string, remote = 'origin'): Promise<void> {
      await git(repoPath, ['config', `branch.${branch}.remote`, remote])
      await git(repoPath, ['config', `branch.${branch}.merge`, `refs/heads/${branch}`])
    },
    async upstreams(repoPath: string): Promise<Array<{ name: string; remote: string; branch: string }>> {
      // `upstream:lstrip=3` turns refs/remotes/<remote>/<branch> into <branch>;
      // an empty upstream means the branch has no explicit mapping.
      const result = await git(repoPath, [
        'for-each-ref',
        '--format=%(refname:short)%00%(upstream:remotename)%00%(upstream:lstrip=3)',
        'refs/heads'
      ])
      if (result.code !== 0) return []
      const out: Array<{ name: string; remote: string; branch: string }> = []
      for (const line of result.stdout.split(/\r?\n/)) {
        if (line.length === 0) continue
        const [name, remote, branch] = line.split('\u0000')
        if (!name || !remote || !branch) continue
        out.push({ name, remote, branch })
      }
      return out
    },
    async branches(repoPath: string): Promise<Array<{ name: string; sha: string; current: boolean }>> {
      const result = await git(repoPath, ['for-each-ref', '--format=%(refname:short)%00%(objectname)', 'refs/heads'])
      if (result.code !== 0) return []
      let current: string | null = null
      if (result.code === 0) {
        const head = await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
        current = head.code === 0 ? head.stdout.trim() : null
      }
      const branches: Array<{ name: string; sha: string; current: boolean }> = []
      for (const line of result.stdout.split(/\r?\n/)) {
        if (line.length === 0) continue
        const [name, sha] = line.split('\u0000')
        if (!name || !sha) continue
        branches.push({ name, sha, current: name === current })
      }
      return branches
    },

    async remotes(repoPath: string): Promise<Array<{ name: string; url: string }>> {
      const result = await git(repoPath, ['remote', '-v'])
      if (result.code !== 0) return []
      const seen = new Map<string, string>()
      for (const line of result.stdout.split(/\r?\n/)) {
        const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim())
        if (!match) continue
        const [, name, url, kind] = match
        if (!name || !url) continue
        if (kind === 'fetch' && !seen.has(name)) seen.set(name, url)
      }
      return [...seen.entries()].map(([name, url]) => ({ name, url }))
    },

    async revListCount(repoPath: string, range: string): Promise<number> {
      const result = await git(repoPath, ['rev-list', '--count', range])
      if (result.code !== 0) return 0
      const value = Number.parseInt(result.stdout.trim(), 10)
      return Number.isFinite(value) && value >= 0 ? value : 0
    },

    async mergeBase(repoPath: string, a: string, b: string): Promise<string | null> {
      const result = await git(repoPath, ['merge-base', a, b])
      if (result.code !== 0) return null
      const sha = result.stdout.trim()
      return sha.length > 0 ? sha : null
    },

    async isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
      const result = await git(repoPath, ['merge-base', '--is-ancestor', ancestor, descendant])
      return result.code === 0
    },

    async catFileExists(repoPath: string, rev: string): Promise<boolean> {
      const result = await git(repoPath, ['cat-file', '-e', rev])
      return result.code === 0
    },

    async bundleCreate(repoPath: string, outFile: string, range: string): Promise<void> {
      await ensureDir(path.dirname(outFile))
      await must(repoPath, ['bundle', 'create', outFile, range], '生成 git bundle ')
    },

    async fetchBundle(repoPath: string, bundleFile: string, refspecs: string[]): Promise<void> {
      await must(repoPath, ['fetch', bundleFile, ...refspecs], '从 bundle 取回对象 ')
    },

    async remoteUrl(repoPath: string, remote?: string): Promise<string | null> {
      const result = await git(repoPath, ['remote', 'get-url', remote ?? 'origin'])
      if (result.code !== 0) return null
      const url = result.stdout.trim()
      return url.length > 0 ? url : null
    },

    async lsRemote(url: string, cwd?: string): Promise<Array<{ ref: string; sha: string }> | null> {
      const result = await git(cwd, ['ls-remote', '--heads', '--tags', url])
      if (result.code !== 0) return null
      const refs: Array<{ ref: string; sha: string }> = []
      for (const line of result.stdout.split(/\r?\n/)) {
        if (line.length === 0) continue
        const [sha, ref] = line.split('\t')
        if (!sha || !ref) continue
        refs.push({ ref, sha })
      }
      return refs
    },

    init,

    async addRemote(repoPath: string, name: string, url: string): Promise<void> {
      const existing = await git(repoPath, ['remote', 'get-url', name])
      if (existing.code === 0) {
        await must(repoPath, ['remote', 'set-url', name, url], '更新 git remote ')
      } else {
        await must(repoPath, ['remote', 'add', name, url], '添加 git remote ')
      }
    },

    async fetchBundleIntoNewRepo(repoPath: string, bundleFile: string): Promise<void> {
      await init(repoPath)
      // D49: write standard remote-tracking refs; the remote config itself is
      // added by the caller and never points at the bundle.
      const primary = await git(repoPath, ['fetch', bundleFile, '+refs/heads/*:refs/remotes/origin/*'])
      if (primary.code === 0) {
        const tracked = await git(repoPath, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'])
        if (tracked.code === 0 && tracked.stdout.trim().length > 0) return
      }
      // Range bundles created from `HEAD~1..HEAD` record a pseudo-ref named
      // `HEAD` instead of `refs/heads/*`. Map whatever the bundle advertises.
      const heads = await git(repoPath, ['bundle', 'list-heads', bundleFile])
      if (heads.code !== 0) {
        throw new YichuanError('local_git', '从 bundle 读取分支失败。', {
          detail: `git bundle list-heads: ${trimDetail(heads.stderr || primary.stderr)}`
        })
      }
      const refspecs: string[] = []
      for (const line of heads.stdout.split(/\r?\n/)) {
        if (line.length === 0) continue
        const [sha, ref] = line.split(' ')
        if (!sha || !ref) continue
        const short = ref.replace(/^refs\/(heads|tags)\//, '').replace(/^HEAD$/, 'HEAD')
        refspecs.push(`+${ref}:refs/remotes/origin/${short}`)
      }
      const fallback =
        refspecs.length > 0
          ? await git(repoPath, ['fetch', bundleFile, ...refspecs])
          : await git(repoPath, ['fetch', bundleFile, '+refs/*:refs/remotes/origin/*'])
      if (fallback.code !== 0) {
        throw new YichuanError('local_git', '从 bundle 初始化本地仓库失败。', {
          detail: `${trimDetail(primary.stderr)}\n${trimDetail(fallback.stderr)}`
        })
      }
    },

    async merge(repoPath: string, rev: string): Promise<{ code: number; stdout: string; stderr: string }> {
      const result = await git(repoPath, ['merge', rev])
      return { code: result.code, stdout: result.stdout, stderr: result.stderr }
    },

    async checkout(repoPath: string, ref: string): Promise<void> {
      await must(repoPath, ['checkout', '-f', ref], '检出目标分支')
    },

    async revParse(repoPath: string, rev: string): Promise<string | null> {
      const result = await git(repoPath, ['rev-parse', '--verify', rev])
      if (result.code !== 0) return null
      const sha = result.stdout.trim()
      return sha.length > 0 ? sha : null
    }
  }
}
