/**
 * F23 probe — "look, don't touch" (D41/D46/D55).
 *
 * Reads remote refs through the GitHub API (control plane), with
 * `git ls-remote` as the fallback when the API is unusable. It never
 * transfers objects and never dispatches a task; the only side effect is
 * updating the object's remembered remote tips (`bases`) and `lastProbe`.
 */

import type { GitPort, Logger, ObjectIndex, PatManager, ProbeService } from '../ports'
import type { GithubApi } from '../ports'
import type { BranchStatus, ObjectRecord, ProbeResult, RemoteInfo } from '../types'
import { BighubError, classifyNetworkError, describeErrorForLog } from '../errors'
import { buildBranchStatuses } from './inspector'

export interface ProbeServiceOptions {
  /** `(pat | null) => GithubApi`; `null` means anonymous access (public repos, D3). */
  githubFactory: (pat: string | null) => GithubApi
  patManager: PatManager
  git: GitPort
  index: ObjectIndex
  logger: Logger
  clock: { now(): number }
}

export function remoteTargetOf(object: ObjectRecord): RemoteInfo | null {
  if (object.kind === 'repo') return object.remote
  return object.target
}

function toRemoteRefs(refs: Array<{ ref: string; sha: string }>): Record<string, string> {
  const tips: Record<string, string> = {}
  for (const entry of refs) {
    if (!entry.ref.startsWith('refs/heads/')) continue
    if (!entry.sha) continue
    tips[entry.ref] = entry.sha
  }
  return tips
}

export function createProbeService(options: ProbeServiceOptions): ProbeService {
  const { githubFactory, patManager, git, index, logger, clock } = options

  async function readRemoteTips(remote: RemoteInfo): Promise<Record<string, string>> {
    // Prefer the read PAT, then the pull PAT, then anonymous (public repos).
    const readPat = await patManager.resolve('github.read').catch(() => null)
    const pullPat = readPat ? null : await patManager.resolve('repo.pull').catch(() => null)
    const pat = readPat ?? pullPat ?? null

    let apiError: unknown = null
    try {
      const api = githubFactory(pat)
      const refs = await api.listRefs(remote.owner, remote.repo)
      return toRemoteRefs(refs)
    } catch (error) {
      apiError = error
      logger.warn('probe', 'GitHub API 读取远端 refs 失败，退回 ls-remote', {
        remote: `${remote.owner}/${remote.repo}`,
        error: describeErrorForLog(error)
      })
    }

    const lsRemote = await git.lsRemote(remote.url).catch(() => null)
    if (lsRemote) return toRemoteRefs(lsRemote)

    const fallbackError = classifyNetworkError(apiError ?? new BighubError('network', '无法读取远端 refs。'))
    throw new BighubError(fallbackError.errorClass, '无法读取远端状态，请检查网络后重试。', {
      action: fallbackError.action,
      detail: fallbackError.detail
    })
  }

  async function rememberFailure(object: ObjectRecord, at: number, error: unknown): Promise<ProbeResult> {
    const result: ProbeResult = {
      at,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      branches: []
    }
    try {
      await index.update(object.id, { lastProbe: result })
    } catch (updateError) {
      logger.warn('probe', '写入探测结果失败', { objectId: object.id, error: describeErrorForLog(updateError) })
    }
    return result
  }

  return {
    async probe(object: ObjectRecord): Promise<ProbeResult> {
      const at = clock.now()
      const remote = remoteTargetOf(object)
      if (!remote) {
        return rememberFailure(object, at, new BighubError('not_configured', '该对象尚未关联远端仓库。', { action: 'check_target' }))
      }

      let remoteTips: Record<string, string>
      try {
        remoteTips = await readRemoteTips(remote)
      } catch (error) {
        logger.warn('probe', '远端探测失败', { objectId: object.id, error: describeErrorForLog(error) })
        return rememberFailure(object, at, error)
      }

      const branches: BranchStatus[] = await buildBranchStatuses({
        object,
        git,
        remoteRefs: remoteTips
      })

      const result: ProbeResult = { at, ok: true, error: null, branches }
      const bases: Record<string, string> = { ...remoteTips }
      try {
        await index.update(object.id, {
          bases,
          lastProbe: result,
          lastActivityAt: at
        })
      } catch (error) {
        logger.warn('probe', '写入探测结果失败', { objectId: object.id, error: describeErrorForLog(error) })
      }
      return result
    }
  }
}
