/**
 * Test helpers for relay/test (zero dependencies, node:test only).
 *
 * Contains: ChaCha20-Poly1305 sealing for fixtures, a local fake Microsoft
 * Graph (upload sessions / ranged download / folder create / delete), local git
 * bare-repo factories, tar helpers and a spawn wrapper for the real
 * `relay/relay/main.mjs` entry point.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const RELAY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const MAIN_MJS = path.join(RELAY_ROOT, 'relay', 'main.mjs')
export const GRAPH_TOKEN = 'fake-graph-access-token'

// ---------------------------------------------------------------------------
// crypto / temp / hashing
// ---------------------------------------------------------------------------

export function makeKey() {
  return randomBytes(32).toString('base64')
}

/** Seal a UTF-8 string exactly as protocol.ts / OPERATIONS.md §5 prescribe. */
export function seal(keyBase64, plaintext) {
  const key = Buffer.from(keyBase64, 'base64')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([nonce, ciphertext, tag]).toString('base64')
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function tempDir(prefix = 'yic-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// git helpers (local bare repos stand in for the target remote)
// ---------------------------------------------------------------------------

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  // Git for Windows defaults to core.autocrlf=true; tests compare raw bytes.
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.autocrlf',
  GIT_CONFIG_VALUE_0: 'false'
}

export function git(cwd, args, options = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...GIT_ENV, ...(options.env || {}) },
    timeout: options.timeoutMs ?? 120000
  })
  return {
    code: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || '')
  }
}

