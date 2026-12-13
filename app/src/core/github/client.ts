/**
 * Hand-written GitHub REST client (BUILD §1: no octokit).
 *
 * Only the endpoints yichuan needs (D11/D35/D37/D43/D45/D53):
 *   identity + scopes, owner repos, repos/refs, workflow dispatch + runs
 *   (incl. job list / log zip), Actions secrets, and a Git Data API file
 *   upsert used for relay injection.
 *
 * Conventions:
 *  - `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`,
 *    `X-GitHub-Api-Version: 2022-11-28` (required for the dispatch run id, D53),
 *    `User-Agent: yichuan/0.1`;
 *  - 30s timeout per request (`AbortSignal.timeout`);
 *  - GET only: up to 3 attempts with exponential backoff on 5xx/429 (D53/P3);
 *  - errors are mapped onto the shared taxonomy (errors.ts): auth / network /
 *    target_not_found / ref_not_found / invalid_request / internal.
 *
 * The base URL is injectable (`apiBase`) — tests point it at a local fake
 * server and never touch the network.
 */

import { YichuanError, classifyNetworkError, isYichuanError } from '../errors'
import type {
  CreateRepoInput,
  DispatchOptions,
  DispatchResult,
  GithubApi,
  GithubClientOptions,
  ListRunsOptions,
  RepoFile,
  TokenScopes
} from '../ports'
import type {
  GitRef,
  GithubRepo,
  GithubUser,
  RunConclusion,
  RunStatus,
  WorkflowJob,
  WorkflowRun
} from '../types'

const DEFAULT_API_VERSION = '2022-11-28'
const DEFAULT_USER_AGENT = 'yichuan/0.1'
const REQUEST_TIMEOUT_MS = 30_000
const RETRY_ATTEMPTS = 3
const RETRY_BASE_DELAY_MS = 200

type FetchContext = 'repo' | 'ref' | 'file' | 'run' | 'user' | 'none'

interface RequestOptions {
  method?: string
  body?: unknown
  headers?: Record<string, string>
  accept?: string
  context?: FetchContext
  /** Absolute URL (log download redirects target); skips apiBase joining. */
  absoluteUrl?: string
  /** Disable GET retries (e.g. probing where latency matters). */
  retry?: boolean
}

