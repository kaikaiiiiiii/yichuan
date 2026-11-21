/**
 * Default `AppConfig` (types.ts `AppConfig`; BUILD.md M1 / IMPLEMENTATION.md §2).
 *
 * The config never contains credentials — PATs and OAuth tokens live in the
 * secret store (D17). Values here are the documented defaults from the design
 * docs; each field is filled explicitly so a fresh install and a migrated file
 * look identical.
 */

import { CONFIG_SCHEMA } from '../types'
import type { AppConfig } from '../types'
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
  httpPort: 0
} as const

/** OneDrive app (D15/D23): one shared Azure app, AppFolder scope only. */
export const ONEDRIVE_DEFAULTS = {
  tenant: 'common',
  graphBase: 'https://graph.microsoft.com/v1.0',
  loginBase: 'https://login.microsoftonline.com'
} as const

export function defaultConfig(overrides: DefaultConfigOverrides = {}): AppConfig {
  return {
    schema: CONFIG_SCHEMA,
    github: {
      apiBase: overrides.apiBase ?? 'https://api.github.com',
      user: null,
      permissions: []
    },
    onedrive: {
      // D15: the developer-owned shared app id is baked into the build; each
      // user authorizes his/her own OneDrive against it. Per-machine override
      // wins (settings / BIGHUB_OD_CLIENT_ID) for self-hosted registrations.
      clientId: process.env.BIGHUB_OD_CLIENT_ID?.trim() || BUILTIN_OD_CLIENT_ID,
      tenant: ONEDRIVE_DEFAULTS.tenant,
      graphBase: ONEDRIVE_DEFAULTS.graphBase,
      loginBase: ONEDRIVE_DEFAULTS.loginBase,
      account: null,
      authorizedAt: null,
      scope: null,
      quota: null
    },
    relay: {
      owner: null,
      repo: null,
      branch: 'main',
      visibility: 'public',
      version: null,
      schema: null,
      deployedAt: null,
      deployedCommit: null,
      lastSelfCheck: null
    },
    workspace: { root: null },
    notifications: { enabled: true },
    advanced: { ...ADVANCED_DEFAULTS }
  }
}