export function gitOk(cwd, args, options = {}) {
  const result = git(cwd, args, options)
  if (result.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.code}): ${result.stderr || result.stdout}`)
  }
  return result.stdout.trim()
}

export function fileUrl(targetPath) {
  return pathToFileURL(targetPath).href
}

export function initBareRepo(dir, branch = 'main') {
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  gitOk(path.dirname(dir), ['init', '-q', '--bare', '-b', branch, dir])
  return fileUrl(dir)
}

export function initRepo(dir, branch = 'main') {
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  gitOk(path.dirname(dir), ['init', '-q', '-b', branch, dir])
  gitOk(dir, ['config', 'user.name', 'Test User'])
  gitOk(dir, ['config', 'user.email', 'test@example.com'])
  return dir
}

export function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
}

export function commitAll(dir, message) {
  gitOk(dir, ['add', '-A'])
  gitOk(dir, ['commit', '-qm', message])
  return revParse(dir, 'HEAD')
}

export function revParse(dir, rev = 'HEAD') {
  return gitOk(dir, ['rev-parse', rev])
}

export function headOfBare(bareDir) {
  return revParse(bareDir, 'HEAD')
}

export function refOfBare(bareDir, ref = 'refs/heads/main') {
  return revParse(bareDir, ref)
}

export function commitCount(bareDir, ref = 'refs/heads/main') {
  return Number(gitOk(bareDir, ['rev-list', '--count', ref]))
}

export function bundleListHeads(bundlePath) {
  const out = gitOk(path.dirname(bundlePath), ['bundle', 'list-heads', bundlePath])
  return out.split(/\r?\n/).filter(Boolean)
}

/** Seed a bare repo with an initial commit; returns {url, sha, workDir}. */
export function seedRemote(root, name = 'target.git', files = { 'README.md': 'hello\n' }, branch = 'main') {
  const work = path.join(root, `${name}-work`)
  const bare = path.join(root, name)
  initRepo(work, branch)
  writeFiles(work, files)
  const sha = commitAll(work, 'initial')
  initBareRepo(bare, branch)
  gitOk(work, ['remote', 'add', 'origin', fileUrl(bare)])
  gitOk(work, ['push', '-q', 'origin', `${branch}:${branch}`])
  return { url: fileUrl(bare), bare, work, sha }
}

/** Add one commit to an existing seeded remote; returns the new sha. */
export function addRemoteCommit(seed, files, message = 'next') {
  writeFiles(seed.work, files)
  const sha = commitAll(seed.work, message)
  gitOk(seed.work, ['push', '-q', 'origin', `${headBranch(seed.work)}:${headBranch(seed.work)}`])
  return sha
}

function headBranch(repoDir) {
  return gitOk(repoDir, ['symbolic-ref', '--short', 'HEAD'])
}

// ---------------------------------------------------------------------------
// tar helpers
// ---------------------------------------------------------------------------

export function packTar(dir, tarPath, entries = ['.']) {
  execFileSync('tar', ['-cf', tarPath, '-C', dir, ...entries], { windowsHide: true })
  return fs.readFileSync(tarPath)
}

export function unpackTar(tarPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  execFileSync('tar', ['-xf', tarPath, '-C', destDir], { windowsHide: true })
  return destDir
}

// ---------------------------------------------------------------------------
// fake Microsoft Graph
// ---------------------------------------------------------------------------

function decodeRelPath(raw) {
  return raw
    .split('/')
    .filter((part) => part.length > 0)
    .map((part) => decodeURIComponent(part))
    .join('/')
}

function parentOf(relPath) {
  const parts = relPath.split('/')
  parts.pop()
  return parts.join('/')
}

/**
 * In-memory Graph AppFolder with the exact subset the relay uses.
 * Every request is recorded in `requests` so tests can assert OD traffic.
 */
export async function createFakeGraph({ token = GRAPH_TOKEN } = {}) {
  const items = new Map() // relPath -> {content?: Buffer, folder: boolean}
  const sessions = new Map()
  const requests = []
  const failures = []
  let nextSession = 1
  let closed = false

  function pushFailure(matcher) {
    failures.push({ ...matcher, remaining: matcher.times ?? 1 })
  }

  function failNext(matcher) {
    pushFailure(matcher)
  }

  function matchFailure(req, method, pathname) {
    for (const failure of failures) {
      if (failure.remaining <= 0) continue
      if (failure.method && failure.method !== method) continue
      if (failure.match && !pathname.includes(failure.match)) continue
      failure.remaining -= 1
      return failure
    }
    return null
  }

  async function readBody(req) {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    return Buffer.concat(chunks)
  }

  function sendJson(res, status, value) {
    const body = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8')
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length })
    res.end(body)
  }

  function sendError(res, status, code) {
    sendJson(res, status, { error: { code: code || 'error', message: code || 'error' } })
  }

  function parseRange(header, size) {
    const match = typeof header === 'string' ? header.match(/^bytes=(\d+)-(\d*)$/) : null
    if (!match) return null
    const start = Number(match[1])
    const end = match[2] === '' ? size - 1 : Number(match[2])
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return { invalid: true }
    return { start, end: Math.min(end, size - 1) }
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET'
    const parsed = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = parsed.pathname
    // Accept both the canonical Graph base (…/v1.0) and a bare server root,
    // mirroring the APP's fake Graph so relay/client behaviour is identical.
    const routePath = pathname.replace(/^\/v1\.0(?=\/)/, '')
    const authHeader = req.headers.authorization || null
    const record = {
      method,
      pathname,
      range: req.headers.range || null,
      auth: Boolean(authHeader),
      uploadChunk: pathname.startsWith('/upload/')
    }
    requests.push(record)

    const failure = matchFailure(req, method, pathname)
    if (failure) {
      sendError(res, failure.status ?? 500, 'injectedFailure')
      return
    }

    try {
      // Upload-session PUTs are pre-authenticated: an Authorization header is a bug.
      if (routePath.startsWith('/upload/')) {
        if (authHeader) {
          record.violation = 'authorization on upload session'
          sendError(res, 400, 'unexpectedAuthorization')
          return
        }
        const id = routePath.slice('/upload/'.length)
        const session = sessions.get(id)
        if (method !== 'PUT' || !session) {
          sendError(res, 404, 'itemNotFound')
          return
        }
        const rangeMatch = typeof req.headers['content-range'] === 'string'
          ? req.headers['content-range'].match(/^bytes (\d+)-(\d+)\/(\d+)$/)
          : null
        const body = await readBody(req)
        if (!rangeMatch) {
          sendError(res, 400, 'invalidRange')
          return
        }
        const start = Number(rangeMatch[1])
        const end = Number(rangeMatch[2])
        const total = Number(rangeMatch[3])
        if (start !== session.received || end - start + 1 !== body.length) {
          sendError(res, 416, 'outOfOrderChunk')
          return
        }
        session.chunks.push(body)
        session.received = end + 1
        if (session.received >= total) {
          items.set(session.path, { content: Buffer.concat(session.chunks), folder: false })
          sessions.delete(id)
          sendJson(res, 201, { id: `item-${session.path}`, name: path.posix.basename(session.path), size: total })
        } else {
          sendJson(res, 202, { nextExpectedRanges: [`${session.received}-`] })
        }
        return
      }

      if (authHeader !== `Bearer ${token}`) {
        sendError(res, 401, 'unauthenticated')
        return
      }

      const rootPrefix = '/me/drive/special/approot'
      if (!routePath.startsWith(rootPrefix)) {
        sendError(res, 404, 'itemNotFound')
        return
      }

      // Root children: /me/drive/special/approot/children
      if (routePath === `${rootPrefix}/children`) {
        if (method === 'GET') {
          sendJson(res, 200, { value: listChildren('') })
          return
        }
        if (method === 'POST') {
          const body = await readBody(req)
          let payload = {}
          try {
            payload = JSON.parse(body.toString('utf8'))
          } catch {
            sendError(res, 400, 'invalidBody')
            return
          }
          const name = typeof payload.name === 'string' ? payload.name : ''
          if (!name || name.includes('/')) {
            sendError(res, 400, 'invalidName')
            return
          }
          if (items.has(name)) {
            sendJson(res, 200, { id: `item-${name}`, name, folder: { childCount: 0 } })
            return
          }
          items.set(name, { folder: true })
          sendJson(res, 201, { id: `item-${name}`, name, folder: { childCount: 0 } })
          return
        }
        sendError(res, 405, 'methodNotAllowed')
        return
      }

      if (!routePath.startsWith(`${rootPrefix}:/`)) {
        sendError(res, 404, 'itemNotFound')
        return
      }
      let rest = routePath.slice(`${rootPrefix}:/`.length)
      let relPath = null
      let mode = 'item'
      if (rest.endsWith('/content')) {
        mode = 'content'
        relPath = rest.slice(0, -'/content'.length)
      } else if (rest.endsWith('/createUploadSession')) {
        mode = 'session'
        relPath = rest.slice(0, -'/createUploadSession'.length)
      } else if (rest.endsWith('/children')) {
        mode = 'children'
        relPath = rest.slice(0, -'/children'.length)
      } else if (rest.endsWith(':')) {
        mode = 'item'
        relPath = rest.slice(0, -1)
      }
      if (relPath === null) {
        sendError(res, 404, 'itemNotFound')
        return
      }
      if (relPath.endsWith(':')) relPath = relPath.slice(0, -1)
      relPath = decodeRelPath(relPath)
      record.path = relPath

      function listChildren(dir) {
        const prefix = dir ? `${dir}/` : ''
        const out = []
        for (const [itemPath, item] of items) {
          if (!itemPath.startsWith(prefix)) continue
          const remaining = itemPath.slice(prefix.length)
          if (remaining.includes('/')) continue
          out.push({
            id: `item-${itemPath}`,
            name: remaining,
            size: item.folder ? 0 : item.content.length,
            ...(item.folder ? { folder: { childCount: 0 } } : { file: { mimeType: 'application/octet-stream' } })
          })
        }
        return out
      }

      // Graph creates missing parents for a content PUT; mirror that here so
      // the folder marker path exercises the same behaviour as production.
      function ensureParentFolders(relPath) {
        const parts = relPath.split('/')
        parts.pop()
        let prefix = ''
        for (const part of parts) {
          prefix = prefix ? `${prefix}/${part}` : part
          if (!items.has(prefix)) items.set(prefix, { folder: true })
        }
      }

      if (mode === 'children') {
        if (method === 'GET') {
          sendJson(res, 200, { value: listChildren(relPath) })
          return
        }
        if (method === 'POST') {
          const body = await readBody(req)
          let payload = {}
          try {
            payload = JSON.parse(body.toString('utf8'))
          } catch {
            sendError(res, 400, 'invalidBody')
            return
          }
          const name = typeof payload.name === 'string' ? payload.name : ''
          if (!name || name.includes('/')) {
            sendError(res, 400, 'invalidName')
            return
          }
          const child = relPath ? `${relPath}/${name}` : name
          if (items.has(child)) {
            sendJson(res, 200, { id: `item-${child}`, name, folder: { childCount: 0 } })
            return
          }
          items.set(child, { folder: true })
          sendJson(res, 201, { id: `item-${child}`, name, folder: { childCount: 0 } })
          return
        }
        sendError(res, 405, 'methodNotAllowed')
        return
      }

      if (mode === 'content') {
        if (method === 'PUT') {
          ensureParentFolders(relPath)
          const body = await readBody(req)
          items.set(relPath, { folder: false, content: body })
          sendJson(res, 200, { id: `item-${relPath}`, name: path.posix.basename(relPath), size: body.length })
          return
        }
        const item = items.get(relPath)
        if (!item || item.folder) {
          sendError(res, 404, 'itemNotFound')
          return
        }
        const content = item.content
        const range = parseRange(req.headers.range, content.length)
        if (range && range.invalid) {
          res.writeHead(416, { 'content-range': `bytes */${content.length}` })
          res.end()
          return
        }
        if (range) {
          const slice = content.subarray(range.start, range.end + 1)
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'content-length': slice.length,
            'content-range': `bytes ${range.start}-${range.end}/${content.length}`
          })
          res.end(slice)
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': content.length })
        res.end(content)
        return
      }

      if (mode === 'session') {
        if (method !== 'POST') {
          sendError(res, 405, 'methodNotAllowed')
          return
        }
        const parent = parentOf(relPath)
        if (parent) {
          const parentItem = items.get(parent)
          if (!parentItem || !parentItem.folder) {
            sendError(res, 404, 'itemNotFound')
            return
          }
        }
        const id = `session-${nextSession++}`
        sessions.set(id, { path: relPath, received: 0, chunks: [] })
        sendJson(res, 200, { uploadUrl: `http://127.0.0.1:${server.address().port}/upload/${id}` })
        return
      }

      // mode === 'item'
      if (method === 'GET') {
        const item = items.get(relPath)
        if (!item) {
          sendError(res, 404, 'itemNotFound')
          return
        }
        if (item.folder) {
          sendJson(res, 200, { id: `item-${relPath}`, name: path.posix.basename(relPath), folder: { childCount: 0 } })
        } else {
          sendJson(res, 200, {
            id: `item-${relPath}`,
            name: path.posix.basename(relPath),
            size: item.content.length,
            file: { mimeType: 'application/octet-stream' }
          })
        }
        return
      }
      if (method === 'DELETE') {
        if (!items.has(relPath)) {
          sendError(res, 404, 'itemNotFound')
          return
        }
        items.delete(relPath)
        res.writeHead(204)
        res.end()
        return
      }
      sendError(res, 405, 'methodNotAllowed')
    } catch (error) {
      sendError(res, 500, `server:${error.message}`)
    }
  })

  // Upload session creation takes a URL that is not under /v1.0; the handler
  // above dispatches on the raw pathname, so nothing else is needed.
  server.keepAliveTimeout = 1000

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const rootBase = `http://127.0.0.1:${port}`
  const base = `${rootBase}/v1.0`

  return {
    base,
    rootBase,
    port,
    items,
    requests,
    sessions,
    token,
    seed(relPath, content) {
      const value = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
      items.set(relPath, { content: value, folder: false })
    },
    seedFolder(relPath) {
      items.set(relPath, { folder: true })
    },
    read(relPath) {
      const item = items.get(relPath)
      return item && !item.folder ? item.content : null
    },
    exists(relPath) {
      return items.has(relPath)
    },
    list(prefix = '') {
      return [...items.keys()].filter((key) => key.startsWith(prefix)).sort()
    },
    requestsFor(prefix) {
      return requests.filter((request) => typeof request.path === 'string' && request.path.startsWith(prefix))
    },
    uploadSessionsFor(prefix) {
      return requests.filter(
        (request) => request.method === 'POST' && request.pathname.endsWith('/createUploadSession') && String(request.path || '').startsWith(prefix)
      )
    },
    failNext,
    async close() {
      if (closed) return
      closed = true
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

// ---------------------------------------------------------------------------
// running the real relay entry point
// ---------------------------------------------------------------------------

export function runRelay({ task, key, graphBase, env = {}, timeoutMs = 240000, omitTask = false }) {
  const childEnv = { ...process.env, ...env }
  if (!omitTask) childEnv.YIC_TASK = typeof task === 'string' ? task : JSON.stringify(task)
  if (key !== undefined) childEnv.YIC_KEY = key
  if (graphBase !== undefined) childEnv.KG_GRAPH_BASE = graphBase
  if (omitTask) delete childEnv.YIC_TASK
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [MAIN_MJS], {
      cwd: RELAY_ROOT,
      env: childEnv,
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ code: 124, stdout, stderr: `${stderr}\n[relay test timeout]`, signal: 'SIGKILL' })
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => {
      finish({ code: 1, stdout, stderr: `${stderr}${String(error)}`, signal: null })
    })
    child.on('close', (code, signal) => {
      finish({ code: code === null ? 1 : code, stdout, stderr, signal })
    })
  })
}

