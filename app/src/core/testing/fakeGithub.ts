/**
 * Fake GitHub REST API (BUILD.md M4 acceptance harness).
 *
 * A local `node:http` server that speaks the subset of the real GitHub REST API
 * the kernel uses: user/repo listing, git refs, the Git Data API (blob → tree →
 * commit → ref upsert), Actions dispatch / runs / jobs / logs, Actions secrets and
 * the contents API.
 *
 * **The important property**: for repos registered with `addBareRepo`, refs are
 * read straight out of the local bare repository with `git for-each-ref`. So
 * "did the remote ref move?" is answered by real git, not by a stub. That is
 * what makes the push e2e meaningful: the relay child process pushes into the
 * bare repo, and the APP's reconciliation sees the new ref through this API.
 *
 * Repos created through the API (`POST /user/repos`) have no bare repo; their
 * refs live in `state.memoryRefs` and are written by the Git Data API upsert
 * flow (used by relay deployment).
 *
 * The server also accepts any `Authorization: Bearer …` token (it records it),
 * which is enough for authorization tests: credentials are recorded, never
 * verified, and public-repo reads work without a token.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'

// ---------------------------------------------------------------------------
// State shapes (exported so tests can assert on them)
// ---------------------------------------------------------------------------

export interface FakeGithubUser {
  login: string
  id: number
  name: string
  avatar_url: string
}

export interface FakeRepo {
  owner: string
  name: string
  private: boolean
  defaultBranch: string
  /** Absolute path of the local bare repo backing refs, or null for API-only. */
  barePath: string | null
  createdAt: number
}

export interface FakeTreeEntry {
  path: string
  mode: string
  type: 'blob' | 'tree' | 'commit'
  sha: string
}

export interface FakeTreeRecord {
  sha: string
  entries: Map<string, FakeTreeEntry>
}

export interface FakeCommitRecord {
  sha: string
  treeSha: string
  parents: string[]
  message: string
  author: { name: string; email: string; date: string }
  committer: { name: string; email: string; date: string }
}

export interface FakeJob {
  id: number
  name: string
  status: string
  conclusion: string | null
  steps: Array<{ name: string; status: string; conclusion: string | null }>
}

export interface FakeRun {
  id: number
  owner: string
  repo: string
  workflowFile: string
  status: string
  conclusion: string | null
  createdAt: number
  updatedAt: number | null
  runStartedAt: number | null
  event: string | null
  name: string | null
  displayTitle: string | null
  headBranch: string | null
  htmlUrl: string
  /** Raw `inputs.task` JSON from the dispatch call. */
  manifestJson: string | null
  inputs: Record<string, string>
  jobs: FakeJob[]
}

/** One `workflow_dispatch` call (what "registration" records in this fake). */
export interface FakeDispatchRegistration {
  owner: string
  repo: string
  workflowFile: string
  manifestJson: string | null
  runId: number
  at: number
}

export interface FakeGithubState {
  user: FakeGithubUser
  repos: Map<string, FakeRepo>
  /** API-created refs: repoKey → full ref → commit sha. */
  memoryRefs: Map<string, Map<string, string>>
  blobs: Map<string, Buffer>
  trees: Map<string, FakeTreeRecord>
  commits: Map<string, FakeCommitRecord>
  /** Materialized files of the current default-branch commit: repoKey → path → bytes. */
  files: Map<string, Map<string, Buffer>>
  /** Materialized files per commit sha (contents API after commit creation). */
  commitFiles: Map<string, Map<string, Buffer>>
  /** Repo secrets as stored (name → sealed base64). */
  secrets: Map<string, Map<string, string>>
  runs: Map<number, FakeRun>
  registrations: FakeDispatchRegistration[]
  tokens: string[]
  requests: Array<{ method: string; path: string }>
  dispatchErrors: string[]
  nextRunId: number
}

export interface FakeDispatchContext {
  owner: string
  repo: string
  workflowFile: string
  /** The `inputs.task` JSON string (usually the TaskManifest). */
  manifestJson: string | null
  runId: number
}

export interface FakeGithubOptions {
  /**
   * Called (not awaited) after a `workflow_dispatch`, once the response is
   * flushed. The standard harness uses it to run the real relay locally and
   * then `setRun(runId, { status: 'completed', … })`.
   */
  onDispatch?: (ctx: FakeDispatchContext) => void | Promise<void>
  /** Simulate the pre-2026 GitHub behaviour: 204 with no workflow_run_id. */
  dispatchWithoutRunDetails?: boolean
}

export interface FakeGithubServer {
  /** No `/api/v3` suffix: pass directly as `config.github.apiBase`. */
  url: string
  close(): Promise<void>
  state: FakeGithubState
  /** Patch a run (the dispatch hook marks it completed). */
  setRun(runId: number, patch: Partial<FakeRun>): void
  /** Insert/merge a run without going through dispatch. */
  pushRun(run: Partial<FakeRun> & { id?: number }): FakeRun
  repos: Map<string, FakeRepo>
  addBareRepo(owner: string, repo: string, barePath: string, options?: { private?: boolean; defaultBranch?: string }): FakeRepo
  /** Dispatch registrations in arrival order. */
  registrations: FakeDispatchRegistration[]
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function repoKey(owner: string, repo: string): string {
  return `${owner}/${repo}`
}

function nowIso(ms: number): string {
  return new Date(ms).toISOString()
}

/** Normalize a user-supplied ref to its full form (`refs/heads/x`). */
export function fullRef(raw: string): string {
  const value = raw.replace(/^\/+/, '')
  if (value.startsWith('refs/')) return value
  if (value.startsWith('heads/') || value.startsWith('tags/')) return `refs/${value}`
  return `refs/heads/${value}`
}

function sha1Hex(input: string | Buffer): string {
  return createHash('sha1').update(input).digest('hex')
}

function gitBlobSha(content: Buffer): string {
  return sha1Hex(Buffer.concat([Buffer.from(`blob ${content.length}\0`, 'utf8'), content]))
}

function gitIn(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
      }
    )
  })
}

