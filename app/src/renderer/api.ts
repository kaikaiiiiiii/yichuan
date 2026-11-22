/**
 * Typed renderer-side client for `window.bighub`.
 *
 * The preload bridge returns an envelope (`{ok:true,value}` / `{ok:false,error}`)
 * so that the BighubError class + action survive the IPC hop. This module
 * rehydrates failures into `RendererError` and exposes one wrapper per
 * whitelisted service method; components never touch `window.bighub` directly.
 */

import type {
  CreateTaskRequest,
  ErrorAction,
  ErrorClass,
  PermissionItem,
  SettingsPatch
} from '../core/types'
import type { AddDirRequest, AddRepoRequest, CloneRequest, PublishDirectoryRequest, TaskListFilter } from '../core/api'
import type {
  BighubBridge,
  IpcErrorPayload,
  IpcMethod,
  IpcParams,
  IpcResult,
  PickDirectoryOptions,
  RendererEvent
} from '../shared/ipc'

/** Renderer copy of `BighubError` — same fields, no core import at runtime. */
export class RendererError extends Error {
  readonly errorClass: ErrorClass
  readonly action: ErrorAction
  readonly detail: string | undefined

  constructor(payload: IpcErrorPayload) {
    super(payload.message)
    this.name = 'BighubError'
    this.errorClass = payload.class
    this.action = payload.action
    this.detail = payload.detail
  }
}

export function isRendererError(value: unknown): value is RendererError {
  return value instanceof RendererError
}

/** Normalise anything the UI catches into a displayable error. */
export function toRendererError(value: unknown): RendererError {
  if (value instanceof RendererError) return value
  const message = value instanceof Error ? value.message : String(value)
  return new RendererError({
    name: 'BighubError',
    class: 'internal',
    message: message || '发生未知错误。',
    action: 'export_logs'
  })
}

function bridge(): BighubBridge {
  const value = window.bighub
  if (!value) {
    throw new RendererError({
      name: 'BighubError',
      class: 'internal',
      message: '预加载桥不可用，请重启 Bighub。',
      action: 'retry'
    })
  }
  return value
}

/** Invoke one whitelisted method, rethrowing structured failures. */
export async function invoke<M extends IpcMethod>(
  method: M,
  ...params: IpcParams<M>
): Promise<IpcResult<M>> {
  const result = await bridge().invoke(method, ...params)
  if (!result.ok) throw new RendererError(result.error)
  return result.value
}

// ---------------------------------------------------------------------------
// Convenience wrappers (one per whitelisted method)
// ---------------------------------------------------------------------------

export const api = {
  snapshot: () => invoke('snapshot'),
  settings: () => invoke('settings'),
  updateSettings: (patch: SettingsPatch) => invoke('updateSettings', patch),

  submitPat: (pat: string, item?: PermissionItem) => invoke('submitPat', pat, item),
  removePat: () => invoke('removePat'),
  credentialStatus: () => invoke('credentialStatus'),
  authorizeOnedrive: () => invoke('authorizeOnedrive'),
  signOutOnedrive: () => invoke('signOutOnedrive'),
  getQuota: () => invoke('getQuota'),

  deployRelay: (options?: { owner?: string; repo?: string; visibility?: 'public' | 'private' }) =>
    invoke('deployRelay', options),
  upgradeRelay: () => invoke('upgradeRelay'),
  relayStatus: (refresh?: boolean) => invoke('relayStatus', refresh),
  runSelfCheck: () => invoke('runSelfCheck'),

  listObjects: () => invoke('listObjects'),
  addRepo: (request: AddRepoRequest) => invoke('addRepo', request),
  addDirectory: (request: AddRepoRequest) => invoke('addDirectory', request),
  initLocalGit: (id: string) => invoke('initLocalGit', id),
  publishDirectory: (id: string, request: PublishDirectoryRequest) =>
    invoke('publishDirectory', id, request),
  addDir: (request: AddDirRequest) => invoke('addDir', request),
  listRemoteRepos: () => invoke('listRemoteRepos'),
  refreshRemoteRepos: () => invoke('refreshRemoteRepos'),
  addRemoteRepo: (owner: string, repo: string, localPath?: string) =>
    invoke('addRemoteRepo', owner, repo, localPath),
  removeObject: (id: string) => invoke('removeObject', id),
  renameObject: (id: string, name: string) => invoke('renameObject', id, name),
  scanWorkspace: () => invoke('scanWorkspace'),
  setWorkspace: (root: string | null) => invoke('setWorkspace', root),
  probeObject: (id: string) => invoke('probeObject', id),
  inspectBranches: (id: string) => invoke('inspectBranches', id),
  listObjectRemotes: (id: string) => invoke('listObjectRemotes', id),

  createTask: (request: CreateTaskRequest) => invoke('createTask', request),
  cloneRemote: (request: CloneRequest) => invoke('cloneRemote', request),
  retryTask: (id: string) => invoke('retryTask', id),
  getTask: (id: string) => invoke('getTask', id),
  listTasks: (filter?: TaskListFilter) => invoke('listTasks', filter),
  refresh: () => invoke('refresh'),
  syncObject: (id: string, options?: { all?: boolean; refs?: string[] }) =>
    invoke('syncObject', id, options),

  deleteRemoteRepo: (owner: string, repo: string) => invoke('deleteRemoteRepo', owner, repo),
  deleteRemoteBranch: (objectId: string, ref: string) => invoke('deleteRemoteBranch', objectId, ref),

  runDoctor: () => invoke('runDoctor'),
  exportLogs: () => invoke('exportLogs'),
  clearAppFolder: () => invoke('clearAppFolder'),

  localServiceInfo: () => invoke('localServiceInfo'),

  /** Native folder picker (bridge convenience, not a service method). */
  pickDirectory: (options?: PickDirectoryOptions): Promise<string | null> => pickDirectory(options)
}

// ---------------------------------------------------------------------------
// Bridge extras
// ---------------------------------------------------------------------------

export function subscribeEvents(listener: (event: RendererEvent) => void): () => void {
  return bridge().onEvent(listener)
}

export async function openExternal(url: string): Promise<void> {
  await bridge().openExternal(url)
}

export async function pickDirectory(options?: PickDirectoryOptions): Promise<string | null> {
  return bridge().pickDirectory(options)
}