// ---------------------------------------------------------------------------
// manifest / package / result helpers
// ---------------------------------------------------------------------------

export function newTxn() {
  return `20261120T080000-${randomBytes(3).toString('hex')}`
}

/** A complete, valid-looking YIC_TASK manifest; override per fixture. */
export function makeManifest(overrides = {}) {
  const txn = overrides.txn || newTxn()
  return {
    schema: 1,
    txn,
    kind: 'fetch',
    target: null,
    base: null,
    depth: null,
    credential: null,
    od: { token: '', in: null, out: null },
    package: null,
    author: null,
    options: {},
    app: { version: '0.1.0', created_at: '2026-11-20T08:00:00.000Z' },
    ...overrides
  }
}

/** Build an uplink task package (manifest.json + payload/...) and return its bytes. */
export function buildTaskPackage(rootDir, manifest, payloadFiles = {}) {
  const dir = path.join(rootDir, 'task-package')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest)}\n`)
  for (const [rel, content] of Object.entries(payloadFiles)) {
    const target = path.join(dir, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
  const tarPath = path.join(rootDir, 'task-package.tar')
  return packTar(dir, tarPath)
}

/** Download + extract a downlink result package from the fake graph. */
export function readResultPackage(fake, outPath, rootDir) {
  const buffer = fake.read(outPath)
  if (!buffer) throw new Error(`result package ${outPath} was not uploaded`)
  const tarPath = path.join(rootDir, `result-${Date.now()}-${Math.random().toString(16).slice(2)}.tar`)
  fs.writeFileSync(tarPath, buffer)
  const dir = unpackTar(tarPath, path.join(rootDir, `unpacked-${Math.random().toString(16).slice(2)}`))
  const statusPath = path.join(dir, 'status.json')
  const status = fs.existsSync(statusPath) ? JSON.parse(fs.readFileSync(statusPath, 'utf8')) : null
  const logPath = path.join(dir, 'log.txt')
  const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
  return { dir, status, logText, buffer }
}

/** Assert stdout follows the restricted log format and leaks nothing. */
export function assertCleanStdout(assert, stdout, secrets, extraForbidden = []) {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0)
  assert.ok(lines.length > 0, 'relay must emit at least one log line')
  for (const line of lines) {
    assert.match(
      line,
      /^yic txn=[A-Za-z0-9._-]+ kind=[a-z]+ event=[a-z_]+( bytes=\d+)?( ms=\d+)?( error_class=[a-z_]+)?$/,
      `unexpected stdout line: ${line}`
    )
  }
  const forbidden = [os.tmpdir(), ...secrets, ...extraForbidden].filter((value) => typeof value === 'string' && value.length > 3)
  for (const value of forbidden) {
    assert.equal(stdout.includes(value), false, `stdout leaks a secret/path: ${value}`)
  }
  assert.equal(/(?:[A-Za-z]:\\|\/tmp\/|\/home\/)/.test(stdout), false, 'stdout must not contain file paths')
  assert.equal(/https?:\/\//.test(stdout), false, 'stdout must not contain URLs')
}
