/**
 * Per-permission-item PAT storage + probing (F01, D43, IMPLEMENTATION.md P10).
 *
 * D43: credentials are stored **per product permission item**, and several
 * items may be backed by the same PAT. The default flow is a **single PAT**:
 * `submit(pat)` stores that token for **every** permission item, while the
 * per-item probe result stays honest (covered / unverified / missing).
 * `submit(pat, item)` stores the token for that item only, overriding the
 * default for that one row. `resolve(item)` prefers the exact item and falls
 * back to the `github.read` PAT (same account).
 *
 * Probing rules (D43/P10):
 *  - classic PAT: GitHub returns `x-oauth-scopes`; scopes map to items directly,
 *  - fine-grained PAT: no scope header. Read capabilities are probed with
 *    side-effect-free endpoints (`/user`, actions runs list, contents read);
 *    write-ish items cannot be proven without side effects and are reported as
 *    "cannot verify without side effects" rather than guessed. Those rows are
 *    still backed by the PAT — the capability shows up when the operation runs.
 */

import { YichuanError } from '../errors'
import type {
  Clock,
  GithubApi,
  GithubClientFactory,
  PatManager,
  SecretStore,
  TokenScopes
} from '../ports'
import { PERMISSION_ITEMS, SECRET_KEYS, PERMISSION_UNVERIFIED_DETAIL, PERMISSION_INVALID_DETAIL } from '../types'
import type { GithubUser, PermissionItem, PermissionReport, PermissionState } from '../types'

export interface PatManagerOptions {
  /** Account whose PAT namespace this manager owns (D66). */
  accountId: string
  secrets: SecretStore
  githubFactory: GithubClientFactory
  clock: Clock
  getApiBase: () => string
  /** Repos used for fine-grained probes; the first one is enough. */
  getProbeRepos?: () => Promise<Array<{ owner: string; repo: string }>>
}

export const UNVERIFIABLE_DETAIL = PERMISSION_UNVERIFIED_DETAIL
export const INVALID_PAT_MESSAGE = PERMISSION_INVALID_DETAIL
export const PAT_BACKEND_UNAVAILABLE = '系统凭据库不可用，无法保存 PAT。'

interface Coverage {
  covered: boolean
  detail: string | null
}

interface ProbeOutcome {
  user: GithubUser
  scopes: TokenScopes | null
  coverage: Map<PermissionItem, Coverage>
}

function isPermissionItem(value: string): value is PermissionItem {
  return (PERMISSION_ITEMS as readonly string[]).includes(value)
}

function emptyState(item: PermissionItem): PermissionState {
  return { item, covered: false, checkedAt: null, detail: null }
}

