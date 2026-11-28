/**
 * The APP ↔ relay wire protocol (OPERATIONS.md §3/§6).
 *
 * Both sides must agree byte-for-byte on:
 *  - the shape of `YIC_TASK` (a TaskManifest serialized as JSON),
 *  - the layout of a package (a tar file),
 *  - the shape of `status.json` inside a downlink result package,
 *  - the sealed-credential envelope (`crypto.seal`, OPERATIONS.md §5).
 *
 * The relay is zero-dependency plain JS, so this file is the single TypeScript
 * source of truth an app-side component may import; the relay carries its own
 * assertion code (relay/relay/main.mjs) and the end-to-end test in
 * `core/__tests__/e2e` keeps the two honest.
 */

import type { ErrorClass, RelayKind } from './types'
import { RELAY_KINDS, ERROR_CLASSES } from './types'

/** Manifest schema the current relay understands. Relay rejects anything else. */
export const MANIFEST_SCHEMA = 1

/** Template version injected into the relay repo; baked into relay/relay/version.mjs. */
export const RELAY_VERSION = 3

/** Permanent secret in the relay repo (D14). 32 bytes, base64. */
export const RELAY_KEY_BYTES = 32

/** ChaCha20-Poly1305 envelope: base64(nonce[12] || ciphertext || tag[16]). */
export const SEAL_NONCE_BYTES = 12
export const SEAL_ALGORITHM = 'chacha20-poly1305'

export type SealedString = string

/** Resulting ref for a task, derived from the manifest. */
export interface ManifestTarget {
  /** Canonical https clone url, e.g. https://github.com/owner/repo.git */
  url: string
  /** Full ref, e.g. refs/heads/main */
  ref: string
}

/**
 * Short-lived OneDrive credential + the two AppFolder-relative paths.
 * The token is sealed (D4/D13); the paths are plain text.
 */
export interface ManifestOd {
  /** Sealed Graph access token. */
  token: SealedString
  /** Uplink: where the relay reads its task package, e.g. `in/<txn>.tar`. */
  in: string | null
  /** Downlink: where the relay writes its result package, e.g. `out/<txn>.tar`. */
  out: string | null
}

export interface ManifestPackage {
  name: string
  size: number
  sha256: string
}

export interface ManifestAuthor {
  name: string
  email: string
}

export interface ManifestOptions {
  /** Snapshot: replace the whole tree (mirror) instead of overlaying. */
  mode?: 'mirror' | 'overlay'
  /** push/snapshot: allow non-fast-forward (still leases against `base`). */
  force?: boolean
  /** snapshot: commit message. */
  message?: string
  /** snapshot/fetch/export: deterministic timestamp (ISO 8601). */
  created_at?: string
  /** fetch/export: restrict to a set of refs (optional, default = target.ref). */
  refs?: string[]
  /** download: absolute https URL the relay fetches (D68). */
  url?: string
}

/**
 * `YIC_TASK` — the single `workflow_dispatch` input (D53/OPERATIONS.md §2).
 * It is the complete, self-contained description of one task (D33): the relay
 * needs nothing else to run it.
 */
export interface TaskManifest {
  schema: number
  /** Task identity; also the OD file name stem (D31). */
  txn: string
  kind: RelayKind
  target: ManifestTarget | null
  /** Base commit sha; null = full transfer. */
  base: string | null
  /** push: shallow-fetch depth hint from the APP (commits base..HEAD + 1). */
  depth: number | null
  /** Sealed target-repo credential, null for anonymous public pull (D3/D37). */
  credential: SealedString | null
  od: ManifestOd
  /** Uplink only: package fingerprint for integrity checking. */
  package: ManifestPackage | null
  author: ManifestAuthor | null
  options: ManifestOptions
  app: { version: string; created_at: string }
}

/** Possible values of `status.phase` (OPERATIONS.md §6). */
export const RESULT_PHASES = ['download', 'exec', 'upload', 'done'] as const
export type ResultPhase = (typeof RESULT_PHASES)[number]

/** `status.json` inside a downlink result package (OPERATIONS.md §6). */
export interface RelayStatus {
  txn: string
  ok: boolean
  phase: ResultPhase
  error_class: ErrorClass | null
  message: string | null
  sha: string | null
  bytes: number | null
  started_at: string
  finished_at: string | null
}

// ---------------------------------------------------------------------------
// Package layout (tar)
// ---------------------------------------------------------------------------

export const PKG_MANIFEST = 'manifest.json'
export const PKG_PAYLOAD_DIR = 'payload'
export const PKG_BUNDLE = 'payload/bundle.bundle'
export const PKG_FILES_TAR = 'payload/files.tar'
export const PKG_FILES_DIR = 'payload/files'
export const PKG_STATUS = 'status.json'
export const PKG_LOG = 'log.txt'

// ---------------------------------------------------------------------------
// AppFolder layout (DESIGN.md §4.4 / OPERATIONS.md §3)
// ---------------------------------------------------------------------------

export const OD_DIR_IN = 'in'
export const OD_DIR_OUT = 'out'

/** AppFolder-relative path of an uplink task package. */
export function odInPath(txn: string): string {
  return `${OD_DIR_IN}/${txn}.tar`
}

/** AppFolder-relative path of a downlink result package. */
export function odOutPath(txn: string): string {
  return `${OD_DIR_OUT}/${txn}.tar`
}

// ---------------------------------------------------------------------------
// Guards shared by app and tests
// ---------------------------------------------------------------------------

export function isRelayKind(value: unknown): value is RelayKind {
  return typeof value === 'string' && (RELAY_KINDS as readonly string[]).includes(value)
}

export function isErrorClass(value: unknown): value is ErrorClass {
  return typeof value === 'string' && (ERROR_CLASSES as readonly string[]).includes(value)
}

/** Uplink kinds send a package; downlink kinds receive one (DESIGN §4.2/§4.3). */
export function isUplink(kind: RelayKind): boolean {
  return kind === 'push' || kind === 'snapshot'
}

/** Downlink kinds produce a result package (OPERATIONS.md §6). */
export function isDownlink(kind: RelayKind): boolean {
  return kind === 'fetch' || kind === 'export' || kind === 'doctor'
}

/**
 * Loose structural validation of a parsed `status.json`. Returns a list of
 * problems; empty means acceptable. Never throws, never trusts the input.
 */
export function validateRelayStatus(value: unknown): string[] {
  const problems: string[] = []
  if (typeof value !== 'object' || value === null) return ['status is not an object']
  const s = value as Record<string, unknown>
  if (typeof s.txn !== 'string' || s.txn.length === 0) problems.push('txn missing')
  if (typeof s.ok !== 'boolean') problems.push('ok missing')
  if (typeof s.phase !== 'string' || !(RESULT_PHASES as readonly string[]).includes(s.phase)) {
    problems.push('phase invalid')
  }
  if (s.error_class !== null && !isErrorClass(s.error_class)) problems.push('error_class invalid')
  if (s.sha !== null && typeof s.sha !== 'string') problems.push('sha invalid')
  if (s.bytes !== null && typeof s.bytes !== 'number') problems.push('bytes invalid')
  return problems
}