async function readBareRefs(barePath: string): Promise<Array<{ ref: string; sha: string }>> {
  const result = await gitIn(barePath, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads', 'refs/tags'])
  if (result.code !== 0) return []
  const refs: Array<{ ref: string; sha: string }> = []
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    const [ref, sha] = line.split('\0')
    if (!ref || !sha) continue
    if (!ref.startsWith('refs/heads/') && !ref.startsWith('refs/tags/')) continue
    refs.push({ ref, sha: sha.trim() })
  }
  return refs
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function parseJsonBody(buffer: Buffer): Record<string, unknown> {
  if (buffer.length === 0) return {}
  try {
    const value: unknown = JSON.parse(buffer.toString('utf8'))
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
    return {}
  } catch {
    return {}
  }
}

// Minimal stored-zip builder so `/actions/runs/:id/logs` returns bytes a real
// unzip can open (the GPIO diagnostics path may unzip them).
const CRC_TABLE: number[] = (() => {
  const table: number[] = []
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table.push(c >>> 0)
  }
  return table
})()

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function makeStoredZip(fileName: string, data: Buffer): Buffer {
  const name = Buffer.from(fileName, 'utf8')
  const crc = crc32(data)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0, 6)
  local.writeUInt16LE(0, 8)
  local.writeUInt16LE(0, 10)
  local.writeUInt16LE(0, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  local.writeUInt16LE(0, 28)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0, 8)
  central.writeUInt16LE(0, 10)
  central.writeUInt16LE(0, 12)
  central.writeUInt16LE(0, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt16LE(0, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt16LE(0, 36)
  central.writeUInt32LE(0, 38)
  central.writeUInt32LE(0, 42)
  const centralSize = central.length + name.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(local.length + name.length + data.length, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([local, name, data, central, name, eocd])
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export async function createFakeGithubServer(options: FakeGithubOptions = {}): Promise<FakeGithubServer> {
  const state: FakeGithubState = {
    user: { login: 'tester', id: 1, name: 'Tester', avatar_url: 'https://avatars.example/tester.png' },
    repos: new Map(),
    memoryRefs: new Map(),
    blobs: new Map(),
    trees: new Map(),
    commits: new Map(),
    files: new Map(),
    commitFiles: new Map(),
    secrets: new Map(),
    runs: new Map(),
    registrations: [],
    tokens: [],
    requests: [],
    dispatchErrors: [],
    nextRunId: 1
  }

  let baseUrl = 'http://127.0.0.1:0'

  // --- materialized views ---------------------------------------------------

  const refsOf = async (repo: FakeRepo): Promise<Array<{ ref: string; sha: string }>> => {
    const key = repoKey(repo.owner, repo.name)
    if (repo.barePath) {
      const bareRefs = await readBareRefs(repo.barePath)
      if (bareRefs.length > 0) return bareRefs
    }
    const memory = state.memoryRefs.get(key)
    if (!memory) return []
    return [...memory.entries()].map(([ref, sha]) => ({ ref, sha }))
  }

  const resolveTreeFiles = (treeSha: string, prefix = '', out = new Map<string, Buffer>()): Map<string, Buffer> => {
    const tree = state.trees.get(treeSha)
    if (!tree) return out
    for (const entry of tree.entries.values()) {
      if (entry.type === 'blob') {
        const content = state.blobs.get(entry.sha)
        if (content) out.set(prefix + entry.path, content)
      } else if (entry.type === 'tree') {
        resolveTreeFiles(entry.sha, `${prefix}${entry.path}/`, out)
      }
    }
    return out
  }

  const materializeCommit = (commitSha: string): Map<string, Buffer> => {
    const cached = state.commitFiles.get(commitSha)
    if (cached) return cached
    const commit = state.commits.get(commitSha)
    if (!commit) return new Map()
    const files = resolveTreeFiles(commit.treeSha)
    state.commitFiles.set(commitSha, files)
    return files
  }

  const resolveRef = async (repo: FakeRepo, rawRef: string | null | undefined): Promise<string | null> => {
    if (!rawRef) return null
    if (/^[0-9a-f]{40}$/i.test(rawRef)) return rawRef
    const wanted = fullRef(rawRef)
    const refs = await refsOf(repo)
    const found = refs.find((entry) => entry.ref === wanted)
    return found ? found.sha : null
  }

  const filesAt = async (repo: FakeRepo, rawRef: string | null | undefined): Promise<Map<string, Buffer>> => {
    const key = repoKey(repo.owner, repo.name)
    const sha = await resolveRef(repo, rawRef)
    if (sha) {
      const byCommit = materializeCommit(sha)
      if (byCommit.size > 0 || state.commits.has(sha)) return byCommit
    }
    return state.files.get(key) ?? new Map()
  }

  const setCurrentFiles = (repo: FakeRepo, sha: string): void => {
    const files = materializeCommit(sha)
    state.files.set(repoKey(repo.owner, repo.name), new Map(files))
  }

  const createBlob = (content: Buffer): string => {
    const sha = gitBlobSha(content)
    state.blobs.set(sha, content)
    return sha
  }

  const createTree = (entries: Map<string, FakeTreeEntry>): FakeTreeRecord => {
    const header = createHash('sha1')
    header.update('tree\0')
    for (const path of [...entries.keys()].sort()) {
      const entry = entries.get(path) as FakeTreeEntry
      header.update(`${entry.mode}\0${entry.type}\0${entry.sha}\0${entry.path}\0`)
    }
    const sha = header.digest('hex')
    const record: FakeTreeRecord = { sha, entries }
    state.trees.set(sha, record)
    return record
  }

  const createCommit = (
    treeSha: string,
    parents: string[],
    message: string,
    author?: { name?: string; email?: string; date?: string },
    committer?: { name?: string; email?: string; date?: string }
  ): FakeCommitRecord => {
    const date = author?.date ?? nowIso(Date.now())
    const record: FakeCommitRecord = {
      sha: '',
      treeSha,
      parents,
      message,
      author: { name: author?.name ?? 'Test', email: author?.email ?? 'test@example.com', date },
      committer: {
        name: committer?.name ?? author?.name ?? 'Test',
        email: committer?.email ?? author?.email ?? 'test@example.com',
        date: committer?.date ?? date
      }
    }
    record.sha = sha1Hex(
      `commit\0${treeSha}\0${parents.join(',')}\0${record.author.name}\0${record.author.email}\0${date}\0${message}`
    )
    state.commits.set(record.sha, record)
    materializeCommit(record.sha)
    return record
  }

  const commitAtHead = async (repo: FakeRepo, ref: string): Promise<string | null> => resolveRef(repo, ref)

  const setMemoryRef = async (repo: FakeRepo, ref: string, sha: string): Promise<void> => {
    const key = repoKey(repo.owner, repo.name)
    let memory = state.memoryRefs.get(key)
    if (!memory) {
      memory = new Map()
      state.memoryRefs.set(key, memory)
    }
    memory.set(ref, sha)
    const commit = state.commits.get(sha)
    if (commit) {
      if (ref === `refs/heads/${repo.defaultBranch}`) setCurrentFiles(repo, sha)
      const files = materializeCommit(sha)
      state.commitFiles.set(sha, files)
      // Regardless of the branch, keep a readable contents view of the last write.
      state.files.set(key, new Map(files))
    }
  }

  // --- JSON shapes ----------------------------------------------------------

  const repoJson = (repo: FakeRepo): Record<string, unknown> => {
    const full = `${repo.owner}/${repo.name}`
    const canonical = `https://github.com/${full}.git`
    return {
      id: Math.abs(sha1Hex(full).split('').reduce((acc, char) => acc * 33 + char.charCodeAt(0), 7)) % 1000000,
      node_id: `R_${sha1Hex(full).slice(0, 8)}`,
      name: repo.name,
      full_name: full,
      owner: {
        login: repo.owner,
        id: repo.owner === state.user.login ? state.user.id : 99,
        type: 'User',
        avatar_url: state.user.avatar_url
      },
      private: repo.private,
      html_url: `https://github.com/${full}`,
      url: `${baseUrl}/repos/${full}`,
      clone_url: canonical,
      ssh_url: `git@github.com:${full}.git`,
      git_url: `git://github.com/${full}.git`,
      default_branch: repo.defaultBranch,
      created_at: nowIso(repo.createdAt),
      updated_at: nowIso(repo.createdAt),
      pushed_at: nowIso(repo.createdAt),
      size: 0,
      language: null,
      archived: false,
      disabled: false,
      permissions: { admin: true, maintain: true, push: true, triage: true, pull: true }
    }
  }

  const runJson = (run: FakeRun): Record<string, unknown> => {
    const repoFull = `${run.owner}/${run.repo}`
    return {
      id: run.id,
      name: run.name ?? run.workflowFile,
      node_id: `WFR_${run.id}`,
      head_branch: run.headBranch,
      head_sha: null,
      path: `.github/workflows/${run.workflowFile}`,
      display_title: run.displayTitle ?? `run ${run.id}`,
      status: run.status,
      conclusion: run.conclusion,
      workflow_id: 1,
      run_number: run.id,
      run_attempt: 1,
      event: run.event,
      html_url: run.htmlUrl,
      url: `${baseUrl}/repos/${repoFull}/actions/runs/${run.id}`,
      jobs_url: `${baseUrl}/repos/${repoFull}/actions/runs/${run.id}/jobs`,
      logs_url: `${baseUrl}/repos/${repoFull}/actions/runs/${run.id}/logs`,
      created_at: nowIso(run.createdAt),
      updated_at: run.updatedAt === null ? nowIso(run.createdAt) : nowIso(run.updatedAt),
      run_started_at: run.runStartedAt === null ? null : nowIso(run.runStartedAt)
    }
  }

  const contentsJson = (path: string, content: Buffer): Record<string, unknown> => {
    const name = path.split('/').filter(Boolean).pop() ?? path
    return {
      name,
      path,
      sha: gitBlobSha(content),
      size: content.length,
      type: 'file',
      encoding: 'base64',
      content: content.toString('base64'),
      content_encoded: content.toString('base64'),
      download_url: `${baseUrl}/files/${path}`,
      url: `${baseUrl}/repos/file/${path}`
    }
  }

  const listContents = (files: Map<string, Buffer>, dirPath: string): Record<string, unknown> => {
    const prefix = dirPath.length > 0 ? `${dirPath}/` : ''
    const seen = new Map<string, Record<string, unknown>>()
    for (const [filePath, content] of files) {
      if (prefix.length > 0 && !filePath.startsWith(prefix)) continue
      const rest = prefix.length > 0 ? filePath.slice(prefix.length) : filePath
      const slash = rest.indexOf('/')
      if (slash >= 0) {
        const name = rest.slice(0, slash)
        if (!seen.has(name)) {
          seen.set(name, {
            name,
            path: `${prefix}${name}`,
            sha: '',
            size: 0,
            type: 'dir',
            url: `${baseUrl}/repos/dir/${prefix}${name}`
          })
        }
      } else {
        seen.set(rest, contentsJson(`${prefix}${rest}`, content))
      }
    }
    return { type: 'dir', entries: [...seen.values()] }
  }

  // --- HTTP helpers ---------------------------------------------------------

  const jsonHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
    'Content-Type': 'application/json; charset=utf-8',
    'x-oauth-scopes': 'repo, workflow, delete_repo, read:org',
    'x-accepted-oauth-scopes': 'repo, workflow',
    'x-github-api-version-selected': '2022-11-28',
    ...extra
  })

  const sendJson = (res: http.ServerResponse, status: number, body?: unknown, extra: Record<string, string> = {}): void => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const headers: Record<string, string> = { ...jsonHeaders(extra) }
    if (data) headers['Content-Length'] = String(data.length)
    res.writeHead(status, headers)
    res.end(data ?? undefined)
  }

  const sendError = (res: http.ServerResponse, status: number, message: string): void => {
    sendJson(res, status, { message, documentation_url: 'https://docs.github.com/rest' })
  }

  const sendEmpty = (res: http.ServerResponse, status: number): void => {
    res.writeHead(status, { 'Content-Length': '0' })
    res.end()
  }

  const findRepo = (owner: string, repo: string): FakeRepo | null => state.repos.get(repoKey(owner, repo)) ?? null

  const getRepoOr404 = (res: http.ServerResponse, owner: string, repo: string): FakeRepo | null => {
    const found = findRepo(owner, repo)
    if (!found) {
      sendError(res, 404, 'Not Found')
      return null
    }
    return found
  }

  const runFound = (res: http.ServerResponse, runId: number): FakeRun | null => {
    const run = state.runs.get(runId)
    if (!run) {
      sendError(res, 404, 'Not Found')
      return null
    }
    return run
  }

  // --- request handling -----------------------------------------------------

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/'
    const url = new URL(rawUrl, 'http://127.0.0.1')
    const segments = url.pathname
      .split('/')
      .filter((part) => part.length > 0)
      .map((part) => {
        try {
          return decodeURIComponent(part)
        } catch {
          return part
        }
      })
    const method = req.method ?? 'GET'
    state.requests.push({ method, path: url.pathname })

    const authorization = req.headers.authorization
    if (typeof authorization === 'string') {
      const token = authorization.replace(/^Bearer\s+/i, '').trim()
      if (token.length > 0 && !state.tokens.includes(token)) state.tokens.push(token)
    }

    const body = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readRequestBody(req)

    // --- health-ish / logs --------------------------------------------------
    if (segments[0] === 'fake-logs') {
      const runId = Number(segments[1] ?? '0')
      const text = `fake run ${runId} log\nyic txn=test kind=push bytes=0 elapsed=0ms\n`
      const zip = makeStoredZip(`run-${runId}.log`, Buffer.from(text, 'utf8'))
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(zip.length) })
      res.end(zip)
      return
    }

    if (segments[0] === 'rate_limit') {
      const reset = Math.floor(Date.now() / 1000) + 3600
      sendJson(res, 200, {
        resources: {
          core: { limit: 5000, remaining: 4999, reset, used: 1 },
          actions: { limit: 5000, remaining: 4999, reset, used: 1 }
        },
        rate: { limit: 5000, remaining: 4999, reset, used: 1 }
      })
      return
    }

    // --- /user --------------------------------------------------------------
    if (segments[0] === 'user') {
      if (segments.length === 1 && method === 'GET') {
        sendJson(res, 200, {
          login: state.user.login,
          id: state.user.id,
          node_id: `U_${state.user.id}`,
          name: state.user.name,
          avatar_url: state.user.avatar_url,
          html_url: `https://github.com/${state.user.login}`,
          type: 'User'
        })
        return
      }
      if (segments[1] === 'repos') {
        if (method === 'GET') {
          const all = [...state.repos.values()].map(repoJson)
          const perPage = Number(url.searchParams.get('per_page') ?? '30')
          const page = Number(url.searchParams.get('page') ?? '1')
          const start = Math.max(0, (page - 1) * (Number.isFinite(perPage) ? perPage : 30))
          sendJson(res, 200, all.slice(start, start + (Number.isFinite(perPage) ? perPage : 30)))
          return
        }
        if (method === 'POST') {
          const parsed = parseJsonBody(body)
          const name = typeof parsed.name === 'string' ? parsed.name.trim() : ''
          if (!name) {
            sendError(res, 422, 'Repository creation failed. name is required')
            return
          }
          const repoFull = repoKey(state.user.login, name)
          if (state.repos.has(repoFull)) {
            sendError(res, 422, 'Repository creation failed. name already exists on this account')
            return
          }
          const repo: FakeRepo = {
            owner: state.user.login,
            name,
            private: parsed.private === true,
            defaultBranch: 'main',
            barePath: null,
            createdAt: Date.now()
          }
          state.repos.set(repoFull, repo)
          if (parsed.auto_init === true) {
            const blob = createBlob(Buffer.from(`# ${name}\n`, 'utf8'))
            const tree = createTree(new Map([['README.md', { path: 'README.md', mode: '100644', type: 'blob', sha: blob }]]))
            const commit = createCommit(tree.sha, [], 'Initial commit')
            await setMemoryRef(repo, 'refs/heads/main', commit.sha)
          }
          sendJson(res, 201, repoJson(repo))
          return
        }
      }
      sendError(res, 404, 'Not Found')
      return
    }

    // --- /repos/{owner}/{repo}/... -----------------------------------------
    if (segments[0] === 'repos' && segments.length >= 3) {
      const owner = segments[1] as string
      const repoName = segments[2] as string
      const rest = segments.slice(3)
      const repo = findRepo(owner, repoName)

      // Repo itself (also covers DELETE when the repo does not exist).
      if (rest.length === 0) {
        const repoFound = getRepoOr404(res, owner, repoName)
        if (!repoFound) return
        if (method === 'GET') {
          sendJson(res, 200, repoJson(repoFound))
          return
        }
        if (method === 'DELETE') {
          state.repos.delete(repoKey(owner, repoName))
          state.memoryRefs.delete(repoKey(owner, repoName))
          sendEmpty(res, 204)
          return
        }
        sendError(res, 405, 'Method Not Allowed')
        return
      }

      if (!repo) {
        sendError(res, 404, 'Not Found')
        return
      }

      // --- git data API ---------------------------------------------------
      if (rest[0] === 'git') {
        const area = rest[1]
        if (area === 'refs') {
          if (rest.length === 2) {
            if (method === 'GET') {
              const refs = (await refsOf(repo)).map((entry) => ({
                ref: entry.ref,
                node_id: `REF_${entry.sha.slice(0, 8)}`,
                url: `${baseUrl}/repos/${owner}/${repoName}/git/refs/${entry.ref.replace(/^refs\//, '')}`,
                object: {
                  sha: entry.sha,
                  type: entry.ref.startsWith('refs/tags/') ? 'tag' : 'commit',
                  url: `${baseUrl}/repos/${owner}/${repoName}/git/commits/${entry.sha}`
                }
              }))
              sendJson(res, 200, refs)
              return
            }
            // Create a ref: POST /repos/:o/:r/git/refs {ref, sha}
            if (method === 'POST') {
              const parsed = parseJsonBody(body)
              const wanted = fullRef(typeof parsed.ref === 'string' ? parsed.ref : 'refs/heads/main')
              const sha = typeof parsed.sha === 'string' ? parsed.sha : ''
              if (!state.commits.has(sha)) {
                sendError(res, 422, 'Object does not exist')
                return
              }
              if ((await refsOf(repo)).some((entry) => entry.ref === wanted)) {
                sendError(res, 422, 'Reference already exists')
                return
              }
              await setMemoryRef(repo, wanted, sha)
              const refUrl = `${baseUrl}/repos/${owner}/${repoName}/git/refs/${wanted.replace(/^refs\//, '')}`
              sendJson(
                res,
                201,
                {
                  ref: wanted,
                  node_id: `REF_${sha.slice(0, 8)}`,
                  url: refUrl,
                  object: { sha, type: 'commit', url: `${baseUrl}/repos/${owner}/${repoName}/git/commits/${sha}` }
                },
                { Location: refUrl }
              )
              return
            }
            sendError(res, 405, 'Method Not Allowed')
            return
          }
          const wanted = fullRef(rest.slice(2).join('/'))
          const refs = await refsOf(repo)
          const found = refs.find((entry) => entry.ref === wanted)
          if (method === 'GET') {
            if (!found) {
              sendError(res, 404, 'Not Found')
              return
            }
            sendJson(res, 200, {
              ref: found.ref,
              node_id: `REF_${found.sha.slice(0, 8)}`,
              url: `${baseUrl}/repos/${owner}/${repoName}/git/refs/${found.ref.replace(/^refs\//, '')}`,
              object: {
                sha: found.sha,
                type: found.ref.startsWith('refs/tags/') ? 'tag' : 'commit',
                url: `${baseUrl}/repos/${owner}/${repoName}/git/commits/${found.sha}`
              }
            })
            return
          }
          if (method === 'DELETE') {
            const memory = state.memoryRefs.get(repoKey(owner, repoName))
            memory?.delete(wanted)
            if (repo.barePath) await gitIn(repo.barePath, ['update-ref', '-d', wanted])
            sendEmpty(res, 204)
            return
          }
          if (method === 'PATCH') {
            const parsed = parseJsonBody(body)
            const sha = typeof parsed.sha === 'string' ? parsed.sha : ''
            const commit = state.commits.get(sha)
            if (!commit) {
              sendError(res, 422, 'Object does not exist')
              return
            }
            await setMemoryRef(repo, wanted, sha)
            sendJson(res, 200, {
              ref: wanted,
              node_id: `REF_${sha.slice(0, 8)}`,
              url: `${baseUrl}/repos/${owner}/${repoName}/git/refs/${wanted.replace(/^refs\//, '')}`,
              object: { sha, type: 'commit', url: `${baseUrl}/repos/${owner}/${repoName}/git/commits/${sha}` }
            })
            return
          }
          sendError(res, 405, 'Method Not Allowed')
          return
        }

        // Single ref alias: GET /repos/:o/:r/git/ref/heads/main
        if (area === 'ref' && rest.length >= 3) {
          const wanted = fullRef(rest.slice(2).join('/'))
          if (method !== 'GET') {
            sendError(res, 405, 'Method Not Allowed')
            return
          }
          const found = (await refsOf(repo)).find((entry) => entry.ref === wanted)
          if (!found) {
            sendError(res, 404, 'Not Found')
            return
          }
          sendJson(res, 200, {
            ref: found.ref,
            node_id: `REF_${found.sha.slice(0, 8)}`,
            url: `${baseUrl}/repos/${owner}/${repoName}/git/refs/${found.ref.replace(/^refs\//, '')}`,
            object: {
              sha: found.sha,
              type: found.ref.startsWith('refs/tags/') ? 'tag' : 'commit',
              url: `${baseUrl}/repos/${owner}/${repoName}/git/commits/${found.sha}`
            }
          })
          return
        }

        if (area === 'blobs' && rest[2] === undefined && method === 'POST') {
          const parsed = parseJsonBody(body)
          const raw = typeof parsed.content === 'string' ? parsed.content : ''
          const encoding = typeof parsed.encoding === 'string' ? parsed.encoding : 'utf-8'
          const content = encoding === 'base64' ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8')
          const sha = createBlob(content)
          sendJson(res, 201, { sha, url: `${baseUrl}/repos/${owner}/${repoName}/git/blobs/${sha}` })
          return
        }

        if (area === 'trees') {
          if (method === 'POST' && rest[2] === undefined) {
            const parsed = parseJsonBody(body)
            const baseTree = typeof parsed.base_tree === 'string' ? parsed.base_tree : ''
            const entries = new Map<string, FakeTreeEntry>()
            const base = baseTree ? state.trees.get(baseTree) : undefined
            if (base) for (const [path, entry] of base.entries) entries.set(path, entry)
            const incoming = Array.isArray(parsed.tree) ? parsed.tree : []
            for (const raw of incoming) {
              if (typeof raw !== 'object' || raw === null) continue
              const item = raw as Record<string, unknown>
              const path = typeof item.path === 'string' ? item.path.replace(/^\/+/, '') : ''
              if (!path) continue
              const type = item.type === 'tree' ? 'tree' : item.type === 'commit' ? 'commit' : 'blob'
              let sha = typeof item.sha === 'string' ? item.sha : ''
              if (!sha) {
                const content =
                  typeof item.content === 'string'
                    ? Buffer.from(item.content, 'utf8')
                    : Buffer.alloc(0)
                sha = createBlob(content)
              }
              entries.set(path, {
                path,
                mode: typeof item.mode === 'string' ? item.mode : type === 'tree' ? '040000' : '100644',
                type,
                sha
              })
            }
            const tree = createTree(entries)
            sendJson(res, 201, {
              sha: tree.sha,
              url: `${baseUrl}/repos/${owner}/${repoName}/git/trees/${tree.sha}`,
              tree: [...tree.entries.values()].map((entry) => ({
                path: entry.path,
                mode: entry.mode,
                type: entry.type,
                sha: entry.sha,
                size: entry.type === 'blob' ? (state.blobs.get(entry.sha)?.length ?? 0) : undefined
              })),
              truncated: false
            })
            return
          }
          if (method === 'GET' && rest[2] !== undefined) {
            const tree = state.trees.get(rest[2])
            if (!tree) {
              sendError(res, 404, 'Not Found')
              return
            }
            const recursive = url.searchParams.get('recursive') === '1'
            const rows: Array<Record<string, unknown>> = []
            const walk = (record: FakeTreeRecord, prefix: string): void => {
              for (const entry of record.entries.values()) {
                rows.push({
                  path: `${prefix}${entry.path}`,
                  mode: entry.mode,
                  type: entry.type,
                  sha: entry.sha,
                  size: entry.type === 'blob' ? (state.blobs.get(entry.sha)?.length ?? 0) : undefined
                })
                if (recursive && entry.type === 'tree') {
                  const child = state.trees.get(entry.sha)
                  if (child) walk(child, `${prefix}${entry.path}/`)
                }
              }
            }
            walk(tree, '')
            sendJson(res, 200, { sha: tree.sha, tree: rows, truncated: false })
            return
          }
        }

        if (area === 'commits') {
          if (method === 'POST' && rest[2] === undefined) {
            const parsed = parseJsonBody(body)
            const treeSha = typeof parsed.tree === 'string' ? parsed.tree : ''
            if (!state.trees.has(treeSha)) {
              sendError(res, 422, 'Tree does not exist')
              return
            }
            const parents = Array.isArray(parsed.parents)
              ? parsed.parents.filter((value): value is string => typeof value === 'string')
              : []
            const author = typeof parsed.author === 'object' && parsed.author !== null ? (parsed.author as Record<string, unknown>) : undefined
            const committer =
              typeof parsed.committer === 'object' && parsed.committer !== null
                ? (parsed.committer as Record<string, unknown>)
                : undefined
            const commit = createCommit(
              treeSha,
              parents,
              typeof parsed.message === 'string' ? parsed.message : '',
              author
                ? {
                    name: typeof author.name === 'string' ? author.name : undefined,
                    email: typeof author.email === 'string' ? author.email : undefined,
                    date: typeof author.date === 'string' ? author.date : undefined
                  }
                : undefined,
              committer
                ? {
                    name: typeof committer.name === 'string' ? committer.name : undefined,
                    email: typeof committer.email === 'string' ? committer.email : undefined,
                    date: typeof committer.date === 'string' ? committer.date : undefined
                  }
                : undefined
            )
            sendJson(res, 201, {
              sha: commit.sha,
              node_id: `C_${commit.sha.slice(0, 8)}`,
              url: `${baseUrl}/repos/${owner}/${repoName}/git/commits/${commit.sha}`,
              html_url: `https://github.com/${owner}/${repoName}/commit/${commit.sha}`,
              author: commit.author,
              committer: commit.committer,
              message: commit.message,
              tree: { sha: commit.treeSha, url: `${baseUrl}/repos/${owner}/${repoName}/git/trees/${commit.treeSha}` },
              parents: commit.parents.map((sha) => ({ sha, url: `${baseUrl}/repos/${owner}/${repoName}/git/commits/${sha}` }))
            })
            return
          }
          if (method === 'GET' && rest[2] !== undefined) {
            const commit = state.commits.get(rest[2])
            if (!commit) {
              sendError(res, 404, 'Not Found')
              return
            }
            sendJson(res, 200, {
              sha: commit.sha,
              url: `${baseUrl}/repos/${owner}/${repoName}/git/commits/${commit.sha}`,
              html_url: `https://github.com/${owner}/${repoName}/commit/${commit.sha}`,
              author: commit.author,
              committer: commit.committer,
              message: commit.message,
              tree: { sha: commit.treeSha, url: `${baseUrl}/repos/${owner}/${repoName}/git/trees/${commit.treeSha}` },
              parents: commit.parents.map((sha) => ({ sha, url: `${baseUrl}/repos/${owner}/${repoName}/git/commits/${sha}` }))
            })
            return
          }
        }

        sendError(res, 404, 'Not Found')
        return
      }

      // --- actions --------------------------------------------------------
      if (rest[0] === 'actions') {
        const area = rest[1]
        if (area === 'workflows') {
          if (rest.length === 2 && method === 'GET') {
            sendJson(res, 200, { total_count: 1, workflows: [{ id: 1, name: 'yic', path: '.github/workflows/yic.yml', state: 'active' }] })
            return
          }
          if (rest.length === 3 && method === 'GET') {
            sendJson(res, 200, { id: 1, name: 'yic', path: `.github/workflows/${rest[2]}`, state: 'active' })
            return
          }
          if (rest.length >= 4 && rest[3] === 'dispatches' && method === 'POST') {
            const parsed = parseJsonBody(body)
            const inputs: Record<string, string> = {}
            if (typeof parsed.inputs === 'object' && parsed.inputs !== null) {
              for (const [key, value] of Object.entries(parsed.inputs as Record<string, unknown>)) {
                if (typeof value === 'string') inputs[key] = value
              }
            }
            const runId = state.nextRunId
            state.nextRunId += 1
            const ref = typeof parsed.ref === 'string' ? parsed.ref : `refs/heads/${repo.defaultBranch}`
            const dispatchFile = rest[2] as string
            let txn: string | null = null
            try {
              const parsedTask = inputs.task ? (JSON.parse(inputs.task) as { txn?: unknown }) : null
              txn = typeof parsedTask?.txn === 'string' ? parsedTask.txn : null
            } catch {
              txn = null
            }
            const run: FakeRun = {
              id: runId,
              owner,
              repo: repoName,
              workflowFile: dispatchFile,
              status: 'queued',
              conclusion: null,
              createdAt: Date.now(),
              updatedAt: null,
              runStartedAt: null,
              event: 'workflow_dispatch',
              name: dispatchFile,
              displayTitle: txn ? `yic ${txn}` : `run ${runId}`,
              headBranch: ref.replace(/^refs\/heads\//, ''),
              htmlUrl: `https://github.com/${owner}/${repoName}/actions/runs/${runId}`,
              manifestJson: inputs.task ?? null,
              inputs,
              jobs: [
                {
                  id: runId * 100,
                  name: 'yic',
                  status: 'completed',
                  conclusion: 'success',
                  steps: [
                    { name: 'Set up job', status: 'completed', conclusion: 'success' },
                    { name: 'Run relay', status: 'completed', conclusion: 'success' }
                  ]
                }
              ]
            }
            state.runs.set(runId, run)
            const registration: FakeDispatchRegistration = {
              owner,
              repo: repoName,
              workflowFile: dispatchFile,
              manifestJson: run.manifestJson,
              runId,
              at: Date.now()
            }
            state.registrations.push(registration)
            if (options.dispatchWithoutRunDetails === true) {
              res.writeHead(204)
              res.end()
            } else {
              sendJson(res, 201, {
                workflow_run_id: runId,
                run_url: `${baseUrl}/repos/${owner}/${repoName}/actions/runs/${runId}`,
                id: runId,
                url: `${baseUrl}/repos/${owner}/${repoName}/actions/runs/${runId}`
              })
            }
            res.on('finish', () => {
              if (!options.onDispatch) return
              const ctx: FakeDispatchContext = {
                owner,
                repo: repoName,
                workflowFile: dispatchFile,
                manifestJson: run.manifestJson,
                runId
              }
              void Promise.resolve()
                .then(() => options.onDispatch?.(ctx))
                .catch((error: unknown) => {
                  state.dispatchErrors.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error))
                })
            })
            return
          }
          sendError(res, 404, 'Not Found')
          return
        }

        if (area === 'runs') {
          if (rest.length === 2 && method === 'GET') {
            const event = url.searchParams.get('event')
            const perPageRaw = Number(url.searchParams.get('per_page') ?? '30')
            const perPage = Number.isFinite(perPageRaw) && perPageRaw > 0 ? perPageRaw : 30
            const pageRaw = Number(url.searchParams.get('page') ?? '1')
            const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1
            const createdRaw = url.searchParams.get('created')
            let createdFilter: { ts: number; inclusive: boolean } | null = null
            if (createdRaw) {
              const match = /^(>=|>)?\s*(.+)$/.exec(createdRaw)
              const dateText = match?.[2] ?? createdRaw
              const ts = Date.parse(dateText)
              if (Number.isFinite(ts)) createdFilter = { ts, inclusive: match?.[1] !== '>' }
            }
            let runs = [...state.runs.values()]
              .filter((run) => run.owner === owner && run.repo === repoName)
              .filter((run) => (event ? run.event === event : true))
              .filter((run) => {
                if (!createdFilter) return true
                return createdFilter.inclusive ? run.createdAt >= createdFilter.ts : run.createdAt > createdFilter.ts
              })
              .sort((a, b) => b.id - a.id)
            const totalCount = runs.length
            runs = runs.slice((page - 1) * perPage, (page - 1) * perPage + perPage)
            sendJson(res, 200, { total_count: totalCount, workflow_runs: runs.map(runJson) })
            return
          }
          const runId = Number(rest[2] ?? '0')
          if (rest[3] === undefined && method === 'GET') {
            const run = runFound(res, runId)
            if (!run) return
            sendJson(res, 200, runJson(run))
            return
          }
          if (rest[3] === 'jobs' && method === 'GET') {
            const run = runFound(res, runId)
            if (!run) return
            sendJson(res, 200, { total_count: run.jobs.length, jobs: run.jobs.map((job) => ({ ...job })) })
            return
          }
          if (rest[3] === 'logs' && method === 'GET') {
            const run = runFound(res, runId)
            if (!run) return
            res.writeHead(302, { Location: `${baseUrl}/fake-logs/${run.id}`, 'Content-Type': 'application/json' })
            res.end()
            return
          }
          if (rest[3] === 'timing' && method === 'GET') {
            const run = runFound(res, runId)
            if (!run) return
            sendJson(res, 200, { billable: {}, run_duration_ms: 1 })
            return
          }
          sendError(res, 404, 'Not Found')
          return
        }

        if (area === 'secrets') {
          const name = rest[2]
          if (name === 'public-key' && method === 'GET') {
            sendJson(res, 200, {
              key_id: 'k',
              key: Buffer.alloc(32, 7).toString('base64')
            })
            return
          }
          if (name === undefined && method === 'GET') {
            const stored = state.secrets.get(repoKey(owner, repoName))
            sendJson(res, 200, {
              total_count: stored ? stored.size : 0,
              secrets: stored ? [...stored.keys()].map((secretName) => ({ name: secretName, created_at: nowIso(Date.now()) })) : []
            })
            return
          }
          if (name !== undefined && method === 'PUT') {
            const parsed = parseJsonBody(body)
            const sealed = typeof parsed.encrypted_value === 'string' ? parsed.encrypted_value : ''
            let stored = state.secrets.get(repoKey(owner, repoName))
            if (!stored) {
              stored = new Map()
              state.secrets.set(repoKey(owner, repoName), stored)
            }
            stored.set(name, sealed)
            sendJson(res, 201, {})
            return
          }
          if (name !== undefined && method === 'DELETE') {
            state.secrets.get(repoKey(owner, repoName))?.delete(name)
            sendEmpty(res, 204)
            return
          }
          sendError(res, 404, 'Not Found')
          return
        }

        sendError(res, 404, 'Not Found')
        return
      }

      // --- contents API ---------------------------------------------------
      if (rest[0] === 'contents') {
        if (method !== 'GET') {
          sendError(res, 405, 'Method Not Allowed')
          return
        }
        const filePath = rest.slice(1).join('/')
        const files = await filesAt(repo, url.searchParams.get('ref'))
        const direct = files.get(filePath)
        if (direct) {
          sendJson(res, 200, contentsJson(filePath, direct))
          return
        }
        const prefix = filePath.length > 0 ? `${filePath}/` : ''
        const hasChildren = [...files.keys()].some((candidate) => candidate.startsWith(prefix))
        if (hasChildren) {
          sendJson(res, 200, listContents(files, filePath))
          return
        }
        sendError(res, 404, 'Not Found')
        return
      }

      // --- branches -------------------------------------------------------
      if (rest[0] === 'branches' && method === 'GET') {
        const refs = (await refsOf(repo)).filter((entry) => entry.ref.startsWith('refs/heads/'))
        if (rest[1] === undefined) {
          sendJson(
            res,
            200,
            refs.map((entry) => ({
              name: entry.ref.replace(/^refs\/heads\//, ''),
              commit: { sha: entry.sha },
              protected: false
            }))
          )
          return
        }
        const found = refs.find((entry) => entry.ref === `refs/heads/${rest[1]}`)
        if (!found) {
          sendError(res, 404, 'Not Found')
          return
        }
        sendJson(res, 200, { name: rest[1], commit: { sha: found.sha }, protected: false })
        return
      }

      sendError(res, 404, 'Not Found')
      return
    }

    sendError(res, 404, 'Not Found')
  }

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      try {
        sendJson(res, 500, { message: `fake github: ${message}` })
      } catch {
        // response already started
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}`

  const setRun = (runId: number, patch: Partial<FakeRun>): void => {
    const run = state.runs.get(runId)
    if (!run) throw new Error(`fake github: run ${runId} does not exist`)
    Object.assign(run, patch)
    run.updatedAt = patch.updatedAt ?? Date.now()
  }

  const pushRun = (input: Partial<FakeRun> & { id?: number }): FakeRun => {
    const runId = input.id ?? state.nextRunId
    if (!input.id) state.nextRunId = runId + 1
    const now = Date.now()
    const run: FakeRun = {
      id: runId,
      owner: state.user.login,
      repo: 'unknown',
      workflowFile: 'yic.yml',
      status: 'queued',
      conclusion: null,
      createdAt: now,
      updatedAt: null,
      runStartedAt: null,
      event: 'workflow_dispatch',
      name: 'yic.yml',
      displayTitle: `run ${runId}`,
      headBranch: 'main',
      htmlUrl: `https://github.com/${state.user.login}/unknown/actions/runs/${runId}`,
      manifestJson: null,
      inputs: {},
      jobs: [
        {
          id: runId * 100,
          name: 'yic',
          status: 'queued',
          conclusion: null,
          steps: [{ name: 'Set up job', status: 'queued', conclusion: null }]
        }
      ],
      ...input
    }
    state.runs.set(runId, run)
    return run
  }

  const addBareRepo = (
    owner: string,
    repo: string,
    barePath: string,
    bareOptions: { private?: boolean; defaultBranch?: string } = {}
  ): FakeRepo => {
    const key = repoKey(owner, repo)
    const existing = state.repos.get(key)
    const record: FakeRepo = {
      owner,
      name: repo,
      private: bareOptions.private ?? existing?.private ?? false,
      defaultBranch: bareOptions.defaultBranch ?? existing?.defaultBranch ?? 'main',
      barePath,
      createdAt: existing?.createdAt ?? Date.now()
    }
    state.repos.set(key, record)
    return record
  }

  return {
    get url(): string {
      return baseUrl
    },
    state,
    repos: state.repos,
    registrations: state.registrations,
    setRun,
    pushRun,
    addBareRepo,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
