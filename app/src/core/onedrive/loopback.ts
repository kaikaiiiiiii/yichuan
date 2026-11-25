/**
 * OneDrive OAuth loopback flow (IMPLEMENTATION.md §5, BUILD M1).
 *
 * The APP opens the system browser, a short-lived `node:http` server on
 * `127.0.0.1` receives `/callback?code=...&state=...`, checks `state`, closes
 * and exchanges the code. The browser opener is injected (`ExternalOpener`) so
 * `main` supplies `shell.openExternal` while tests supply a fake that triggers
 * the callback directly.
 *
 * The browser-visible redirect host is **localhost**, not `127.0.0.1`:
 * Microsoft Entra ignores the port only for `localhost` loopback redirects
 * (RFC 8252 §7.3), and the Azure portal refuses to register an `http://`
 * redirect URI whose host is the `127.0.0.1` literal. The server still binds
 * the IPv4 loopback address, so nothing is exposed to the network.
 */

import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { YichuanError } from '../errors'
import type { Clock, ExternalOpener, OAuthClient, ODTokens } from '../ports'

export interface LoopbackAuthFlowOptions {
  oauth: OAuthClient
  openExternal: ExternalOpener
  /** Fixed port (tests); default 0 = OS-assigned. */
  redirectPort?: number
  /** Whole-flow timeout, default 180s. */
  timeoutMs?: number
  clock?: Clock
}

export interface LoopbackAuthFlow {
  authorize(): Promise<ODTokens>
}

const DEFAULT_TIMEOUT_MS = 180_000

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
}

function sendHtml(response: ServerResponse, status: number, title: string, detail: string): void {
  const body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(
    title
  )}</title></head><body style="font-family:system-ui,sans-serif;padding:48px;line-height:1.6"><h1>${escapeHtml(
    title
  )}</h1><p>${escapeHtml(detail)}</p></body></html>`
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(body)
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.removeListener('listening', onListening)
      reject(err)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

export function createLoopbackAuthFlow(options: LoopbackAuthFlowOptions): LoopbackAuthFlow {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return {
    authorize(): Promise<ODTokens> {
      return new Promise<ODTokens>((resolve, reject) => {
        const server = createServer()
        let settled = false
        let timer: NodeJS.Timeout | null = null
        let authRequest: ReturnType<OAuthClient['createAuthorizationRequest']> | null = null

        const cleanup = (): void => {
          if (timer !== null) {
            clearTimeout(timer)
            timer = null
          }
          try {
            server.close()
            server.closeAllConnections()
          } catch {
            // Already closed / never listening.
          }
        }

        const finish = (error: YichuanError | null, tokens?: ODTokens): void => {
          if (settled) return
          settled = true
          cleanup()
          if (error !== null) reject(error)
          else if (tokens !== undefined) resolve(tokens)
          else reject(new YichuanError('auth', 'OneDrive 授权未完成，请重试。'))
        }

        const handleRequest = (request: IncomingMessage, response: ServerResponse): void => {
          const rawUrl = request.url ?? '/'
          let url: URL
          try {
            url = new URL(rawUrl, 'http://127.0.0.1')
          } catch {
            sendHtml(response, 400, '授权失败', '回调地址无法解析。')
            return
          }
          if (url.pathname !== '/callback') {
            sendHtml(response, 404, '未找到', '这不是 OneDrive 授权回调地址。')
            return
          }
          const error = url.searchParams.get('error')
          const errorDescription = url.searchParams.get('error_description')
          if (error !== null) {
            sendHtml(response, 400, '授权未完成', errorDescription ?? error)
            finish(
              new YichuanError('auth', 'OneDrive 授权被拒绝或已取消。', {
                action: 'reauthorize',
                detail: `${error}${errorDescription ? `: ${errorDescription}` : ''}`.slice(0, 1000)
              })
            )
            return
          }
          const code = url.searchParams.get('code')
          const state = url.searchParams.get('state')
          if (authRequest === null) {
            sendHtml(response, 500, '授权失败', '授权请求尚未初始化，请重试。')
            finish(new YichuanError('auth', 'OneDrive 授权请求未初始化。'))
            return
          }
          if (state === null || state !== authRequest.state) {
            sendHtml(response, 400, '授权失败', '回调状态校验失败（state mismatch），请重试。')
            finish(
              new YichuanError('auth', 'OneDrive 授权回调校验失败，请重试。', {
                action: 'reauthorize',
                detail: 'state mismatch'
              })
            )
            return
          }
          if (code === null || code.length === 0) {
            sendHtml(response, 400, '授权失败', '回调缺少授权码。')
            finish(new YichuanError('auth', 'OneDrive 授权回调缺少授权码，请重试。', { action: 'reauthorize' }))
            return
          }
          const pending = authRequest
          sendHtml(response, 200, '授权成功', '可以关闭此窗口，返回 Yichuan 继续。')
          void options.oauth
            .exchangeCode(pending, code)
            .then((tokens) => finish(null, tokens))
            .catch((err: unknown) => {
              finish(err instanceof YichuanError ? err : new YichuanError('auth', 'OneDrive 授权码交换失败，请重试。', {
                action: 'reauthorize',
                detail: err instanceof Error ? err.message : String(err)
              }))
            })
        }

        server.on('request', handleRequest)

        void (async (): Promise<void> => {
          try {
            await listen(server, options.redirectPort ?? 0)
            const address = server.address()
            const port = typeof address === 'object' && address !== null ? address.port : 0
            if (port === 0) {
              finish(new YichuanError('auth', '无法建立 OneDrive 授权回调端口。', { detail: 'no bound port' }))
              return
            }
            authRequest = options.oauth.createAuthorizationRequest(`http://localhost:${port}/callback`)
            timer = setTimeout(() => {
              finish(
                new YichuanError('auth', 'OneDrive 授权超时，请重试。', {
                  action: 'reauthorize',
                  detail: `no callback within ${timeoutMs}ms`
                })
              )
            }, timeoutMs)
            try {
              await options.openExternal.open(authRequest.url)
            } catch (err) {
              finish(
                new YichuanError('auth', '无法打开浏览器完成 OneDrive 授权，请重试。', {
                  action: 'reauthorize',
                  detail: err instanceof Error ? err.message : String(err)
                })
              )
            }
          } catch (err) {
            finish(
              new YichuanError('auth', '无法启动 OneDrive 授权回调服务，请重试。', {
                detail: err instanceof Error ? err.message : String(err)
              })
            )
          }
        })()
      })
    }
  }
}
