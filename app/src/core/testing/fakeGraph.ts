/**
 * Fake Microsoft Graph (OneDrive AppFolder) server for e2e tests.
 *
 * Implements exactly the surface `core/onedrive/graph.ts` needs, with
 * AppFolder-relative paths (`in/<txn>.tar`, `out/<txn>.tar`):
 *
 *  - `/me`, `/me/drive` (quota), `/me/drive/special/approot`
 *  - children listing (root and nested folders)
 *  - stat / Range download / small `PUT …/content`
 *  - resumable upload sessions (`createUploadSession` + chunked `PUT /upload/:id`)
 *  - delete (recursive), `deleteAll` support, quota accounting
 *
 * Bytes live in an in-memory `Map`; the data is complete and streamable, so the
 * real relay child process can download a task package from this server and the
 * APP can download a result package from it. `deleted` records every removal so
 * a test can assert workflow cleanup (D50) — the uplink package is deleted once
 * its run is over.
 *
 * The base URL is the server root without a `/v1.0` suffix: tests pass it as
 * `config.onedrive.graphBase`.
 */

import { createHash, randomBytes } from 'node:crypto'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface FakeGraphRequest {
  method: string
  path: string
}

export interface FakeGraphState {
  /** AppFolder-relative path (`in/x.tar`) → bytes. */
  files: Map<string, Buffer>
  /** Explicit folders, including empty ones created by `ensureFolder`. */
  folders: Set<string>
  /** Every request, in order (assert on upload/download/delete order). */
  requests: FakeGraphRequest[]
  /** Removed paths, in order (D50 workflow cleanup assertions). */
  deleted: string[]
  /** Sum of all file sizes currently stored. */
  quotaUsed(): number
}

export interface FakeGraphOptions {
  /** Scratch directory (accepted for tests that want a disk-backed variant). */
  rootDir?: string
  /** Total quota in bytes; defaults to 5 GB. */
  quotaTotal?: number
}

export interface FakeGraphServer {
  /** Pass as `config.onedrive.graphBase` (no `/v1.0` suffix). */
  url: string
  close(): Promise<void>
  state: FakeGraphState
  /** Put bytes directly into the AppFolder (test setup). */
  seedFile(path: string, data: string | Buffer): void
  /** Removed paths (same array as `state.deleted`). */
  deleted: string[]
}

const DEFAULT_QUOTA = 5 * 1024 * 1024 * 1024

function sha1(input: string): string {
  return createHash('sha1').update(input).digest('hex')
}

function normalizePath(raw: string): string {
  return raw
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      try {
        return decodeURIComponent(part)
      } catch {
        return part
      }
    })
    .join('/')
}

/** Parent folder paths of `value`, inclusive of every ancestor (`a`, `a/b`). */
function ancestorsOf(value: string): string[] {
  const parts = value.split('/').filter(Boolean)
  const out: string[] = []
  for (let index = 1; index <= parts.length; index += 1) out.push(parts.slice(0, index).join('/'))
  return out
}

