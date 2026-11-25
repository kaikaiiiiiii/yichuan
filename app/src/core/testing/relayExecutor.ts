/**
 * Run the real zero-dependency relay locally instead of GitHub Actions.
 *
 * The fake GitHub server's `onDispatch` hook calls `dispatch(manifest, runId)`,
 * which spawns `node <repo>/relay/relay/main.mjs` with the exact environment the
 * workflow provides (`YIC_TASK`, `YIC_KEY`, `KG_GRAPH_BASE`). When the child
 * exits, the matching fake `workflow_run` is marked `completed` with
 * `success`/`failure` so the APP's run reconciliation sees a real conclusion.
 *
 * **Target URL rewriting** (lead's e2e contract): the manifest keeps the
 * canonical `https://github.com/owner/repo.git` target (D37) and the relay
 * authenticates with an `http.extraheader`, so git is pointed at the local bare
 * repo through `git -c url.<file-url>.insteadOf` configuration passed via the
 * `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` environment
 * variables. That is applied to every git subprocess the relay spawns, and it
 * does not pollute the machine's global git config.
 */

import { spawn } from 'node:child_process'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { FakeGithubState } from './fakeGithub'

export interface RelayRunResult {
  runId: number
  /** `null` when the process was killed / failed to spawn. */
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  startedAt: number
  finishedAt: number
  elapsedMs: number
  timedOut: boolean
}

export interface RelayExecutorOptions {
  /** Absolute path of `relay/relay/main.mjs`. */
  relayScriptPath: string
  /** Fake Graph base URL (also passed as `KG_GRAPH_BASE`). */
  graphUrl: string
  /** The relay's long-term secret (32 bytes, base64). */
  yicKey: string
  /** Fake GitHub state whose runs get their conclusion updated. */
  githubRunState: FakeGithubState
  /** Called after a run finishes (never awaited on the dispatch path). */
  onDone?: (result: RelayRunResult) => void | Promise<void>
  /** canonical clone URL → local bare repo path (`git url.insteadOf`). */
  urlRewrites?: Record<string, string>
  /** Extra environment variables for the child process. */
  env?: Record<string, string>
  /** Kill the child after this long; defaults to 90 s. */
  timeoutMs?: number
}

export interface LocalRelayExecutor {
  dispatch(manifest: unknown, runId: number): void
  /** Resolves when every dispatched run has finished. */
  waitForIdle(timeoutMs?: number): Promise<void>
  /** Register/refresh a canonical-URL → local-bare-path rewrite. */
  addUrlRewrite(canonicalUrl: string, barePath: string): void
  /** Finished runs in completion order. */
  results(): RelayRunResult[]
  /** Finished run by id (for stdout/log-discipline assertions). */
  outputOf(runId: number): RelayRunResult | null
  /** Number of currently running relay processes. */
  readonly running: number
}

export function createLocalRelayExecutor(options: RelayExecutorOptions): LocalRelayExecutor {
  const rewrites = new Map<string, string>(Object.entries(options.urlRewrites ?? {}))
  const pending = new Set<Promise<RelayRunResult>>()
  const finished: RelayRunResult[] = []
  const byRunId = new Map<number, RelayRunResult>()
  const children = new Set<ReturnType<typeof spawn>>()
  let running = 0

  const addUrlRewrite = (canonicalUrl: string, barePath: string): void => {
    rewrites.set(canonicalUrl, barePath)
  }

  const buildEnv = (manifest: unknown): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value
    }
    env.YIC_TASK = JSON.stringify(manifest)
    env.YIC_KEY = options.yicKey
    env.KG_GRAPH_BASE = options.graphUrl
    // The relay must never hang waiting for credentials on a terminal.
    env.GIT_TERMINAL_PROMPT = '0'
    env.GCM_INTERACTIVE = 'never'
    for (const [key, value] of Object.entries(options.env ?? {})) env[key] = value
    let index = 0
    for (const [canonicalUrl, barePath] of rewrites) {
      const fileUrl = pathToFileURL(path.resolve(barePath)).href
      env[`GIT_CONFIG_KEY_${index}`] = `url.${fileUrl}.insteadOf`
      env[`GIT_CONFIG_VALUE_${index}`] = canonicalUrl
      index += 1
    }
    if (index > 0) env.GIT_CONFIG_COUNT = String(index)
    return env
  }

  const markRunFinished = (runId: number, result: RelayRunResult): void => {
    const state = options.githubRunState
    const run = state.runs.get(runId)
    if (!run) return
    const success = result.code === 0 && !result.timedOut
    run.status = 'completed'
    run.conclusion = success ? 'success' : result.signal === 'SIGTERM' ? 'cancelled' : 'failure'
    run.updatedAt = result.finishedAt
    run.runStartedAt = run.runStartedAt ?? result.startedAt
    const job = run.jobs[0]
    if (job) {
      job.status = 'completed'
      job.conclusion = success ? 'success' : 'failure'
      for (const step of job.steps) {
        step.status = 'completed'
        step.conclusion = success ? 'success' : 'failure'
      }
    }
  }

  const dispatch = (manifest: unknown, runId: number): void => {
    const startedAt = Date.now()
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(process.execPath, [options.relayScriptPath], {
        cwd: path.dirname(options.relayScriptPath),
        env: buildEnv(manifest),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error: unknown) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      const result: RelayRunResult = {
        runId,
        code: null,
        signal: null,
        stdout: '',
        stderr: message,
        startedAt,
        finishedAt: Date.now(),
        elapsedMs: 0,
        timedOut: false
      }
      finished.push(result)
      byRunId.set(runId, result)
      markRunFinished(runId, result)
      try {
        void options.onDone?.(result)
      } catch {
        // onDone is best-effort
      }
      return
    }

    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => stdoutChunks.push(chunk))
    child.stderr?.on('data', (chunk: string) => stderrChunks.push(chunk))
    children.add(child)
    running += 1

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {
        // already gone
      }
    }, options.timeoutMs ?? 90_000)
    timer.unref?.()

    const promise = new Promise<RelayRunResult>((resolve) => {
      let settled = false
      const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        children.delete(child)
        running -= 1
        const finishedAt = Date.now()
        const result: RelayRunResult = {
          runId,
          code,
          signal,
          stdout: stdoutChunks.join(''),
          stderr: stderrChunks.join(''),
          startedAt,
          finishedAt,
          elapsedMs: finishedAt - startedAt,
          timedOut
        }
        finished.push(result)
        byRunId.set(runId, result)
        markRunFinished(runId, result)
        try {
          void options.onDone?.(result)
        } catch {
          // onDone is best-effort
        }
        resolve(result)
      }
      child.once('error', () => settle(null, null))
      child.once('close', (code, signal) => settle(code, signal))
    })
    pending.add(promise)
    void promise.finally(() => pending.delete(promise))
  }

  return {
    dispatch,
    addUrlRewrite,
    async waitForIdle(timeoutMs = 120_000): Promise<void> {
      const deadline = Date.now() + timeoutMs
      while (pending.size > 0) {
        if (Date.now() > deadline) throw new Error(`relay executor: timed out waiting (${pending.size} still running)`)
        await Promise.race([Promise.all([...pending]), new Promise<void>((resolve) => setTimeout(resolve, 100))])
      }
    },
    results(): RelayRunResult[] {
      return [...finished]
    },
    outputOf(runId: number): RelayRunResult | null {
      return byRunId.get(runId) ?? null
    },
    get running(): number {
      return running
    }
  }
}
