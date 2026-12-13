/**
 * Typed renderer-side client for `window.yichuan`.
 *
 * The preload bridge returns an envelope (`{ok:true,value}` / `{ok:false,error}`)
 * so that the YichuanError class + action survive the IPC hop. This module
 * rehydrates failures into `RendererError` and exposes one wrapper per
 * whitelisted service method; components never touch `window.yichuan` directly.
 */

import type {
  CreateTaskRequest,
  ErrorAction,
  ErrorClass,
  ObjectTransport,
  PermissionItem,
  SettingsPatch
} from '../core/types'
import type {
  AddDirRequest,
  AddRepoRequest,
  BatchOperationResult,
  BatchPublishRequest,
  BatchRepoTarget,
  CloneRequest,
  PublishDirectoryRequest,
  TaskListFilter
} from '../core/api'
import type {
  YichuanBridge,
  IpcErrorPayload,
  IpcMethod,
  IpcParams,
  IpcResult,
  PickDirectoryOptions,
  RendererEvent
} from '../shared/ipc'

/** Renderer copy of `YichuanError` — same fields, no core import at runtime. */
export class RendererError extends Error {
  readonly errorClass: ErrorClass
  readonly action: ErrorAction
  readonly detail: string | undefined

  constructor(payload: IpcErrorPayload) {
    super(payload.message)
    this.name = 'YichuanError'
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
    name: 'YichuanError',
    class: 'internal',
    message: message || '发生未知错误。',
    action: 'export_logs'
  })
}

function bridge(): YichuanBridge {
  const value = window.yichuan
  if (!value) {
    throw new RendererError({
      name: 'YichuanError',
      class: 'internal',
      message: '预加载桥不可用，请重启 Yichuan。',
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

  listAccounts: () => invoke('listAccounts'),
  listAvatars: () => invoke('listAvatars'),
  addAccount: (label?: string) => invoke('addAccount', label),
  renameAccount: (id: string, label: string) => invoke('renameAccount', id, label),
  switchAccount: (id: string) => invoke('switchAccount', id),
  removeAccount: (id: string) => invoke('removeAccount', id),
  submitPat: (pat: string, item?: PermissionItem) => invoke('submitPat', pat, item),
  removePat: () => invoke('removePat'),
  credentialStatus: () => invoke('credentialStatus'),
  authorizeOnedrive: () => invoke('authorizeOnedrive'),
  signOutOnedrive: () => invoke('signOutOnedrive'),
  getQuota: () => invoke('getQuota'),

  startRelayDeploy: () => invoke('startRelayDeploy'),

  relayStatus: (refresh?: boolean) => invoke('relayStatus', refresh),
  runSelfCheck: (accountId?: string) => invoke('runSelfCheck', accountId),

  listObjects: () => invoke('listObjects'),
  addRepo: (request: AddRepoRequest) => invoke('addRepo', request),
  addDirectory: (request: AddRepoRequest) => invoke('addDirectory', request),
  markObjectSeen: (id: string) => invoke('markObjectSeen', id),
  addDropped: (paths: string[]) => invoke('addDropped', paths),
  setObjectAccount: (id: string, accountId: string) => invoke('setObjectAccount', id, accountId),
  setObjectTransport: (id: string, transport: ObjectTransport) => invoke('setObjectTransport', id, transport),
  initLocalGit: (id: string) => invoke('initLocalGit', id),
  publishDirectory: (id: string, request: PublishDirectoryRequest) =>
    invoke('publishDirectory', id, request),
  addDir: (request: AddDirRequest) => invoke('addDir', request),
  listRemoteRepos: () => invoke('listRemoteRepos'),
  listRemoteBranches: (owner: string, repo: string) => invoke('listRemoteBranches', owner, repo),
  refreshRemoteBranches: (owner: string, repo: string) => invoke('refreshRemoteBranches', owner, repo),
  refreshRemoteRepos: () => invoke('refreshRemoteRepos'),
  addRemoteRepo: (owner: string, repo: string, localPath?: string) =>
    invoke('addRemoteRepo', owner, repo, localPath),
  removeObject: (id: string) => invoke('removeObject', id),
  pruneMissingObjects: () => invoke('pruneMissingObjects'),
  scanWorkspace: () => invoke('scanWorkspace'),
  refreshWorkspace: (root: string | null) => invoke('refreshWorkspace', root),
  verifyWorkspace: () => invoke('verifyWorkspace'),
  setWorkspace: (roots: string[]) => invoke('setWorkspace', roots),
  probeObject: (id: string) => invoke('probeObject', id),
  inspectBranches: (id: string) => invoke('inspectBranches', id),
  listObjectRemotes: (id: string) => invoke('listObjectRemotes', id),

  createTask: (request: CreateTaskRequest) => invoke('createTask', request),
  cloneRemote: (request: CloneRequest) => invoke('cloneRemote', request),
  pullFilesToLocal: (request: { owner: string; repo: string; ref: string; destination: string }) =>
    invoke('pullFilesToLocal', request),
  retryTask: (id: string) => invoke('retryTask', id),
  cancelTask: (id: string) => invoke('cancelTask', id),
  cancelDraftTasks: () => invoke('cancelDraftTasks'),
  clearCompletedTasks: () => invoke('clearCompletedTasks'),
  getTask: (id: string) => invoke('getTask', id),
  listTasks: (filter?: TaskListFilter) => invoke('listTasks', filter),
  refresh: () => invoke('refresh'),
  syncObject: (id: string, options?: { all?: boolean; refs?: string[] }) =>
    invoke('syncObject', id, options),
  batchSyncObjects: (ids: string[], all: boolean): Promise<BatchOperationResult> =>
    invoke('batchSyncObjects', ids, all),
  batchPublishObjects: (ids: string[], request: BatchPublishRequest): Promise<BatchOperationResult> =>
    invoke('batchPublishObjects', ids, request),
  batchCloneRepos: (repos: BatchRepoTarget[], destinationRoot: string): Promise<BatchOperationResult> =>
    invoke('batchCloneRepos', repos, destinationRoot),
  batchDownloadRepos: (
    repos: BatchRepoTarget[],
    destinationRoot: string,
    branch?: string
  ): Promise<BatchOperationResult> => invoke('batchDownloadRepos', repos, destinationRoot, branch),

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


/** Electron prefixes rejected invoke calls; keep only the message we wrote. */
function ipcMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/u, '').trim()
  return cleaned.length > 0 ? cleaned : fallback
}
/** Absolute path of a dragged File (Electron 32+ removed File.path). */
export function pathForFile(file: File): string {
  try {
    return bridge().pathForFile(file)
  } catch {
    return ''
  }
}

export async function openPath(path: string): Promise<void> {
  try {
    await bridge().openPath(path)
  } catch (error) {
    throw new RendererError({
      name: 'YichuanError',
      class: 'local_git',
      message: ipcMessage(error, '无法打开该目录。'),
      action: 'fix_workspace',
      detail: path
    })
  }
}

export async function openTerminal(path: string): Promise<void> {
  try {
    await bridge().openTerminal(path)
  } catch (error) {
    throw new RendererError({
      name: 'YichuanError',
      class: 'local_git',
      message: ipcMessage(error, '无法在该目录打开终端。'),
      action: 'fix_workspace',
      detail: path
    })
  }
}

export interface PlatformLabels {
  os: 'win32' | 'darwin' | 'linux'
  fileManagerLabel: string
  terminalLabel: string
}

export async function platform(): Promise<PlatformLabels> {
  return bridge().platform()
}

export async function pickDirectory(options?: PickDirectoryOptions): Promise<string | null> {
  return bridge().pickDirectory(options)
}