interface JsonResponse {
  response: Response
  body: unknown
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asBoolean(value: unknown): boolean {
  return value === true
}

function isoToEpoch(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : parsed
}

function errorDetail(status: number, bodyText: string): string {
  const compact = bodyText.replace(/\s+/g, ' ').trim().slice(0, 500)
  return compact.length > 0 ? `HTTP ${status}: ${compact}` : `HTTP ${status}`
}

function isRateLimited(status: number, bodyText: string, headers: Headers): boolean {
  if (status !== 403 && status !== 429) return false
  if (headers.get('x-ratelimit-remaining') === '0') return true
  return /rate limit|secondary rate|abuse detection/i.test(bodyText)
}

const RUN_STATUSES: readonly RunStatus[] = ['queued', 'in_progress', 'completed', 'requested', 'waiting', 'pending']
const RUN_CONCLUSIONS: readonly Exclude<RunConclusion, null>[] = [
  'success',
  'failure',
  'cancelled',
  'timed_out',
  'skipped',
  'action_required',
  'neutral',
  'startup_failure'
]

function mapRunStatus(value: unknown): RunStatus {
  return typeof value === 'string' && (RUN_STATUSES as readonly string[]).includes(value) ? (value as RunStatus) : 'unknown'
}

function mapConclusion(value: unknown): RunConclusion {
  return typeof value === 'string' && (RUN_CONCLUSIONS as readonly string[]).includes(value)
    ? (value as Exclude<RunConclusion, null>)
    : null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function mapUser(raw: unknown): GithubUser {
  const record = asRecord(raw)
  return {
    login: asString(record?.login) ?? '',
    id: asNumber(record?.id) ?? 0,
    name: asString(record?.name),
    avatarUrl: asString(record?.avatar_url)
  }
}

function mapRepo(raw: unknown): GithubRepo {
  const record = asRecord(raw)
  const ownerRecord = asRecord(record?.owner)
  const fullName = asString(record?.full_name) ?? ''
  const fallbackOwner = fullName.includes('/') ? (fullName.split('/')[0] ?? '') : ''
  const permissions = asRecord(record?.permissions)
  const license = asRecord(record?.license)
  const topics = Array.isArray(record?.topics)
    ? record.topics.filter((topic): topic is string => typeof topic === 'string')
    : []
  const homepage = asString(record?.homepage)
  return {
    owner: asString(ownerRecord?.login) ?? fallbackOwner,
    name: asString(record?.name) ?? (fullName.split('/')[1] ?? ''),
    fullName,
    private: asBoolean(record?.private),
    defaultBranch: asString(record?.default_branch),
    htmlUrl: asString(record?.html_url) ?? '',
    cloneUrl: asString(record?.clone_url) ?? '',
    permissions: permissions
      ? {
          push: asBoolean(permissions.push),
          pull: asBoolean(permissions.pull),
          admin: asBoolean(permissions.admin)
        }
      : null,
    description: asString(record?.description) || null,
    homepage: homepage && homepage.length > 0 ? homepage : null,
    language: asString(record?.language) || null,
    stars: asNumber(record?.stargazers_count) ?? 0,
    forks: asNumber(record?.forks_count) ?? 0,
    openIssues: asNumber(record?.open_issues_count) ?? 0,
    sizeKb: asNumber(record?.size) ?? 0,
    createdAt: isoToEpoch(record?.created_at),
    updatedAt: isoToEpoch(record?.updated_at),
    pushedAt: isoToEpoch(record?.pushed_at),
    topics,
    license: asString(license?.spdx_id) || asString(license?.name) || null,
    archived: asBoolean(record?.archived),
    fork: asBoolean(record?.fork)
  }
}

function mapRun(raw: unknown): WorkflowRun {
  const record = asRecord(raw)
  return {
    id: asNumber(record?.id) ?? 0,
    status: mapRunStatus(record?.status),
    conclusion: mapConclusion(record?.conclusion),
    htmlUrl: asString(record?.html_url) ?? '',
    createdAt: isoToEpoch(record?.created_at) ?? 0,
    updatedAt: isoToEpoch(record?.updated_at),
    runStartedAt: isoToEpoch(record?.run_started_at),
    event: asString(record?.event),
    name: asString(record?.name),
    displayTitle: asString(record?.display_title)
  }
}

function mapJob(raw: unknown): WorkflowJob {
  const record = asRecord(raw)
  const steps: WorkflowJob['steps'] = []
  if (Array.isArray(record?.steps)) {
    for (const step of record.steps) {
      const stepRecord = asRecord(step)
      if (!stepRecord) continue
      steps.push({
        name: asString(stepRecord.name) ?? '',
        status: asString(stepRecord.status) ?? '',
        conclusion: asString(stepRecord.conclusion)
      })
    }
  }
  return {
    id: asNumber(record?.id) ?? 0,
    name: asString(record?.name) ?? '',
    status: mapRunStatus(record?.status),
    conclusion: mapConclusion(record?.conclusion),
    steps
  }
}

function normaliseRef(ref: string): string {
  let value = (ref ?? '').trim()
  if (value.startsWith('refs/')) value = value.slice(5)
  if (!value.startsWith('heads/') && !value.startsWith('tags/')) value = `heads/${value}`
  return value
}

function encodePathSegments(pathValue: string): string {
  return pathValue
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

export function createGithubClient(options: GithubClientOptions): GithubApi {
  const token = options.token
  const apiBase = options.apiBase.replace(/\/+$/, '')
  const apiVersion = options.apiVersion ?? DEFAULT_API_VERSION
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT
  // D109: main injects Electron net.fetch so API calls obey the proxy setting.
  const doFetch = options.fetch ?? fetch

  const buildHeaders = (extra?: { accept?: string; body?: boolean }): Record<string, string> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: extra?.accept ?? 'application/vnd.github+json',
      'X-GitHub-Api-Version': apiVersion,
      'User-Agent': userAgent
    }
    if (extra?.body) headers['Content-Type'] = 'application/json'
    return headers
  }

  const mapHttpError = (status: number, bodyText: string, headers: Headers, context: FetchContext): YichuanError => {
    const detail = errorDetail(status, bodyText)
    if (status === 401) {
      return new YichuanError('auth', 'GitHub 凭据无效或已过期，请重新录入 PAT。', {
        action: 'reauthorize',
        detail
      })
    }
    if (status === 403) {
      if (isRateLimited(status, bodyText, headers)) {
        return new YichuanError('network', 'GitHub API 请求过于频繁，请稍后重试。', { detail })
      }
      return new YichuanError('auth', 'GitHub 权限不足，请检查 PAT 的权限项。', { action: 'reauthorize', detail })
    }
    if (status === 404) {
      if (context === 'ref') {
        return new YichuanError('ref_not_found', '远端分支或引用不存在。', { detail })
      }
      if (context === 'file') {
        return new YichuanError('target_not_found', '远端文件不存在。', { detail })
      }
      return new YichuanError('target_not_found', 'GitHub 仓库或对象不存在。', { action: 'check_target', detail })
    }
    if (status === 409) {
      // A brand-new repo has no commits, so *reading* a ref returns
      // 409 "Git Repository is empty." That is "no ref yet", not a failure —
      // the relay deploy creates the repo and pushes the first commit (D64).
      if (context === 'ref' && /repository is empty/i.test(bodyText)) {
        return new YichuanError('ref_not_found', '仓库还没有任何提交。', { detail })
      }
      return new YichuanError('invalid_request', 'GitHub 报告了状态冲突，请重试。', { detail })
    }
    if (status === 422) {
      return new YichuanError('invalid_request', 'GitHub 拒绝了这次请求（参数不合法或对象已存在）。', { detail })
    }
    if (status === 429) {
      return new YichuanError('network', 'GitHub API 请求过于频繁，请稍后重试。', { detail })
    }
    if (status >= 500) {
      return new YichuanError('internal', 'GitHub 服务暂时不可用，请稍后重试。', { detail })
    }
    return new YichuanError('internal', 'GitHub API 调用失败。', { detail })
  }

  const send = async (pathOrUrl: string, requestOptions: RequestOptions = {}): Promise<Response> => {
    const method = requestOptions.method ?? 'GET'
    const url = requestOptions.absoluteUrl ?? `${apiBase}${pathOrUrl}`
    const attempts = method === 'GET' && requestOptions.retry !== false ? RETRY_ATTEMPTS : 1
    let lastError: unknown = null
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const response = await doFetch(url, {
          method,
          headers: buildHeaders({ accept: requestOptions.accept, body: requestOptions.body !== undefined }),
          body: requestOptions.body !== undefined ? JSON.stringify(requestOptions.body) : undefined,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          redirect: 'follow'
        })
        if (response.ok) return response
        const text = await response.text()
        const retryable = response.status >= 500 || response.status === 429
        if (retryable && attempt < attempts - 1) {
          await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt)
          continue
        }
        throw mapHttpError(response.status, text, response.headers, requestOptions.context ?? 'none')
      } catch (err) {
        if (isYichuanError(err)) throw err
        lastError = err
        if (attempt < attempts - 1) {
          await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt)
          continue
        }
        throw classifyNetworkError(err)
      }
    }
    throw classifyNetworkError(lastError)
  }

  const json = async (path: string, requestOptions: RequestOptions = {}): Promise<JsonResponse> => {
    const response = await send(path, requestOptions)
    const text = await response.text()
    let body: unknown = null
    if (text.length > 0) {
      try {
        body = JSON.parse(text)
      } catch {
        body = text
      }
    }
    return { response, body }
  }

  const paginated = async (path: string, maxPages: number): Promise<unknown[]> => {
    const items: unknown[] = []
    for (let page = 1; page <= maxPages; page += 1) {
      const separator = path.includes('?') ? '&' : '?'
      const { body } = await json(`${path}${separator}per_page=100&page=${page}`)
      if (!Array.isArray(body)) break
      items.push(...body)
      if (body.length < 100) break
    }
    return items
  }

  const getTokenScopes = async (): Promise<TokenScopes> => {
    let response: Response
    try {
      response = await doFetch(`${apiBase}/user`, {
        headers: buildHeaders(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    } catch (err) {
      throw classifyNetworkError(err)
    }
    const scopesHeader = response.headers.get('x-oauth-scopes')
    const accepted = response.headers.get('x-accepted-oauth-scopes')
    return {
      // A present (even empty) header means a classic PAT; fine-grained tokens
      // do not send it at all (P10).
      scopes: scopesHeader === null ? null : scopesHeader.split(',').map((scope) => scope.trim()).filter(Boolean),
      acceptedScopes: accepted,
      authenticated: response.ok
    }
  }

  const getRepo = async (owner: string, repo: string): Promise<GithubRepo> => {
    const { body } = await json(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { context: 'repo' })
    return mapRepo(body)
  }

  const getRef = async (owner: string, repo: string, ref: string): Promise<string | null> => {
    const normalised = normaliseRef(ref)
    try {
      const { body } = await json(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/${encodeURIComponent(normalised)}`,
        { context: 'ref' }
      )
      const record = asRecord(body)
      const object = asRecord(record?.object)
      return asString(object?.sha)
    } catch (err) {
      if (isYichuanError(err) && (err.errorClass === 'ref_not_found' || err.errorClass === 'target_not_found')) return null
      throw err
    }
  }

  const getRepoSecretPublicKey = async (owner: string, repo: string): Promise<{ keyId: string; key: string }> => {
    const { body } = await json(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets/public-key`,
      { context: 'repo' }
    )
    const record = asRecord(body)
    return { keyId: asString(record?.key_id) ?? '', key: asString(record?.key) ?? '' }
  }

  return {
    token,

    async getAuthenticatedUser(): Promise<GithubUser> {
      const { body } = await json('/user', { context: 'user' })
      return mapUser(body)
    },

    getTokenScopes,

    async listOwnerRepos(): Promise<GithubRepo[]> {
      const items = await paginated('/user/repos?affiliation=owner&sort=updated', 5)
      return items.map(mapRepo)
    },

    getRepo,

    async createRepo(input: CreateRepoInput): Promise<GithubRepo> {
      const body: Record<string, unknown> = {
        name: input.name,
        private: input.private,
        auto_init: input.autoInit ?? false
      }
      if (input.description !== undefined) body.description = input.description
      if (input.homepage !== undefined) body.homepage = input.homepage
      const response = await json('/user/repos', { method: 'POST', body, context: 'repo' })
      return mapRepo(response.body)
    },

    async deleteRepo(owner: string, repo: string): Promise<void> {
      await send(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
        method: 'DELETE',
        context: 'repo'
      })
    },

    async listRefs(owner: string, repo: string): Promise<GitRef[]> {
      const items = await paginated(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`,
        10
      )
      const refs: GitRef[] = []
      for (const item of items) {
        const record = asRecord(item)
        const ref = asString(record?.ref)
        const object = asRecord(record?.object)
        const sha = asString(object?.sha)
        if (!ref || !sha) continue
        if (ref.startsWith('refs/heads/')) refs.push({ ref, sha, type: 'branch' })
        else if (ref.startsWith('refs/tags/')) refs.push({ ref, sha, type: 'tag' })
      }
      return refs
    },

    getRef,

    async deleteRef(owner: string, repo: string, ref: string): Promise<void> {
      const normalised = normaliseRef(ref)
      await send(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/${encodeURIComponent(normalised)}`,
        { method: 'DELETE', context: 'ref' }
      )
    },

    async dispatchWorkflow(owner: string, repo: string, dispatchOptions: DispatchOptions): Promise<DispatchResult> {
      const ref = dispatchOptions.expectedRef && dispatchOptions.expectedRef.length > 0 ? dispatchOptions.expectedRef : 'main'
      const { body } = await json(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(
          dispatchOptions.workflowFile
        )}/dispatches`,
        { method: 'POST', body: { ref, inputs: dispatchOptions.inputs, return_run_details: true }, context: 'run' }
      )
      const record = asRecord(body)
      const runId = asNumber(record?.workflow_run_id)
      const runUrl = asString(record?.run_url)
      return { runId, runUrl, raw: body }
    },

    async listWorkflowRuns(owner: string, repo: string, listOptions: ListRunsOptions = {}): Promise<WorkflowRun[]> {
      const params = new URLSearchParams()
      params.set('per_page', String(listOptions.perPage ?? 100))
      if (listOptions.event !== undefined && listOptions.event.length > 0) params.set('event', listOptions.event)
      if (listOptions.createdAfter !== undefined) {
        params.set('created', `>=${new Date(listOptions.createdAfter).toISOString()}`)
      }
      const runs: WorkflowRun[] = []
      let page = 1
      while (page <= 5) {
        params.set('page', String(page))
        const { body } = await json(
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?${params.toString()}`,
          { context: 'run' }
        )
        const record = asRecord(body)
        const rawRuns = record?.workflow_runs
        if (!Array.isArray(rawRuns) || rawRuns.length === 0) break
        for (const rawRun of rawRuns) runs.push(mapRun(rawRun))
        if (rawRuns.length < (listOptions.perPage ?? 100)) break
        page += 1
      }
      if (listOptions.createdAfter !== undefined) {
        return runs.filter((run) => run.createdAt >= (listOptions.createdAfter ?? 0))
      }
      return runs
    },

    async getWorkflowRun(owner: string, repo: string, runId: number): Promise<WorkflowRun> {
      const { body } = await json(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}`,
        { context: 'run' }
      )
      return mapRun(body)
    },

    async getWorkflowRunJobs(owner: string, repo: string, runId: number): Promise<WorkflowJob[]> {
      const jobs: WorkflowJob[] = []
      const basePath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/jobs`
      for (let page = 1; page <= 5; page += 1) {
        const { body } = await json(`${basePath}?per_page=100&page=${page}`, { context: 'run' })
        const record = asRecord(body)
        const rawJobs = record?.jobs
        if (!Array.isArray(rawJobs) || rawJobs.length === 0) break
        for (const rawJob of rawJobs) jobs.push(mapJob(rawJob))
        if (rawJobs.length < 100) break
      }
      return jobs
    },

    async downloadWorkflowRunLogs(owner: string, repo: string, runId: number): Promise<Buffer> {
      const response = await send(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/logs`,
        { accept: 'application/vnd.github+json', context: 'run' }
      )
      const arrayBuffer = await response.arrayBuffer()
      return Buffer.from(arrayBuffer)
    },

    async getRepoSecretPublicKey(owner: string, repo: string): Promise<{ keyId: string; key: string }> {
      return getRepoSecretPublicKey(owner, repo)
    },

    async putRepoSecret(owner: string, repo: string, name: string, sealedBase64: string): Promise<void> {
      const publicKey = await getRepoSecretPublicKey(owner, repo)
      if (publicKey.keyId.length === 0 || publicKey.key.length === 0) {
        throw new YichuanError('internal', 'GitHub 未返回仓库公钥，无法写入 secret。', {
          detail: 'public-key response missing key_id/key'
        })
      }
      await send(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets/${encodeURIComponent(name)}`,
        {
          method: 'PUT',
          body: { encrypted_value: sealedBase64, key_id: publicKey.keyId },
          context: 'repo'
        }
      )
    },

    async upsertFiles(
      owner: string,
      repo: string,
      branch: string,
      files: RepoFile[],
      message: string,
      options?: { replace?: boolean }
    ): Promise<{ commitSha: string }> {
      const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
      let parentSha = await getRef(owner, repo, branch)
      if (parentSha === null) {
        // A repository with zero commits rejects every Git Data API write with
        // 409 "Git Repository is empty." — including blob creation. The only way
        // in is the Contents API, which creates the first commit and the branch.
        // That bootstrap file is dropped again by the replace tree below.
        try {
          await send(`${repoPath}/contents/.yichuan-bootstrap`, {
            method: 'PUT',
            body: { message: 'yichuan: initialize repository', content: Buffer.from('yichuan\n', 'utf8').toString('base64') },
            context: 'repo'
          })
        } catch (err) {
          if (isYichuanError(err)) throw err
          throw new YichuanError('internal', '空仓库初始化失败。', {
            action: 'retry',
            detail: err instanceof Error ? err.message : String(err)
          })
        }
        parentSha = await getRef(owner, repo, branch)
        if (parentSha === null) {
          throw new YichuanError('internal', '空仓库初始化失败：第一个提交没有创建成功。', {
            action: 'retry',
            detail: `no ref for refs/heads/${branch} after bootstrap`
          })
        }
      }
      let baseTree: string | null = null
      if (options?.replace !== true) {
        const { body } = await json(`${repoPath}/git/commits/${parentSha}`, { context: 'ref' })
        const commit = asRecord(body)
        const tree = asRecord(commit?.tree)
        baseTree = asString(tree?.sha)
      }
      const treeEntries: Array<Record<string, unknown>> = []
      for (const file of files) {
        const content = typeof file.content === 'string' ? Buffer.from(file.content, 'utf8') : file.content
        const blobResponse = await json(`${repoPath}/git/blobs`, {
          method: 'POST',
          body: { content: content.toString('base64'), encoding: 'base64' },
          context: 'repo'
        })
        const blob = asRecord(blobResponse.body)
        const blobSha = asString(blob?.sha)
        if (!blobSha) throw new YichuanError('internal', '上传文件内容失败。', { detail: `blob missing sha for ${file.path}` })
        treeEntries.push({
          path: file.path,
          mode: file.mode ?? '100644',
          type: 'blob',
          sha: blobSha
        })
      }
      const treeBody: Record<string, unknown> = { tree: treeEntries }
      if (baseTree !== null) treeBody.base_tree = baseTree
      const treeResponse = await json(`${repoPath}/git/trees`, { method: 'POST', body: treeBody, context: 'repo' })
      const treeRecord = asRecord(treeResponse.body)
      const treeSha = asString(treeRecord?.sha)
      if (!treeSha) throw new YichuanError('internal', '创建目录树失败。', { detail: 'tree missing sha' })

      const commitResponse = await json(`${repoPath}/git/commits`, {
        method: 'POST',
        body: { message, tree: treeSha, parents: parentSha !== null ? [parentSha] : [] },
        context: 'repo'
      })
      const commitRecord = asRecord(commitResponse.body)
      const commitSha = asString(commitRecord?.sha)
      if (!commitSha) throw new YichuanError('internal', '创建提交失败。', { detail: 'commit missing sha' })

      if (parentSha !== null) {
        await send(`${repoPath}/git/refs/${encodeURIComponent(normaliseRef(branch))}`, {
          method: 'PATCH',
          body: { sha: commitSha, force: true },
          context: 'ref'
        })
      } else {
        await send(`${repoPath}/git/refs`, {
          method: 'POST',
          body: { ref: `refs/heads/${branch}`, sha: commitSha },
          context: 'ref'
        })
      }
      return { commitSha }
    },

    async getFile(
      owner: string,
      repo: string,
      path: string,
      ref?: string
    ): Promise<{ sha: string; content: Buffer } | null> {
      const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
      const encodedPath = encodePathSegments(path)
      const query = ref !== undefined && ref.length > 0 ? `?ref=${encodeURIComponent(ref)}` : ''
      const url = `${repoPath}/contents/${encodedPath}${query}`
      let body: unknown
      try {
        const response = await json(url, { context: 'file' })
        body = response.body
      } catch (err) {
        if (isYichuanError(err) && (err.errorClass === 'target_not_found' || err.errorClass === 'ref_not_found')) return null
        throw err
      }
      const record = asRecord(body)
      if (!record) return null // directory listing (or empty path) → not a file
      const sha = asString(record.sha) ?? ''
      const encoding = asString(record.encoding)
      const rawContent = asString(record.content)
      if (encoding === 'base64' && rawContent !== null) {
        return { sha, content: Buffer.from(rawContent.replace(/\r?\n/g, ''), 'base64') }
      }
      // Files 1–100 MB come back with `encoding: "none"` from the JSON
      // endpoint; fetch the raw representation instead (P3-style fallback).
      const response = await send(url, {
        accept: 'application/vnd.github.raw',
        context: 'file'
      })
      return { sha, content: Buffer.from(await response.arrayBuffer()) }
    }
  }
}
