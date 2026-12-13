/**
 * Hand-written OneDrive Graph client (BUILD §1; D12: no rclone anywhere).
 *
 * Only AppFolder operations are in scope (D23): upload-session writes for
 * packages, Range downloads for result packages, folder listing/creation,
 * item stat, delete and the "space reclaim" wipe (F28/D56).
 *
 * The base URL is injectable (`graphBase`) so the whole thing is tested against
 * a local fake Graph server; no network is required in tests.
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { YichuanError, classifyNetworkError, isYichuanError } from '../errors'
import type {
  DownloadResult,
  GraphClient,
  GraphClientOptions,
  ODItem,
  ODQuota,
  ProgressSink,
  UploadResult
} from '../ports'
import { ensureDir } from '../util/json'

const DEFAULT_UPLOAD_CHUNK = 10 * 1024 * 1024
const DEFAULT_DOWNLOAD_CHUNK = 8 * 1024 * 1024
const GRAPH_CHUNK_ALIGN = 320 * 1024
const SIMPLE_UPLOAD_LIMIT = 4 * 1024 * 1024
const GRAPH_TIMEOUT_MS = 60_000
const TRANSFER_TIMEOUT_MS = 300_000
const RETRY_ATTEMPTS = 3
const RETRY_BASE_DELAY_MS = 300

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function alignChunk(size: number): number {
  const aligned = Math.ceil(size / GRAPH_CHUNK_ALIGN) * GRAPH_CHUNK_ALIGN
  return Math.max(GRAPH_CHUNK_ALIGN, aligned)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function encodeGraphPath(value: string): string {
  return value
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function mapItem(raw: unknown, pathPrefix: string): ODItem | null {
  const record = asRecord(raw)
  if (!record) return null
  const name = asString(record.name) ?? ''
  const isFolder = asRecord(record.folder) !== null
  return {
    name,
    path: pathPrefix.length > 0 ? `${pathPrefix}/${name}` : name,
    size: asNumber(record.size) ?? 0,
    lastModifiedAt: (() => {
      const iso = asString(record.lastModifiedDateTime)
      const parsed = iso !== null ? Date.parse(iso) : Number.NaN
      return Number.isNaN(parsed) ? 0 : parsed
    })(),
    isFolder,
    id: asString(record.id) ?? ''
  }
}

export function createGraphClient(options: GraphClientOptions): GraphClient {
  const accessToken = options.accessToken
  const graphBase = options.graphBase.replace(/\/+$/u, '')
  const uploadChunkSize = alignChunk(options.chunkSize ?? DEFAULT_UPLOAD_CHUNK)
  const downloadChunkSize = Math.max(GRAPH_CHUNK_ALIGN, options.downloadChunkSize ?? DEFAULT_DOWNLOAD_CHUNK)
  const userAgent = options.userAgent ?? 'yichuan/0.1'
  // D109: main injects Electron net.fetch so Graph calls obey the proxy setting.
  const doFetch = options.fetch ?? fetch
  const approot = `${graphBase}/me/drive/special/approot`

  const headers = (extra?: Record<string, string>): Record<string, string> => ({
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': userAgent,
    ...(extra ?? {})
  })

  const mapHttpError = (status: number, bodyText: string): YichuanError => {
    const detail = `HTTP ${status}: ${bodyText.replace(/\s+/gu, ' ').trim().slice(0, 500)}`
    if (status === 401 || status === 403) {
      return new YichuanError('auth', 'OneDrive 授权已失效或权限不足，请重新授权。', {
        action: 'reauthorize',
        detail
      })
    }
    return new YichuanError('od_error', 'OneDrive 请求失败，请稍后重试。', { detail })
  }

  const send = async (
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: BodyInit | Buffer; timeoutMs?: number }
  ): Promise<Response> => {
    let response: Response
    try {
      response = await doFetch(url, {
        method: init.method ?? 'GET',
        headers: init.headers ?? headers(),
        body: init.body as BodyInit | undefined,
        signal: AbortSignal.timeout(init.timeoutMs ?? GRAPH_TIMEOUT_MS),
        redirect: 'follow'
      })
    } catch (err) {
      if (isYichuanError(err)) throw err
      throw new YichuanError('od_error', 'OneDrive 网络请求失败，请检查网络后重试。', {
        detail: err instanceof Error ? err.message : String(err),
        cause: err
      })
    }
    return response
  }

  const json = async (url: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<{
    response: Response
    body: unknown
  }> => {
    const body = init.body !== undefined ? JSON.stringify(init.body) : undefined
    const response = await send(url, {
      ...(init.method !== undefined ? { method: init.method } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(init.body !== undefined ? { headers: headers({ 'Content-Type': 'application/json' }) } : {}),
      ...(init.timeoutMs !== undefined ? { timeoutMs: init.timeoutMs } : {})
    })
    const text = await response.text()
    let parsed: unknown = null
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = text
      }
    }
    if (!response.ok) throw mapHttpError(response.status, text)
    return { response, body: parsed }
  }

  const ensureAppFolder = async (): Promise<{ driveId: string; folderId: string; name: string; webUrl: string | null }> => {
    const { body } = await json(`${approot}?$select=id,name,webUrl,parentReference`)
    const record = asRecord(body)
    const parent = asRecord(record?.parentReference)
    return {
      driveId: asString(parent?.driveId) ?? '',
      folderId: asString(record?.id) ?? '',
      name: asString(record?.name) ?? '',
      webUrl: asString(record?.webUrl)
    }
  }

  const stat = async (itemPath: string): Promise<ODItem | null> => {
    const cleaned = itemPath.replace(/^\/+|\/+$/gu, '')
    const url =
      cleaned.length === 0
        ? `${approot}?$select=id,name,size,lastModifiedDateTime,folder,file,webUrl`
        : `${approot}:/${encodeGraphPath(cleaned)}:?$select=id,name,size,lastModifiedDateTime,folder,file,webUrl`
    const response = await send(url, {})
    if (response.status === 404) return null
    const text = await response.text()
    if (!response.ok) throw mapHttpError(response.status, text)
    let parsed: unknown = null
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    return mapItem(parsed, cleaned.includes('/') ? cleaned.slice(0, cleaned.lastIndexOf('/')) : '')
  }

  const list = async (folderPath: string): Promise<ODItem[]> => {
    const cleaned = folderPath.replace(/^\/+|\/+$/gu, '')
    let url = cleaned.length === 0 ? `${approot}/children` : `${approot}:/${encodeGraphPath(cleaned)}:/children`
    const items: ODItem[] = []
    let guard = 0
    while (url.length > 0 && guard < 100) {
      guard += 1
      const { body } = await json(url)
      const record = asRecord(body)
      const values = record?.value
      if (Array.isArray(values)) {
        for (const raw of values) {
          const item = mapItem(raw, cleaned)
          if (item !== null) items.push(item)
        }
      }
      const next = asString(record?.['@odata.nextLink'])
      url = next ?? ''
    }
    return items
  }

  const deleteItem = async (itemPath: string): Promise<boolean> => {
    const cleaned = itemPath.replace(/^\/+|\/+$/gu, '')
    const response = await send(`${approot}:/${encodeGraphPath(cleaned)}:`, { method: 'DELETE' })
    if (response.status === 404) return false
    if (!response.ok) {
      const text = await response.text()
      throw mapHttpError(response.status, text)
    }
    return true
  }

  const deleteRecursive = async (folderPath: string): Promise<number> => {
    let removed = 0
    const children = await list(folderPath)
    for (const child of children) {
      if (child.isFolder) {
        removed += await deleteRecursive(child.path)
      }
      if (await deleteItem(child.path)) removed += 1
    }
    return removed
  }

  const uploadSimple = async (itemPath: string, sourcePath: string): Promise<UploadResult> => {
    const buffer = await fs.readFile(sourcePath)
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const response = await send(`${approot}:/${encodeGraphPath(itemPath)}:/content`, {
      method: 'PUT',
      headers: headers({ 'Content-Type': 'application/octet-stream' }),
      body: buffer,
      timeoutMs: TRANSFER_TIMEOUT_MS
    })
    if (!response.ok) {
      const text = await response.text()
      throw mapHttpError(response.status, text)
    }
    await response.text()
    const uploaded = await stat(itemPath)
    if (uploaded === null || uploaded.size !== buffer.length) {
      throw new YichuanError('od_error', '上传后校验文件大小失败，请重试。', {
        detail: `expected ${buffer.length}, got ${uploaded?.size ?? 'missing'}`
      })
    }
    return { size: buffer.length, sha256 }
  }

  const uploadChunked = async (
    itemPath: string,
    sourcePath: string,
    size: number,
    onProgress?: ProgressSink
  ): Promise<UploadResult> => {
    const sessionResponse = await json(`${approot}:/${encodeGraphPath(itemPath)}:/createUploadSession`, {
      method: 'POST',
      body: { item: { '@microsoft.graph.conflictBehavior': 'replace' } }
    })
    const session = asRecord(sessionResponse.body)
    const uploadUrl = asString(session?.uploadUrl)
    if (uploadUrl === null || uploadUrl.length === 0) {
      throw new YichuanError('od_error', 'OneDrive 未返回上传会话地址，请重试。', {
        detail: 'createUploadSession response missing uploadUrl'
      })
    }
    const hash = createHash('sha256')
    const handle = await fs.open(sourcePath, 'r')
    let transferred = 0
    try {
      while (transferred < size) {
        const length = Math.min(uploadChunkSize, size - transferred)
        const buffer = Buffer.alloc(length)
        const read = await handle.read(buffer, 0, length, transferred)
        if (read.bytesRead !== length) {
          throw new YichuanError('od_error', '读取待上传文件失败。', {
            detail: `expected ${length} bytes at ${transferred}, got ${read.bytesRead}`
          })
        }
        let chunkOk = false
        let lastDetail = ''
        for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt += 1) {
          try {
            const response = await send(uploadUrl, {
              method: 'PUT',
              headers: headers({
                'Content-Length': String(length),
                'Content-Range': `bytes ${transferred}-${transferred + length - 1}/${size}`
              }),
              body: buffer,
              timeoutMs: TRANSFER_TIMEOUT_MS
            })
            if (response.status === 200 || response.status === 201 || response.status === 202) {
              chunkOk = true
              await response.text()
              break
            }
            const text = await response.text()
            lastDetail = `HTTP ${response.status}: ${text.slice(0, 300)}`
            const retryable = response.status >= 500 || response.status === 408 || response.status === 429
            if (!retryable) throw mapHttpError(response.status, text)
            if (attempt < RETRY_ATTEMPTS - 1) await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt)
          } catch (err) {
            // Transport-level failures (fetch/abort) carry a cause and are
            // retryable; HTTP errors mapped above are not.
            if (isYichuanError(err) && err.cause === undefined) throw err
            lastDetail = err instanceof Error ? err.message : String(err)
            if (attempt < RETRY_ATTEMPTS - 1) await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt)
          }
        }
        if (!chunkOk) {
          throw new YichuanError('od_error', 'OneDrive 分块上传失败，请重试。', { detail: lastDetail })
        }
        hash.update(buffer)
        transferred += length
        if (onProgress) onProgress({ transferred, total: size })
      }
    } finally {
      await handle.close().catch(() => undefined)
    }
    const uploaded = await stat(itemPath)
    if (uploaded === null || uploaded.size !== size) {
      throw new YichuanError('od_error', '上传后校验文件大小失败，请重试。', {
        detail: `expected ${size}, got ${uploaded?.size ?? 'missing'}`
      })
    }
    return { size, sha256: hash.digest('hex') }
  }

  const download = async (
    itemPath: string,
    destPath: string,
    onProgress?: (progress: { transferred: number; total: number }) => void
  ): Promise<DownloadResult> => {
    const cleaned = itemPath.replace(/^\/+|\/+$/gu, '')
    const item = await stat(cleaned)
    if (item === null) {
      throw new YichuanError('target_not_found', 'OneDrive 上的文件不存在。', { detail: cleaned })
    }
    const size = item.size
    await ensureDir(path.dirname(destPath))
    const hash = createHash('sha256')
    const handle = await fs.open(destPath, 'w')
    let offset = 0
    try {
      while (offset < size) {
        const length = Math.min(downloadChunkSize, size - offset)
        let chunk: Buffer | null = null
        let lastDetail = ''
        for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt += 1) {
          try {
            const response = await send(`${approot}:/${encodeGraphPath(cleaned)}:/content`, {
              headers: headers({ Range: `bytes=${offset}-${offset + length - 1}` }),
              timeoutMs: TRANSFER_TIMEOUT_MS
            })
            if (response.status === 206 || response.status === 200) {
              chunk = Buffer.from(await response.arrayBuffer())
              break
            }
            if (response.status === 416) {
              // Already at/after the end; treat as complete after size check.
              chunk = Buffer.alloc(0)
              break
            }
            if (response.status === 409) {
              lastDetail = 'HTTP 409'
              if (attempt < RETRY_ATTEMPTS - 1) await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt)
              continue
            }
            const text = await response.text()
            lastDetail = `HTTP ${response.status}: ${text.slice(0, 300)}`
            const retryable = response.status >= 500 || response.status === 408 || response.status === 429
            if (!retryable) throw mapHttpError(response.status, text)
            if (attempt < RETRY_ATTEMPTS - 1) await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt)
          } catch (err) {
            if (isYichuanError(err) && err.cause === undefined) throw err
            lastDetail = err instanceof Error ? err.message : String(err)
            if (attempt < RETRY_ATTEMPTS - 1) await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt)
          }
        }
        if (chunk === null) {
          throw new YichuanError('od_error', 'OneDrive 分段下载失败，请重试。', { detail: lastDetail })
        }
        if (chunk.length === 0) break
        // A server that ignores Range answers 200 with the whole body; restart
        // the file so the result is still correct.
        if (chunk.length > length) {
          await handle.truncate(0)
          offset = 0
        }
        await handle.write(chunk, 0, chunk.length, offset)
        hash.update(chunk)
        offset += chunk.length
        if (onProgress) onProgress({ transferred: Math.min(offset, size), total: size })
      }
    } finally {
      await handle.close().catch(() => undefined)
    }
    if (offset < size) {
      throw new YichuanError('od_error', 'OneDrive 下载内容不完整，请重试。', {
        detail: `expected ${size} bytes, got ${offset}`
      })
    }
    return { size: offset, sha256: hash.digest('hex') }
  }

  return {
    async getAccount(): Promise<{ id: string; displayName: string; email: string | null }> {
      const { body } = await json(`${graphBase}/me`)
      const record = asRecord(body)
      return {
        id: asString(record?.id) ?? '',
        displayName: asString(record?.displayName) ?? '',
        email: asString(record?.mail) ?? asString(record?.userPrincipalName)
      }
    },

    async getQuota(): Promise<ODQuota> {
      const { body } = await json(`${graphBase}/me/drive?$select=quota`)
      const record = asRecord(body)
      const quota = asRecord(record?.quota)
      return {
        used: asNumber(quota?.used) ?? 0,
        total: asNumber(quota?.total) ?? 0,
        remaining: asNumber(quota?.remaining) ?? 0
      }
    },

    ensureAppFolder,

    async ensureFolder(folderPath: string): Promise<void> {
      const cleaned = folderPath.replace(/^\/+|\/+$/gu, '')
      if (cleaned.length === 0) return
      if (cleaned.includes('/')) {
        throw new YichuanError('invalid_request', 'OneDrive 目前只支持单层文件夹。', { detail: cleaned })
      }
      const existing = await stat(cleaned)
      if (existing !== null) {
        if (existing.isFolder) return
        throw new YichuanError('od_error', 'OneDrive 上已存在同名文件，无法创建文件夹。', { detail: cleaned })
      }
      // Graph creates missing parent folders for a plain PUT, while a direct
      // POST /children can answer 400/invalidRequest for AppFolder (observed on
      // personal OneDrive). Create the folder via a throwaway zero-byte file,
      // then remove the file; the folder itself remains.
      const marker = `${cleaned}/.yichuan-folder`
      const response = await send(`${approot}:/${encodeGraphPath(marker)}:/content`, {
        method: 'PUT',
        headers: headers({ 'Content-Type': 'application/octet-stream', 'Content-Length': '0' }),
        body: Buffer.alloc(0),
        timeoutMs: GRAPH_TIMEOUT_MS
      })
      if (!response.ok) {
        throw mapHttpError(response.status, await response.text())
      }
      await response.text()
      try {
        const removed = await send(`${approot}:/${encodeGraphPath(marker)}:`, { method: 'DELETE' })
        if (!removed.ok && removed.status !== 404) {
          await removed.text()
        }
      } catch {
        // The folder exists; a leftover marker is harmless.
      }
    },

    list,

    stat,

    async uploadFile(itemPath: string, sourcePath: string, onProgress?): Promise<UploadResult> {
      const cleaned = itemPath.replace(/^\/+|\/+$/gu, '')
      if (cleaned.length === 0) {
        throw new YichuanError('invalid_request', 'OneDrive 上传路径为空。', { detail: 'empty path' })
      }
      const statResult = await fs.stat(sourcePath)
      if (!statResult.isFile()) {
        throw new YichuanError('invalid_request', '待上传的不是文件。', { detail: sourcePath })
      }
      if (statResult.size <= SIMPLE_UPLOAD_LIMIT) {
        const result = await uploadSimple(cleaned, sourcePath)
        if (onProgress) onProgress({ transferred: result.size, total: result.size })
        return result
      }
      return uploadChunked(cleaned, sourcePath, statResult.size, onProgress)
    },

    async downloadToFile(itemPath: string, destPath: string, onProgress?): Promise<DownloadResult> {
      return download(itemPath, destPath, onProgress)
    },

    async delete(itemPath: string): Promise<boolean> {
      const cleaned = itemPath.replace(/^\/+|\/+$/gu, '')
      if (cleaned.length === 0) {
        throw new YichuanError('invalid_request', 'OneDrive 删除路径为空。', { detail: 'empty path' })
      }
      return deleteItem(cleaned)
    },

    async deleteAll(): Promise<number> {
      // D56: unconditional wipe; no per-item listing UI, no "keep yours" logic.
      return deleteRecursive('')
    }
  }
}