export function createPatManager(options: PatManagerOptions): PatManager {
  const { secrets, githubFactory, clock, accountId } = options
  const patKey = (item: PermissionItem): string => SECRET_KEYS.patFor(accountId, item)
  const states = new Map<PermissionItem, PermissionState>()
  for (const item of PERMISSION_ITEMS) states.set(item, emptyState(item))
  let user: GithubUser | null = null
  let lastPat: string | null = null
  let cache: PermissionReport | null = null

  const orderedStates = (): PermissionState[] => PERMISSION_ITEMS.map((item) => ({ ...(states.get(item) ?? emptyState(item)) }))

  const makeClient = (pat: string): GithubApi => githubFactory({ token: pat, apiBase: options.getApiBase() })

  const record = (item: PermissionItem, coverage: Coverage, at: number): void => {
    states.set(item, {
      item,
      covered: coverage.covered,
      checkedAt: at,
      detail: coverage.detail
    })
  }

  const classicCoverage = (scopes: string[], authenticated: boolean): Map<PermissionItem, Coverage> => {
    const has = (scope: string): boolean => scopes.includes(scope)
    const repoScope = has('repo')
    const read = repoScope || has('public_repo') || has('read:user') || has('user') || has('user:email')
    const coverage = new Map<PermissionItem, Coverage>()
    const set = (item: PermissionItem, covered: boolean, detail: string | null): void => {
      coverage.set(item, { covered, detail })
    }
    set('github.read', read && authenticated, read ? `classic PAT scopes: ${scopes.join(', ') || '(none)'}` : 'classic PAT 缺少 repo / public_repo / read:user scope')
    const repoItems: PermissionItem[] = ['repo.push', 'repo.pull', 'repo.create', 'branch.delete', 'relay.manage', 'relay.secret']
    for (const item of repoItems) {
      set(item, repoScope, repoScope ? 'classic PAT scope: repo' : 'classic PAT 缺少 repo scope')
    }
    const dispatch = repoScope || has('workflow')
    set('repo.dispatch', dispatch, dispatch ? `classic PAT scope: ${repoScope ? 'repo' : 'workflow'}` : 'classic PAT 缺少 workflow 或 repo scope')
    set('repo.delete', has('delete_repo'), has('delete_repo') ? 'classic PAT scope: delete_repo' : 'classic PAT 缺少 delete_repo scope')
    return coverage
  }

  const fineGrainedCoverage = async (client: GithubApi, authenticated: boolean): Promise<Map<PermissionItem, Coverage>> => {
    const coverage = new Map<PermissionItem, Coverage>()
    const set = (item: PermissionItem, covered: boolean, detail: string | null): void => {
      coverage.set(item, { covered, detail })
    }
    set('github.read', authenticated, authenticated ? 'fine-grained PAT：已通过 /user 验证' : INVALID_PAT_MESSAGE)
    let probe: { owner: string; repo: string } | undefined
    try {
      const repos = options.getProbeRepos ? await options.getProbeRepos() : []
      probe = repos[0]
    } catch {
      probe = undefined
    }
    let dispatch = false
    let pull = false
    if (probe) {
      const { owner, repo } = probe
      try {
        await client.listWorkflowRuns(owner, repo, { perPage: 1 })
        dispatch = true
      } catch {
        dispatch = false
      }
      try {
        // A side-effect-free contents read: `null` (404) still proves the read
        // permission was accepted; only an auth/permission failure throws.
        await client.getFile(owner, repo, '')
        pull = true
      } catch {
        pull = false
      }
    }
    const probeMissing = '没有可用于探测的仓库，读取目标仓库后重试'
    set('repo.dispatch', dispatch, dispatch ? 'fine-grained PAT：已读取目标仓库的 actions runs（读能力）' : probe ? 'fine-grained PAT 缺少 Actions 读权限' : probeMissing)
    set('repo.pull', pull, pull ? 'fine-grained PAT：已读取目标仓库内容（读权限）' : probe ? 'fine-grained PAT 缺少 Contents 读权限' : probeMissing)
    for (const item of ['repo.push', 'repo.create', 'repo.delete', 'branch.delete', 'relay.secret', 'relay.manage'] as const) {
      set(item, false, UNVERIFIABLE_DETAIL)
    }
    return coverage
  }

  const probe = async (pat: string): Promise<ProbeOutcome> => {
    if (typeof pat !== 'string' || pat.trim().length === 0) {
      throw new YichuanError('auth', INVALID_PAT_MESSAGE, { action: 'reauthorize', detail: 'empty PAT' })
    }
    const client = makeClient(pat.trim())
    let authenticatedUser: GithubUser
    try {
      authenticatedUser = await client.getAuthenticatedUser()
    } catch (err) {
      if (err instanceof YichuanError && err.errorClass === 'network') throw err
      throw new YichuanError('auth', INVALID_PAT_MESSAGE, {
        action: 'reauthorize',
        detail: err instanceof Error ? err.message : String(err),
        cause: err
      })
    }
    let scopes: TokenScopes | null = null
    try {
      scopes = await client.getTokenScopes()
    } catch {
      scopes = null
    }
    const authenticated = scopes?.authenticated !== false
    const coverage =
      scopes && scopes.scopes !== null
        ? classicCoverage(scopes.scopes.map((scope) => scope.toLowerCase()), authenticated)
        : await fineGrainedCoverage(client, authenticated)
    return { user: authenticatedUser, scopes, coverage }
  }

  const submit = async (pat: string, item?: PermissionItem): Promise<PermissionReport> => {
    if (item !== undefined && !isPermissionItem(item)) {
      throw new YichuanError('invalid_request', '权限项名称不正确。', { detail: `unknown item: ${String(item)}` })
    }
    const outcome = await probe(pat)
    const at = clock.now()
    user = outcome.user
    lastPat = pat.trim()
    if (item !== undefined) {
      const coverage = outcome.coverage.get(item) ?? { covered: false, detail: '无法探测该权限项' }
      record(item, coverage, at)
      // An explicit per-item submission always wins, even when the capability
      // cannot be proven without side effects (fine-grained write scopes).
      await secrets.set(patKey(item), lastPat)
    } else {
      // Default: one PAT backs every permission item. The probe result is still
      // reported per row; operations surface missing permissions themselves.
      for (const permission of PERMISSION_ITEMS) {
        const coverage = outcome.coverage.get(permission) ?? { covered: false, detail: '无法探测该权限项' }
        record(permission, coverage, at)
        await secrets.set(patKey(permission), lastPat)
      }
    }
    cache = { checkedAt: at, states: orderedStates(), user }
    return cache
  }

  /** D106: concurrent cold/refresh probes share one round of GitHub requests. */
  let reportInflight: Promise<PermissionReport> | null = null

  const probeReport = async (): Promise<PermissionReport> => {
    let pat = lastPat
    if (pat === null) pat = await resolve('github.read')
    if (pat !== null) {
      try {
        return await submit(pat)
      } catch (err) {
        if (!(err instanceof YichuanError) || err.errorClass !== 'auth') throw err
        // Token no longer works: downgrade every row rather than reporting
        // stale coverage.
        const at = clock.now()
        for (const permission of PERMISSION_ITEMS) {
          const previous = states.get(permission) ?? emptyState(permission)
          states.set(permission, { ...previous, covered: false, checkedAt: at, detail: INVALID_PAT_MESSAGE })
        }
        user = null
        cache = { checkedAt: at, states: orderedStates(), user: null }
        return cache
      }
    }
    cache = { checkedAt: clock.now(), states: orderedStates(), user }
    return cache
  }

  const report = async (refresh?: boolean): Promise<PermissionReport> => {
    if (refresh === true || cache === null) {
      if (reportInflight !== null) return reportInflight
      reportInflight = probeReport().finally(() => {
        reportInflight = null
      })
      return reportInflight
    }
    return cache
  }

  const resolve = async (item: PermissionItem): Promise<string | null> => {
    if (!isPermissionItem(item)) return null
    const direct = await secrets.get(patKey(item))
    if (direct !== null) return direct
    if (item !== 'github.read') {
      const read = await secrets.get(patKey('github.read'))
      if (read !== null) return read
    }
    return null
  }

  const removeAll = async (): Promise<void> => {
    const keys = await secrets.keys()
    for (const key of keys) {
      if (key.startsWith(SECRET_KEYS.patPrefixFor(accountId))) await secrets.remove(key)
    }
    const at = clock.now()
    for (const item of PERMISSION_ITEMS) states.set(item, { item, covered: false, checkedAt: at, detail: null })
    user = null
    lastPat = null
    cache = null
  }

  const invalidate = async (item?: PermissionItem): Promise<void> => {
    const prefix = SECRET_KEYS.patPrefixFor(accountId)
    const keys = (await secrets.keys()).filter((key) => key.startsWith(prefix))
    const at = clock.now()
    for (const key of keys) {
      const suffix = key.slice(prefix.length)
      if (!isPermissionItem(suffix)) continue
      if (item !== undefined && suffix !== item) continue
      const pat = await secrets.get(key)
      let valid = false
      if (pat !== null) {
        try {
          await makeClient(pat).getAuthenticatedUser()
          valid = true
        } catch {
          valid = false
        }
      }
      if (!valid) {
        await secrets.remove(key)
        const previous = states.get(suffix) ?? emptyState(suffix)
        states.set(suffix, { ...previous, covered: false, checkedAt: at, detail: INVALID_PAT_MESSAGE })
      }
    }
    const current = orderedStates()
    cache = { checkedAt: at, states: current, user }
  }

  return {
    submit,
    resolve,
    report,
    async statuses(): Promise<PermissionState[]> {
      return (await report()).states
    },
    removeAll,
    invalidate
  }
}
