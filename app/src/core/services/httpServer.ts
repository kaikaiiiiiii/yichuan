/**
 * Local loopback HTTP API (DESIGN §2.1, D20/D25/D26, P12).
 *
 * The `yic` front end (and any external tool) talks to the running app through
 * this tiny `node:http` server:
 *  - loopback only, never 0.0.0.0,
 *  - every route except the health probe requires `x-yichuan-token`,
 *  - JSON bodies are capped at 1 MB,
 *  - no CORS headers (a browser page must not be able to drive it),
 *  - errors use the shared taxonomy: `{ok:false,error:{class,message,action}}`.
 */

import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import type { YichuanService, TaskListFilter } from '../api'
import type { Clock, Logger } from '../ports'
import { APP_VERSION } from '../types'
import type { CreateTaskRequest, ErrorAction, ErrorClass } from '../types'
import { YichuanError, isYichuanError, toYichuanError } from '../errors'

export interface LocalHttpServerOptions {
  service: YichuanService
  token: string
  /** Desired port; 0 asks the OS for a free one. */
  port: number
  clock: Clock
  logger: Logger
}

export interface LocalHttpServer {
  start(): Promise<{ port: number; url: string }>
  stop(): Promise<void>
  info(): { port: number; url: string } | null
}

const MAX_BODY_BYTES = 1024 * 1024
const PING_PATH = '/api/ping'

interface ErrorBody {
  class: ErrorClass
  message: string
  action: ErrorAction
}

function errorBody(error: unknown): { status: number; body: { ok: false; error: ErrorBody } } {
  if (isYichuanError(error)) {
    const status =
      error.errorClass === 'auth'
        ? 401
        : error.errorClass === 'target_not_found' || error.errorClass === 'ref_not_found'
          ? 404
          : 400
    return {
      status,
      body: {
        ok: false,
        error: { class: error.errorClass, message: error.message, action: error.action }
      }
    }
  }
  const normalized = toYichuanError(error)
  return {
    status: 500,
    body: {
      ok: false,
      error: { class: normalized.errorClass, message: normalized.message, action: normalized.action }
    }
  }
}

function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let tooLarge = false
    request.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        reject(
          new YichuanError('invalid_request', '请求体超过 1MB 限制。', {
            action: 'none',
            detail: `body > ${MAX_BODY_BYTES} bytes`
          })
        )
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (tooLarge) return
      if (chunks.length === 0) {
        resolve(null)
        return
      }
      const text = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new YichuanError('invalid_request', '请求体不是合法 JSON。', { action: 'none' }))
      }
    })
    request.on('error', (error) => reject(error))
  })
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  })
  response.end(body)
}

function tokenMatches(expected: string, provided: string | undefined): boolean {
  if (!provided) return false
  const a = Buffer.from(expected)
  const b = Buffer.from(provided)
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new YichuanError('invalid_request', '请求体必须是 JSON 对象。', { action: 'none' })
  }
  return value as Record<string, unknown>
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new YichuanError('invalid_request', `缺少参数 ${key}。`, { action: 'none' })
  }
  return value
}

function taskFilterFromQuery(query: URLSearchParams): TaskListFilter {
  const filter: TaskListFilter = {}
  const state = query.get('state')
  if (state === 'active' || state === 'done' || state === 'failed' || state === 'all') filter.state = state
  const objectId = query.get('objectId')
  if (objectId) filter.objectId = objectId
  const kind = query.get('kind')
  if (kind === 'push' || kind === 'fetch' || kind === 'snapshot' || kind === 'export' || kind === 'doctor') {
    filter.kind = kind
  }
  const limit = Number.parseInt(query.get('limit') ?? '', 10)
  if (Number.isFinite(limit) && limit > 0) filter.limit = limit
  return filter
}