export async function createFakeGraphServer(options: FakeGraphOptions = {}): Promise<FakeGraphServer> {
  const quotaTotal = options.quotaTotal ?? DEFAULT_QUOTA
  const files = new Map<string, Buffer>()
  const folders = new Set<string>()
  const modified = new Map<string, number>()
  const requests: FakeGraphRequest[] = []
  const deleted: string[] = []
  const uploadSessions = new Map<string, FakeUploadSession>()
  let baseUrl = 'http://127.0.0.1:0'

  interface FakeUploadSession {
    id: string
    path: string
    total: number | null
    buffer: Buffer
    receivedBytes: number
    ranges: Array<{ start: number; end: number }>
    aborted: boolean
  }

  /** First ranges still missing from a session (Graph `nextExpectedRanges`). */
  const missingRanges = (session: FakeUploadSession): string[] => {
    if (session.total === null) {
      let cursor = 0
      for (const range of session.ranges) cursor = Math.max(cursor, range.end + 1)
      return [`${cursor}-`]
    }
    const sorted = [...session.ranges].sort((a, b) => a.start - b.start)
    const gaps: string[] = []
    let pos = 0
    for (const range of sorted) {
      if (range.start <= pos) {
        pos = Math.max(pos, range.end + 1)
      } else {
        gaps.push(`${pos}-${Math.min(range.start - 1, session.total - 1)}`)
        pos = Math.max(pos, range.end + 1)
      }
    }
    if (pos < session.total) gaps.push(`${pos}-${session.total - 1}`)
    return gaps
  }

  const state: FakeGraphState = {
    files,
    folders,
    requests,
    deleted,
    quotaUsed(): number {
      let total = 0
      for (const content of files.values()) total += content.length
      return total
    }
  }

  const quotaJson = (): Record<string, unknown> => {
    const used = state.quotaUsed()
    return {
      deleted: 0,
      remaining: Math.max(0, quotaTotal - used),
      state: 'normal',
      total: quotaTotal,
      used
    }
  }

  const ensureParents = (path: string): void => {
    for (const ancestor of ancestorsOf(path).slice(0, -1)) folders.add(ancestor)
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    if (parent.length > 0) folders.add(parent)
  }

  const seedFile = (path: string, data: string | Buffer): void => {
    const normalized = normalizePath(path)
    const content = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data, 'utf8')
    files.set(normalized, content)
    ensureParents(normalized)
    modified.set(normalized, Date.now())
  }

  const fileItemJson = (path: string, content: Buffer): Record<string, unknown> => {
    const name = path.split('/').filter(Boolean).pop() ?? path
    const parentPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    return {
      id: `file_${sha1(`file:${path}`).slice(0, 16)}`,
      name,
      size: content.length,
      lastModifiedDateTime: new Date(modified.get(path) ?? Date.now()).toISOString(),
      createdDateTime: new Date(modified.get(path) ?? Date.now()).toISOString(),
      file: { mimeType: 'application/octet-stream', hashes: {} },
      parentReference: {
        driveId: 'drive1',
        driveType: 'personal',
        id: parentPath.length > 0 ? `folder_${sha1(`folder:${parentPath}`).slice(0, 16)}` : 'approot',
        name: parentPath.split('/').filter(Boolean).pop() ?? 'Yichuan',
        path: `/drive/root:/Apps/Yichuan${parentPath.length > 0 ? `/${parentPath}` : ''}`
      },
      '@microsoft.graph.downloadUrl': `${baseUrl}/me/drive/special/approot:/${path}:/content`
    }
  }

  const folderItemJson = (path: string): Record<string, unknown> => {
    const name = path.split('/').filter(Boolean).pop() ?? 'Yichuan'
    const parentPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    const childCount = directChildren(path).length
    return {
      id: path.length === 0 ? 'approot' : `folder_${sha1(`folder:${path}`).slice(0, 16)}`,
      name,
      size: 0,
      lastModifiedDateTime: new Date().toISOString(),
      createdDateTime: new Date().toISOString(),
      folder: { childCount },
      parentReference: {
        driveId: 'drive1',
        driveType: 'personal',
        id: parentPath.length > 0 ? `folder_${sha1(`folder:${parentPath}`).slice(0, 16)}` : 'approot',
        name: parentPath.split('/').filter(Boolean).pop() ?? 'root',
        path: `/drive/root:/Apps/Yichuan${parentPath.length > 0 ? `/${parentPath}` : ''}`
      }
    }
  }

  function directChildren(folderPath: string): Array<{ name: string; isFolder: boolean; path: string }> {
    const prefix = folderPath.length > 0 ? `${folderPath}/` : ''
    const seen = new Map<string, { name: string; isFolder: boolean; path: string }>()
    const consider = (path: string, isFolder: boolean): void => {
      if (prefix.length > 0 && !path.startsWith(prefix)) return
      const rest = prefix.length > 0 ? path.slice(prefix.length) : path
      if (rest.length === 0) return
      const slash = rest.indexOf('/')
      const name = slash >= 0 ? rest.slice(0, slash) : rest
      const isDir = isFolder || slash >= 0
      const childPath = `${prefix}${name}`
      if (!seen.has(name)) seen.set(name, { name, isFolder: isDir, path: childPath })
    }
    for (const path of folders) consider(path, true)
    for (const path of files.keys()) consider(path, false)
    const rows = [...seen.values()]
    rows.sort((a, b) => (a.name === b.name ? 0 : a.name < b.name ? -1 : 1))
    return rows
  }

  const statItem = (path: string): Record<string, unknown> | null => {
    const content = files.get(path)
    if (content) return fileItemJson(path, content)
    if (folders.has(path) || directChildren(path).length > 0 || path.length === 0) return folderItemJson(path)
    return null
  }

  const deleteItem = (path: string): boolean => {
    if (files.delete(path)) {
      modified.delete(path)
      deleted.push(path)
      return true
    }
    if (folders.has(path) || directChildren(path).some((child) => child.path === path || child.isFolder)) {
      const prefix = `${path}/`
      for (const filePath of [...files.keys()]) {
        if (filePath.startsWith(prefix)) {
          files.delete(filePath)
          modified.delete(filePath)
          deleted.push(filePath)
        }
      }
      for (const folderPath of [...folders]) {
        if (folderPath === path || folderPath.startsWith(prefix)) folders.delete(folderPath)
      }
      deleted.push(path)
      return true
    }
    return false
  }

  const jsonHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
    'Content-Type': 'application/json; charset=utf-8',
    'OData-Version': '4.0',
    ...extra
  })

  const sendJson = (res: http.ServerResponse, status: number, body?: unknown, extra: Record<string, string> = {}): void => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const headers: Record<string, string> = jsonHeaders(extra)
    if (data) headers['Content-Length'] = String(data.length)
    res.writeHead(status, headers)
    res.end(data ?? undefined)
  }

  const sendODataError = (res: http.ServerResponse, status: number, code: string, message: string): void => {
    sendJson(res, status, { error: { code, message, innerError: { 'request-id': randomBytes(8).toString('hex') } } })
  }

  const readBody = (req: http.IncomingMessage): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })

  /**
   * Parse Graph AppFolder addressing:
   *  - `/me/drive/special/approot`                     → root stat
   *  - `/me/drive/special/approot/children`            → root children
   *  - `/me/drive/special/approot:/in/x.tar:`          → stat
   *  - `/me/drive/special/approot:/in/x.tar:/content`  → content
   *  - `/me/drive/special/approot:/in:/children`       → children of `in`
   */
  const parseAppFolder = (pathname: string): { path: string; action: string } | null => {
    const prefix = '/me/drive/special/approot'
    if (!pathname.startsWith(prefix)) return null
    const tail = pathname.slice(prefix.length)
    if (tail === '' || tail === '/') return { path: '', action: 'stat' }
    if (tail === '/children') return { path: '', action: 'children' }
    if (tail.startsWith(':')) {
      const rest = tail.slice(1)
      const colon = rest.indexOf(':')
      const pathPart = colon >= 0 ? rest.slice(0, colon) : rest
      const actionRaw = colon >= 0 ? rest.slice(colon + 1) : ''
      const normalizedAction = actionRaw.replace(/^\/+/, '').toLowerCase()
      const action = normalizedAction.length === 0 ? 'stat' : normalizedAction
      return { path: normalizePath(pathPart), action }
    }
    return null
  }

  const commitUpload = (session: FakeUploadSession, res: http.ServerResponse): void => {
    const size = session.total ?? session.receivedBytes
    const content = session.buffer.subarray(0, size)
    files.set(session.path, Buffer.from(content))
    ensureParents(session.path)
    modified.set(session.path, Date.now())
    uploadSessions.delete(session.id)
    sendJson(res, 201, fileItemJson(session.path, content))
  }

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? '/'
    const url = new URL(rawUrl, 'http://127.0.0.1')
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    requests.push({ method, path: pathname })

    // --- upload session chunk endpoint ------------------------------------
    if (pathname.startsWith('/upload/')) {
      const sessionId = pathname.slice('/upload/'.length).split('/')[0] ?? ''
      const session = uploadSessions.get(sessionId)
      if (!session) {
        sendODataError(res, 404, 'itemNotFound', 'upload session not found')
        return
      }
      if (method !== 'PUT') {
        sendODataError(res, 405, 'invalidRequest', 'method not allowed')
        return
      }
      const body = await readBody(req)
      const rangeHeader = typeof req.headers['content-range'] === 'string' ? req.headers['content-range'] : ''
      const range = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(rangeHeader)
      if (range) {
        const start = Number(range[1])
        const end = Number(range[2])
        const totalRaw = range[3]
        const total = totalRaw === '*' || totalRaw === undefined ? null : Number(totalRaw)
        if (total !== null && (session.total !== total || session.buffer.length !== total)) {
          const grown = Buffer.alloc(total)
          session.buffer.copy(grown, 0, 0, Math.min(session.buffer.length, grown.length))
          session.buffer = grown
          session.total = total
        }
        if (session.buffer.length < end + 1) {
          const grown = Buffer.alloc(end + 1)
          session.buffer.copy(grown, 0, 0, Math.min(session.buffer.length, grown.length))
          session.buffer = grown
        }
        body.copy(session.buffer, start)
        session.receivedBytes += body.length
        session.ranges.push({ start, end })
        const complete = session.total !== null && session.receivedBytes >= session.total
        if (complete) {
          commitUpload(session, res)
          return
        }
        sendJson(res, 202, {
          expirationDateTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          nextExpectedRanges: missingRanges(session),
          uploadUrl: `${baseUrl}/upload/${session.id}`
        })
        return
      }
      // No Content-Range: whole-file upload through the session.
      session.buffer = body
      session.receivedBytes = body.length
      session.total = body.length
      commitUpload(session, res)
      return
    }

    // --- /me --------------------------------------------------------------
    if (pathname === '/me' && method === 'GET') {
      sendJson(res, 200, {
        '@odata.context': `${baseUrl}/v1.0/$metadata#users/$entity`,
        id: 'user1',
        displayName: 'Test User',
        mail: 'tester@example.com',
        userPrincipalName: 'tester@example.com'
      })
      return
    }

    if (pathname === '/me/drive' && method === 'GET') {
      sendJson(res, 200, {
        '@odata.context': `${baseUrl}/v1.0/$metadata#drives/$entity`,
        id: 'drive1',
        driveType: 'personal',
        name: 'OneDrive',
        owner: { user: { id: 'user1', displayName: 'Test User' } },
        quota: quotaJson()
      })
      return
    }

    // --- AppFolder addressing --------------------------------------------
    const parsed = parseAppFolder(pathname)
    if (parsed) {
      const targetPath = parsed.path
      const action = parsed.action

      if (method === 'GET' && action === 'stat' && targetPath.length === 0) {
        sendJson(res, 200, {
          '@odata.context': `${baseUrl}/v1.0/$metadata#drives('drive1')/special/approot`,
          ...folderItemJson('')
        })
        return
      }

      if (method === 'GET' && action === 'children') {
        const rows = directChildren(targetPath)
        if (targetPath.length > 0 && !folders.has(targetPath) && rows.length === 0 && !directChildren(targetPath).length) {
          // Unknown folder path: Graph answers 404.
          if (![...files.keys()].some((candidate) => candidate.startsWith(`${targetPath}/`))) {
            sendODataError(res, 404, 'itemNotFound', `folder not found: ${targetPath}`)
            return
          }
        }
        sendJson(res, 200, {
          '@odata.context': `${baseUrl}/v1.0/$metadata#Collection(driveItem)`,
          value: rows.map((row) => (row.isFolder ? folderItemJson(row.path) : fileItemJson(row.path, files.get(row.path) as Buffer)))
        })
        return
      }

      if (method === 'GET' && action === 'stat') {
        const item = statItem(targetPath)
        if (!item) {
          sendODataError(res, 404, 'itemNotFound', `item not found: ${targetPath}`)
          return
        }
        sendJson(res, 200, item)
        return
      }

      if ((method === 'GET' || method === 'HEAD') && action === 'content') {
        const content = files.get(targetPath)
        if (!content) {
          sendODataError(res, 404, 'itemNotFound', `item not found: ${targetPath}`)
          return
        }
        const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : ''
        if (rangeHeader) {
          const range = /bytes=(\d*)-(\d*)/.exec(rangeHeader)
          if (range) {
            const total = content.length
            const start = range[1] ? Number(range[1]) : 0
            const end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1
            if (start > end || start >= total) {
              res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Content-Length': '0' })
              res.end()
              return
            }
            const slice = content.subarray(start, end + 1)
            res.writeHead(206, {
              'Content-Type': 'application/octet-stream',
              'Accept-Ranges': 'bytes',
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Content-Length': String(slice.length)
            })
            res.end(method === 'HEAD' ? undefined : slice)
            return
          }
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'Content-Length': String(content.length)
        })
        res.end(method === 'HEAD' ? undefined : content)
        return
      }

      if (method === 'PUT' && action === 'content') {
        const body = await readBody(req)
        files.set(targetPath, body)
        ensureParents(targetPath)
        modified.set(targetPath, Date.now())
        sendJson(res, 201, fileItemJson(targetPath, body))
        return
      }

      if (method === 'POST' && action === 'createuploadsession') {
        const id = randomBytes(12).toString('hex')
        const session: FakeUploadSession = {
          id,
          path: targetPath,
          total: null,
          buffer: Buffer.alloc(0),
          receivedBytes: 0,
          ranges: [],
          aborted: false
        }
        uploadSessions.set(id, session)
        sendJson(res, 200, {
          '@odata.context': `${baseUrl}/v1.0/$metadata#microsoft.graph.uploadSession`,
          uploadUrl: `${baseUrl}/upload/${id}`,
          expirationDateTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          nextExpectedRanges: ['0-']
        })
        return
      }

      if (method === 'POST' && action === 'children') {
        const body = await readBody(req)
        let parsedBody: Record<string, unknown> = {}
        try {
          const value: unknown = JSON.parse(body.toString('utf8'))
          if (typeof value === 'object' && value !== null) parsedBody = value as Record<string, unknown>
        } catch {
          parsedBody = {}
        }
        const name = typeof parsedBody.name === 'string' ? parsedBody.name.trim() : ''
        if (!name) {
          sendODataError(res, 422, 'invalidRequest', 'name is required')
          return
        }
        const childPath = targetPath.length > 0 ? `${targetPath}/${name}` : name
        if (files.has(childPath)) {
          sendODataError(res, 409, 'nameAlreadyExists', `file already exists: ${childPath}`)
          return
        }
        for (const ancestor of ancestorsOf(childPath)) folders.add(ancestor)
        sendJson(res, 201, folderItemJson(childPath))
        return
      }

      if (method === 'DELETE' && (action === 'stat' || action === '')) {
        if (targetPath.length === 0) {
          sendODataError(res, 400, 'invalidRequest', 'cannot delete the AppFolder root')
          return
        }
        const removed = deleteItem(targetPath)
        if (!removed) {
          sendODataError(res, 404, 'itemNotFound', `item not found: ${targetPath}`)
          return
        }
        res.writeHead(204, { 'Content-Length': '0' })
        res.end()
        return
      }

      sendODataError(res, 405, 'invalidRequest', `unsupported ${method} ${pathname}`)
      return
    }

    sendODataError(res, 404, 'itemNotFound', `not found: ${pathname}`)
  }

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      try {
        sendODataError(res, 500, 'internalServerError', `fake graph: ${message}`)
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

  void options.rootDir

  return {
    get url(): string {
      return baseUrl
    },
    state,
    deleted,
    seedFile,
    async close(): Promise<void> {
      uploadSessions.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
