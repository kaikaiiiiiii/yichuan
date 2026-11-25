/**
 * Platform unit tests: OneDrive OAuth (PKCE + token exchange), loopback flow
 * and the Graph client against a local fake Graph/OAuth server.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { YichuanError } from '../errors'
import { createGraphClient } from '../onedrive/graph'
import { createLoopbackAuthFlow } from '../onedrive/loopback'
import { createOAuthClient, DEFAULT_OD_SCOPES } from '../onedrive/oauth'
import type { AuthorizationRequest, ExternalOpener, GraphClient, OAuthClient, ODTokens } from '../ports'
import { sha256Buffer } from '../util/sha256'

async function tempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`))
}

function jsonResponse(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers })
  response.end(text)
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks)
}

function base64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
}

// ---------------------------------------------------------------------------
// OAuth client: PKCE URL + token exchange against a fake token endpoint
// ---------------------------------------------------------------------------

interface TokenRequest {
  form: Record<string, string>
}

function startFakeTokenServer(): Promise<{ base: string; requests: TokenRequest[]; close: () => Promise<void> }> {
  const requests: TokenRequest[] = []
  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const raw = await readBody(request)
      const form: Record<string, string> = {}
      for (const [key, value] of new URLSearchParams(raw.toString('utf8'))) form[key] = value
      requests.push({ form })
      if (!url.pathname.endsWith('/oauth2/v2.0/token')) {
        jsonResponse(response, 404, { error: 'not_found' })
        return
      }
      if (form.code === 'bad' || form.refresh_token === 'bad-refresh') {
        jsonResponse(response, 400, { error: 'invalid_grant', error_description: 'AADSTS70000: bad code' })
        return
      }
      if (form.grant_type === 'refresh_token') {
        jsonResponse(response, 200, {
          access_token: 'access-refreshed',
          refresh_token: 'refresh-2',
          expires_in: 1800,
          scope: 'Files.ReadWrite.AppFolder'
        })
        return
      }
      jsonResponse(response, 200, {
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_in: 3600,
        scope: form.scope
      })
    })().catch((err: unknown) => {
      if (!response.headersSent) response.writeHead(500)
      response.end(String(err))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve({
        base: `http://127.0.0.1:${port}`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections()
            server.close(() => done())
          })
      })
    })
  })
}

test('onedrive oauth: PKCE authorization URL + code exchange + refresh', async (t) => {
  const fake = await startFakeTokenServer()
  t.after(() => fake.close())
  const oauth = createOAuthClient({
    clientId: 'client-x',
    tenant: 'common',
    loginBase: fake.base
  })

  const request = oauth.createAuthorizationRequest('http://127.0.0.1:4567/callback')
  const url = new URL(request.url)
  assert.equal(url.origin, fake.base)
  assert.equal(url.pathname, '/common/oauth2/v2.0/authorize')
  assert.equal(url.searchParams.get('client_id'), 'client-x')
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:4567/callback')
  assert.equal(url.searchParams.get('response_mode'), 'query')
  assert.equal(url.searchParams.get('scope'), DEFAULT_OD_SCOPES)
  assert.equal(url.searchParams.get('state'), request.state)
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('code_challenge'), base64Url(createHash('sha256').update(request.codeVerifier).digest()))
  assert.ok(request.codeVerifier.length >= 43, 'PKCE verifier length per RFC 7636')

  const tokens = await oauth.exchangeCode(request, 'good-code')
  assert.equal(tokens.accessToken, 'access-1')
  assert.equal(tokens.refreshToken, 'refresh-1')
  assert.equal(tokens.scope, DEFAULT_OD_SCOPES)
  assert.ok(tokens.expiresAt > Date.now())
  const exchangeForm = fake.requests[0]?.form ?? {}
  assert.equal(exchangeForm.grant_type, 'authorization_code')
  assert.equal(exchangeForm.code, 'good-code')
  assert.equal(exchangeForm.code_verifier, request.codeVerifier)
  assert.equal(exchangeForm.redirect_uri, 'http://127.0.0.1:4567/callback')

  const refreshed = await oauth.refresh('refresh-1')
  assert.equal(refreshed.accessToken, 'access-refreshed')
  assert.equal(refreshed.refreshToken, 'refresh-2')
  assert.equal(fake.requests[1]?.form.grant_type, 'refresh_token')

  await assert.rejects(() => oauth.exchangeCode(request, 'bad'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'auth')
    return true
  })
  await assert.rejects(() => oauth.refresh('bad-refresh'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'auth')
    return true
  })
})

test('onedrive oauth: missing client id is not_configured', () => {
  const oauth = createOAuthClient({ clientId: '', tenant: 'common', loginBase: 'http://127.0.0.1:1' })
  assert.throws(() => oauth.createAuthorizationRequest('http://127.0.0.1:1/cb'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'not_configured')
    return true
  })
})

// ---------------------------------------------------------------------------
// Loopback flow with a fake browser
// ---------------------------------------------------------------------------

const TOKENS: ODTokens = {
  accessToken: 'access-loopback',
  refreshToken: 'refresh-loopback',
  expiresAt: 1_700_000_000_000,
  scope: 'Files.ReadWrite.AppFolder'
}

interface StubOAuth extends OAuthClient {
  lastRequest: AuthorizationRequest | null
}

function stubOAuth(options: { failExchange?: boolean } = {}): StubOAuth {
  const stub: StubOAuth = {
    lastRequest: null,
    createAuthorizationRequest(redirectUri: string): AuthorizationRequest {
      const request = { url: 'http://browser.test/authorize', state: 'state-abc', codeVerifier: 'verifier', redirectUri }
      stub.lastRequest = request
      return request
    },
    async exchangeCode(): Promise<ODTokens> {
      if (options.failExchange === true) throw new YichuanError('auth', 'exchange failed')
      return TOKENS
    },
    async refresh(): Promise<ODTokens> {
      return TOKENS
    }
  }
  return stub
}

function openerThatHitsCallback(stub: StubOAuth, options: { state?: string; code?: string; delayMs?: number } = {}): ExternalOpener {
  return {
    async open(): Promise<void> {
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 20))
        const request = stub.lastRequest
        if (request === null) throw new Error('no auth request')
        const state = options.state ?? request.state
        const code = options.code ?? 'good-code'
        await fetch(`${request.redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`)
      })().catch(() => undefined)
    }
  }
}

test('onedrive loopback: success path completes state check and returns tokens', async () => {
  const oauth = stubOAuth()
  const flow = createLoopbackAuthFlow({ oauth, openExternal: openerThatHitsCallback(oauth), timeoutMs: 5000 })
  const tokens = await flow.authorize()
  assert.deepEqual(tokens, TOKENS)
  const request = oauth.lastRequest
  assert.ok(request !== null)
  assert.match(request.redirectUri, /^http:\/\/localhost:\d+\/callback$/u)
})

test('onedrive loopback: state mismatch and timeout are auth errors', async () => {
  const oauth = stubOAuth()
  const badState = createLoopbackAuthFlow({
    oauth,
    openExternal: openerThatHitsCallback(oauth, { state: 'wrong-state' }),
    timeoutMs: 5000
  })
  await assert.rejects(() => badState.authorize(), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'auth')
    assert.match(err.message, /校验失败|state/iu)
    return true
  })

  const silentOauth = stubOAuth()
  const timeoutFlow = createLoopbackAuthFlow({
    oauth: silentOauth,
    openExternal: { open: async () => undefined },
    timeoutMs: 150
  })
  await assert.rejects(() => timeoutFlow.authorize(), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'auth')
    assert.match(err.message, /超时/u)
    return true
  })

  const failingOpener = createLoopbackAuthFlow({
    oauth: stubOAuth(),
    openExternal: {
      open: async () => {
        throw new Error('no browser')
      }
    },
    timeoutMs: 5000
  })
  await assert.rejects(() => failingOpener.authorize(), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'auth')
    return true
  })
})

// ---------------------------------------------------------------------------
// Fake Graph server
// ---------------------------------------------------------------------------

interface GraphState {
  folders: Set<string>
  files: Map<string, Buffer>
  sessions: Map<string, { path: string; chunks: Map<number, Buffer>; total: number }>
  requests: Array<{ method: string; path: string; range: string | null }>
}

function parentOf(itemPath: string): string {
  const index = itemPath.lastIndexOf('/')
  return index < 0 ? '' : itemPath.slice(0, index)
}

function graphItem(itemPath: string, state: GraphState): Record<string, unknown> {
  const name = itemPath.split('/').pop() ?? itemPath
  const lastModifiedDateTime = '2026-11-20T10:00:00Z'
  if (state.folders.has(itemPath)) {
    return { id: `folder-${itemPath}`, name, size: 0, folder: {}, lastModifiedDateTime }
  }
  const content = state.files.get(itemPath) ?? Buffer.alloc(0)
  return { id: `file-${itemPath}`, name, size: content.length, file: {}, lastModifiedDateTime }
}

function childrenOf(folderPath: string, state: GraphState): unknown[] {
  const items: string[] = []
  for (const folder of state.folders) {
    if (folder === folderPath) continue
    if (parentOf(folder) === folderPath) items.push(folder)
  }
  for (const file of state.files.keys()) {
    if (parentOf(file) === folderPath) items.push(file)
  }
  return items.sort().map((item) => graphItem(item, state))
}

function startFakeGraph(): Promise<{ base: string; state: GraphState; close: () => Promise<void> }> {
  const state: GraphState = {
    folders: new Set(['in', 'out']),
    files: new Map(),
    sessions: new Map(),
    requests: []
  }
  let sessionCounter = 0

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname
      const method = request.method ?? 'GET'
      const body = await readBody(request)
      state.requests.push({ method, path: pathname, range: request.headers.range ?? null })

      if (method === 'GET' && pathname === '/me') {
        jsonResponse(response, 200, { id: 'me-id', displayName: 'Ada Lovelace', mail: 'ada@example.com' })
        return
      }
      if (method === 'GET' && pathname === '/me/drive') {
        jsonResponse(response, 200, { quota: { used: 10, total: 100, remaining: 90 } })
        return
      }
      if (method === 'GET' && pathname === '/me/drive/special/approot') {
        jsonResponse(response, 200, {
          id: 'app-root',
          name: 'Yichuan',
          webUrl: 'https://onedrive.example/approot',
          parentReference: { driveId: 'drive-1' }
        })
        return
      }
      if (method === 'GET' && pathname === '/me/drive/special/approot/children') {
        jsonResponse(response, 200, { value: childrenOf('', state) })
        return
      }
      if (method === 'POST' && pathname === '/me/drive/special/approot/children') {
        const parsed = JSON.parse(body.toString('utf8')) as { name: string }
        state.folders.add(parsed.name)
        jsonResponse(response, 201, graphItem(parsed.name, state))
        return
      }
      if (method === 'PUT' && pathname.startsWith('/upload/')) {
        const sessionId = pathname.slice('/upload/'.length)
        const session = state.sessions.get(sessionId)
        if (session === undefined) {
          jsonResponse(response, 404, { error: 'no session' })
          return
        }
        const range = request.headers['content-range']
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(typeof range === 'string' ? range : '')
        if (match === null) {
          jsonResponse(response, 400, { error: 'bad content-range' })
          return
        }
        const start = Number(match[1])
        const total = Number(match[3])
        session.total = total
        session.chunks.set(start, body)
        const received = [...session.chunks.values()].reduce((sum, chunk) => sum + chunk.length, 0)
        if (received >= total) {
          const ordered = [...session.chunks.entries()].sort((a, b) => a[0] - b[0]).map(([, chunk]) => chunk)
          state.files.set(session.path, Buffer.concat(ordered))
          jsonResponse(response, 201, graphItem(session.path, state))
          return
        }
        response.writeHead(202, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ nextExpectedRanges: [`${start + body.length}-`] }))
        return
      }

      const match = /^\/me\/drive\/special\/approot:\/(.+?):(\/.*)?$/u.exec(pathname)
      if (match !== null) {
        const itemPath = match[1]
          ?.split('/')
          .map((segment) => decodeURIComponent(segment))
          .join('/') ?? ''
        const action = match[2] ?? ''
        state.requests[state.requests.length - 1] = { method, path: itemPath, range: request.headers.range ?? null }

        if (action === '/children' && method === 'GET') {
          jsonResponse(response, 200, { value: childrenOf(itemPath, state) })
          return
        }
        if (action === '/createUploadSession' && method === 'POST') {
          const sessionId = `session-${++sessionCounter}`
          state.sessions.set(sessionId, { path: itemPath, chunks: new Map(), total: 0 })
          jsonResponse(response, 200, { uploadUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/upload/${sessionId}` })
          return
        }
        if (action === '/content' && method === 'PUT') {
          state.files.set(itemPath, body)
          // Graph creates missing parent folders for a plain content PUT.
          const parts = itemPath.split('/')
          parts.pop()
          let prefix = ''
          for (const part of parts) {
            prefix = prefix ? `${prefix}/${part}` : part
            state.folders.add(prefix)
          }
          jsonResponse(response, 201, graphItem(itemPath, state))
          return
        }
        if (action === '/content' && method === 'GET') {
          const content = state.files.get(itemPath)
          if (content === undefined) {
            jsonResponse(response, 404, { error: 'not found' })
            return
          }
          const rangeHeader = request.headers.range
          const rangeMatch = typeof rangeHeader === 'string' ? /^bytes=(\d+)-(\d+)$/u.exec(rangeHeader) : null
          if (rangeMatch === null) {
            response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': content.length })
            response.end(content)
            return
          }
          const start = Number(rangeMatch[1])
          const end = Math.min(Number(rangeMatch[2]), content.length - 1)
          const chunk = content.subarray(start, end + 1)
          response.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': chunk.length,
            'Content-Range': `bytes ${start}-${end}/${content.length}`
          })
          response.end(chunk)
          return
        }
        if (action === '' && method === 'GET') {
          if (!state.folders.has(itemPath) && !state.files.has(itemPath)) {
            jsonResponse(response, 404, { error: 'not found' })
            return
          }
          jsonResponse(response, 200, graphItem(itemPath, state))
          return
        }
        if (action === '' && method === 'DELETE') {
          if (state.folders.delete(itemPath) || state.files.delete(itemPath)) {
            response.writeHead(204)
            response.end()
            return
          }
          jsonResponse(response, 404, { error: 'not found' })
          return
        }
      }

      jsonResponse(response, 404, { error: `no fake route for ${method} ${pathname}` })
    })().catch((err: unknown) => {
      if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'text/plain' })
      response.end(err instanceof Error ? err.stack ?? err.message : String(err))
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve({
        base: `http://127.0.0.1:${port}`,
        state,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections()
            server.close(() => done())
          })
      })
    })
  })
}

function clientFor(base: string, extra: { chunkSize?: number; downloadChunkSize?: number } = {}): GraphClient {
  return createGraphClient({ accessToken: 'od-token', graphBase: base, ...extra })
}

// ---------------------------------------------------------------------------
// Graph client
// ---------------------------------------------------------------------------

test('graph: account, quota, app folder, ensureFolder, list and stat', async (t) => {
  const fake = await startFakeGraph()
  t.after(() => fake.close())
  const client = clientFor(fake.base)

  const account = await client.getAccount()
  assert.deepEqual(account, { id: 'me-id', displayName: 'Ada Lovelace', email: 'ada@example.com' })
  const quota = await client.getQuota()
  assert.deepEqual(quota, { used: 10, total: 100, remaining: 90 })

  const folder = await client.ensureAppFolder()
  assert.deepEqual(folder, {
    driveId: 'drive-1',
    folderId: 'app-root',
    name: 'Yichuan',
    webUrl: 'https://onedrive.example/approot'
  })

  assert.equal(await client.stat('in') !== null, true)
  assert.equal(await client.stat('nope'), null)

  // `in` already exists (no POST); `extra` is created once.
  await client.ensureFolder('in')
  assert.equal(fake.state.requests.filter((entry) => entry.method === 'POST' && entry.path.endsWith('/children')).length, 0)
  await client.ensureFolder('extra')
  assert.equal((await client.stat('extra'))?.isFolder, true)
  const postCount = fake.state.requests.filter((entry) => entry.method === 'POST').length
  await client.ensureFolder('extra')
  assert.equal(fake.state.requests.filter((entry) => entry.method === 'POST').length, postCount)

  const root = await client.list('')
  assert.deepEqual(root.map((item) => item.name).sort(), ['extra', 'in', 'out'])
  assert.ok(root.every((item) => item.isFolder))
  await assert.rejects(() => client.ensureFolder('a/b'), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'invalid_request')
    return true
  })
})

test('graph: simple upload, chunked upload with progress, download with Range', async (t) => {
  const fake = await startFakeGraph()
  t.after(() => fake.close())
  const client = clientFor(fake.base, { chunkSize: 640 * 1024, downloadChunkSize: 320 * 1024 })
  const dir = await tempDir('bh-graph')
  const uploadPath = path.join(dir, 'large.bin')
  // Above the 4 MiB simple-upload limit so the chunked upload session path runs.
  const large = Buffer.alloc(5 * 1024 * 1024 + 12_345)
  for (let index = 0; index < large.length; index += 1) large[index] = index % 251
  await fs.writeFile(uploadPath, large)
  const progress: Array<{ transferred: number; total: number }> = []
  const expectedChunks = Math.ceil(large.length / (640 * 1024))

  const largeResult = await client.uploadFile('in/large.bin', uploadPath, (entry) => progress.push(entry))
  assert.equal(largeResult.size, large.length)
  assert.equal(largeResult.sha256, sha256Buffer(large))
  assert.equal(progress.length, expectedChunks)
  assert.equal(progress[progress.length - 1]?.transferred, large.length)
  assert.deepEqual(fake.state.files.get('in/large.bin'), large)

  const smallPath = path.join(dir, 'small.txt')
  await fs.writeFile(smallPath, 'hello small', 'utf8')
  const smallResult = await client.uploadFile('in/small.txt', smallPath)
  assert.equal(smallResult.size, 11)
  assert.equal(smallResult.sha256, sha256Buffer(Buffer.from('hello small')))
  assert.equal(fake.state.files.get('in/small.txt')?.toString('utf8'), 'hello small')

  const downloadPath = path.join(dir, 'downloaded.bin')
  const downloadProgress: Array<{ transferred: number; total: number }> = []
  const downloaded = await client.downloadToFile('in/large.bin', downloadPath, (entry) => downloadProgress.push(entry))
  assert.equal(downloaded.size, large.length)
  assert.equal(downloaded.sha256, sha256Buffer(large))
  assert.deepEqual(await fs.readFile(downloadPath), large)
  assert.ok(downloadProgress.length >= 2)

  await assert.rejects(() => client.downloadToFile('in/missing.bin', path.join(dir, 'x.bin')), (err: unknown) => {
    assert.ok(err instanceof YichuanError)
    assert.equal(err.errorClass, 'target_not_found')
    return true
  })
})

test('graph: delete is idempotent and deleteAll wipes the AppFolder', async (t) => {
  const fake = await startFakeGraph()
  t.after(() => fake.close())
  const client = clientFor(fake.base)

  fake.state.files.set('in/a.bin', Buffer.from('a'))
  fake.state.files.set('out/c.bin', Buffer.from('c'))
  fake.state.files.set('root.txt', Buffer.from('root'))

  assert.equal(await client.delete('in/a.bin'), true)
  assert.equal(await client.delete('in/a.bin'), false)

  const removed = await client.deleteAll()
  assert.equal(removed, 4, 'root.txt + out/c.bin + folders in/out (in no longer has a.bin)')
  assert.deepEqual(await client.list(''), [])
  assert.equal(fake.state.folders.size, 0)
  assert.equal(fake.state.files.size, 0)
})