export function createLocalHttpServer(options: LocalHttpServerOptions): LocalHttpServer {
  const { service, token, clock, logger } = options
  const startedAt = clock.now()
  let server: Server | null = null
  let bound: { port: number; url: string } | null = null

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = request.method ?? 'GET'

    // Health probe: intentionally unauthenticated (BUILD.md M0).
    if (pathname === PING_PATH && method === 'GET') {
      sendJson(response, 200, {
        name: 'yichuan',
        version: APP_VERSION,
        pid: process.pid,
        startedAt
      })
      return
    }

    if (!tokenMatches(token, request.headers['x-yichuan-token'] as string | undefined)) {
      sendJson(response, 401, {
        ok: false,
        error: { class: 'auth', message: '缺少或错误的本地服务令牌。', action: 'reauthorize' }
      })
      return
    }

    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
      sendJson(response, 405, {
        ok: false,
        error: { class: 'invalid_request', message: '不支持的 HTTP 方法。', action: 'none' }
      })
      return
    }

    try {
      const body = method === 'GET' ? null : await readBody(request)

      if (pathname === '/api/status' && method === 'GET') {
        sendJson(response, 200, { ok: true, result: await service.snapshot() })
        return
      }
      if (pathname === '/api/objects' && method === 'GET') {
        sendJson(response, 200, { ok: true, result: await service.listObjects() })
        return
      }
      if (pathname === '/api/objects' && method === 'POST') {
        const input = asRecord(body)
        const kind = input.kind
        if (kind === 'repo') {
          const record = await service.addRepo({ path: requireString(input, 'path') })
          sendJson(response, 200, { ok: true, result: record })
          return
        }
        if (kind === 'dir') {
          const record = await service.addDir({
            path: requireString(input, 'path'),
            owner: requireString(input, 'owner'),
            repo: requireString(input, 'repo'),
            ref: requireString(input, 'ref'),
            ...(typeof input.contributor === 'string' ? { contributor: input.contributor } : {})
          })
          sendJson(response, 200, { ok: true, result: record })
          return
        }
        throw new YichuanError('invalid_request', 'kind 必须是 repo 或 dir。', { action: 'none' })
      }

      const objectMatch = /^\/api\/objects\/([^/]+)$/u.exec(pathname)
      if (objectMatch && method === 'DELETE') {
        await service.removeObject(decodeURIComponent(objectMatch[1] as string))
        sendJson(response, 200, { ok: true, result: {} })
        return
      }

      if (pathname === '/api/probe' && method === 'POST') {
        const input = asRecord(body)
        sendJson(response, 200, { ok: true, result: await service.probeObject(requireString(input, 'objectId')) })
        return
      }

      if (pathname === '/api/tasks' && method === 'GET') {
        sendJson(response, 200, {
          ok: true,
          result: await service.listTasks(taskFilterFromQuery(url.searchParams))
        })
        return
      }
      if (pathname === '/api/tasks' && method === 'POST') {
        const input = asRecord(body) as unknown as CreateTaskRequest
        sendJson(response, 200, { ok: true, result: await service.createTask(input) })
        return
      }

      const taskMatch = /^\/api\/tasks\/([^/]+)$/u.exec(pathname)
      if (taskMatch && method === 'GET') {
        const id = decodeURIComponent(taskMatch[1] as string)
        const task = await service.getTask(id)
        if (!task) {
          throw new YichuanError('invalid_request', '任务不存在。', { action: 'none', detail: id })
        }
        sendJson(response, 200, { ok: true, result: task })
        return
      }

      const retryMatch = /^\/api\/tasks\/([^/]+)\/retry$/u.exec(pathname)
      if (retryMatch && method === 'POST') {
        const id = decodeURIComponent(retryMatch[1] as string)
        sendJson(response, 200, { ok: true, result: await service.retryTask(id) })
        return
      }

      if (pathname === '/api/doctor' && method === 'POST') {
        sendJson(response, 200, { ok: true, result: await service.runDoctor() })
        return
      }

      sendJson(response, 404, {
        ok: false,
        error: { class: 'invalid_request', message: '路由不存在。', action: 'none' }
      })
    } catch (error) {
      const mapped = errorBody(error)
      if (!isYichuanError(error)) {
        logger.warn('http', '本地接口异常', {
          method,
          path: pathname,
          error: error instanceof Error ? error.message : String(error)
        })
      }
      sendJson(response, mapped.status, mapped.body)
    }
  }

  return {
    start(): Promise<{ port: number; url: string }> {
      return new Promise((resolve, reject) => {
        const httpServer = createServer((request, response) => {
          void route(request, response)
        })
        httpServer.once('error', (error) => {
          server = null
          reject(
            new YichuanError('network', '本地服务端口启动失败。', {
              action: 'open_settings',
              detail: error.message
            })
          )
        })
        httpServer.listen(options.port, '127.0.0.1', () => {
          const address = httpServer.address()
          const port = typeof address === 'object' && address ? address.port : options.port
          server = httpServer
          bound = { port, url: `http://127.0.0.1:${port}` }
          logger.info('http', '本地服务已启动', { port })
          resolve(bound)
        })
      })
    },
    async stop(): Promise<void> {
      const current = server
      server = null
      bound = null
      if (!current) return
      current.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        current.close(() => resolve())
      })
    },
    info(): { port: number; url: string } | null {
      return bound
    }
  }
}
