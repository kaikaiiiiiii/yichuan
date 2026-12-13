/**
 * Default `AppConfig` (types.ts `AppConfig`; BUILD.md M1 / IMPLEMENTATION.md §2).
 *
 * The config never contains credentials — PATs and OAuth tokens live in the
 * secret store (D17). Values here are the documented defaults from the design
 * docs; each field is filled explicitly so a fresh install and a migrated file
 * look identical.
 */

import { CONFIG_SCHEMA } from '../types'
import type { AppConfig, GithubAccount, ProxyConfig, RelayConfig } from '../types'
import { BUILTIN_OD_CLIENT_ID } from './builtin'

export interface DefaultConfigOverrides {
  /** Data directory (accepted for constructor symmetry; not a config field). */
  dataDir?: string
  /** GitHub API base; overridden in tests / GitHub-Enterprise style setups. */
  apiBase?: string
}

/** Advanced defaults (types.ts `AdvancedConfig`). */
export const ADVANCED_DEFAULTS = {
  pollIntervalMs: 5000,
  uploadChunkSize: 10 * 1024 * 1024,
  downloadChunkSize: 8 * 1024 * 1024,
  maxPackageBytes: 100 * 1024 * 1024,
  uploadVisibilityTimeoutMs: 120000,
  runLookupGraceMs: 180000,
  maxConcurrentTasks: 10,
  completedTaskRetention: 999,
  httpPort: 0
} as const

/** OneDrive app (D15/D23): one shared Azure app, AppFolder scope only. */
export const ONEDRIVE_DEFAULTS = {
  tenant: 'common',
  graphBase: 'https://graph.microsoft.com/v1.0',
  loginBase: 'https://login.microsoftonline.com'
} as const

/** D109: follow the Windows/PAC proxy until the user chooses otherwise. */
export const PROXY_DEFAULTS: ProxyConfig = { mode: 'system', host: '', port: 0 }

/** One relay state per account; the address itself is derived (D64/D66). */
export function defaultRelayConfig(): RelayConfig {
  return {
    branch: 'main',
    visibility: 'public',
    version: null,
    schema: null,
    deployedAt: null,
    deployedCommit: null,
    lastSelfCheck: null
  }
}

/** A brand-new GitHub account slot: no login, no PAT, empty relay. */
export function defaultAccount(id: string, label = ''): GithubAccount {
  return {
    id,
    label,
    user: null,
    permissions: [],
    autoRefreshRepos: false,
    repoCache: null,
    relay: defaultRelayConfig(),
    lastCheckedAt: null
  }
}

export function defaultConfig(overrides: DefaultConfigOverrides = {}): AppConfig {
  return {
    schema: CONFIG_SCHEMA,
    github: {
      apiBase: overrides.apiBase ?? 'https://api.github.com',
      accounts: [],
      activeAccountId: null
    },
    onedrive: {
      // D15/P16: the developer-owned shared app id is baked into the build and
      // is not user-configurable; every user authorizes his/her own OneDrive.
      clientId: BUILTIN_OD_CLIENT_ID,
      tenant: ONEDRIVE_DEFAULTS.tenant,
      graphBase: ONEDRIVE_DEFAULTS.graphBase,
      loginBase: ONEDRIVE_DEFAULTS.loginBase,
      account: null,
      authorizedAt: null,
      scope: null,
      quota: null
    },
    workspace: { roots: [] },
    proxy: { ...PROXY_DEFAULTS },
    notifications: { enabled: true },
    advanced: { ...ADVANCED_DEFAULTS }
  }
}
