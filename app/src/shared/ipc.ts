/**
 * main ↔ preload ↔ renderer IPC contract (BUILD.md §2, IMPLEMENTATION.md §1).
 *
 * This module is the only place where the three runtimes agree on:
 *  - the channel names,
 *  - the whitelisted `YichuanService` methods and their argument / result types,
 *  - the structured error envelope (the renderer must show class + action),
 *  - the `window.yichuan` bridge shape.
 *
 * It deliberately imports **types only**: the preload bundle stays tiny and the
 * renderer never gets a code path into `core/`.
 */

import type {
  AppSnapshot,
  BranchStatus,
  CreateTaskRequest,
  DoctorReport,
  ErrorAction,
  ErrorClass,
  GithubRepo,
  ObjectRecord,
  PermissionItem,
  PermissionReport,
  ProbeResult,
  RelayDeployJob,
  RelaySelfCheckJob,
  RelaySummary,
  ScanCandidate,
  ServiceEvent,
  SettingsPatch,
  TaskRecord
} from '../core/types'
import type {
  AddDirRequest,
  AddRepoRequest,
  CloneRequest,
  AccountView,
  CredentialStatusView,
  RemoteBranchView,
  ExportLogsResult,
  LocalServiceInfo,
  OnedriveAuthResult,
  ProbeResponse,
  SettingsView,
  TaskListFilter
} from '../core/api'

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

/** `ipcMain.handle` / `ipcRenderer.invoke`: one whitelisted service call. */
export const IPC_INVOKE = 'yichuan:invoke'
/** main → renderer push channel: `ServiceEvent` + synthetic navigate events. */
export const IPC_EVENT = 'yichuan:event'
/** main → renderer: "go to this screen" (tray menu, notifications). */
export const IPC_NAVIGATE = 'yichuan:navigate'
/** shell.openExternal with an http(s) whitelist. */
export const IPC_OPEN_EXTERNAL = 'yichuan:open-external'
/** shell.openPath — open a local folder/file in the OS file manager. */
export const IPC_OPEN_PATH = 'yichuan:open-path'
/** Open a terminal at a directory. */
export const IPC_OPEN_TERMINAL = 'yichuan:open-terminal'
/** File manager / terminal names for the current OS. */
export const IPC_PLATFORM = 'yichuan:platform'
/** Native directory picker; resolves to an absolute path or null. */
export const IPC_PICK_DIRECTORY = 'yichuan:pick-directory'

// ---------------------------------------------------------------------------
// Renderer-visible events
// ---------------------------------------------------------------------------

/** Screens the main process may ask the renderer to switch to. */
export type NavigateTarget = 'objects' | 'task-center' | 'settings'

/** Everything that can arrive on `IPC_EVENT`. */
export type RendererEvent = ServiceEvent | { type: 'navigate'; target: NavigateTarget }

// ---------------------------------------------------------------------------
// Structured errors
// ---------------------------------------------------------------------------

/**
 * The only error shape that crosses the IPC boundary. Electron would drop
 * custom properties from a thrown Error, so handlers return it in an envelope
 * instead (`IpcInvokeResult`). The renderer rehydrates it into `IpcError`.
 */
export interface IpcErrorPayload {
  name: 'YichuanError'
  /** ERROR_CLASSES entry (types.ts). */
  class: ErrorClass
  /** User-facing Chinese message, as written by the service. */
  message: string
  /** FUNCTIONS.md "失败时" action, used to pick the banner button. */
  action: ErrorAction
  /** Non-secret diagnostic text. */
  detail?: string
}

/** Value returned by every `IPC_INVOKE` handler. */
export type IpcInvokeResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: IpcErrorPayload }

// ---------------------------------------------------------------------------
// Whitelisted service methods
// ---------------------------------------------------------------------------

/**
 * One entry per `YichuanService` method the renderer may call. `params` is a
 * tuple (so `invoke` can be variadic and fully typed), `result` is the resolved
 * promise type of the service method.
 *
 * Nothing secret is reachable: the whitelist is exactly the read/edit surface
 * of `api.ts` minus `init` / `dispose` / `subscribe` (main-owned).
 */
export interface IpcMethodMap {
  snapshot: { params: []; result: AppSnapshot }
  settings: { params: []; result: SettingsView }
  updateSettings: { params: [patch: SettingsPatch]; result: SettingsView }

  listAccounts: { params: []; result: AccountView[] }
  listAvatars: { params: []; result: Record<string, string> }
  addAccount: { params: [label?: string]; result: AccountView[] }
  renameAccount: { params: [id: string, label: string]; result: AccountView[] }
  switchAccount: { params: [id: string]; result: AccountView[] }
  removeAccount: { params: [id: string]; result: AccountView[] }
  submitPat: { params: [pat: string, item?: PermissionItem]; result: PermissionReport }
  removePat: { params: []; result: void }
  credentialStatus: { params: []; result: CredentialStatusView }
  authorizeOnedrive: { params: []; result: OnedriveAuthResult }
  signOutOnedrive: { params: []; result: void }
  getQuota: { params: []; result: { used: number; total: number; remaining: number } | null }

  startRelayDeploy: { params: []; result: RelayDeployJob }
  relayStatus: { params: [refresh?: boolean]; result: RelaySummary }
  runSelfCheck: { params: [accountId?: string]; result: RelaySelfCheckJob }

  listObjects: { params: []; result: ObjectRecord[] }
  addRepo: { params: [request: AddRepoRequest]; result: ObjectRecord }
  addDirectory: { params: [request: import('../core/api').AddDirectoryRequest]; result: ObjectRecord }
  markObjectSeen: { params: [id: string]; result: ObjectRecord }
  addDropped: { params: [paths: string[]]; result: import('../core/api').AddDroppedResult }
  setObjectAccount: { params: [id: string, accountId: string]; result: ObjectRecord }
  setObjectTransport: { params: [id: string, transport: import('../core/types').ObjectTransport]; result: ObjectRecord }
  initLocalGit: { params: [id: string]; result: ObjectRecord }
  publishDirectory: {
    params: [id: string, request: import('../core/api').PublishDirectoryRequest]
    result: import('../core/api').PublishDirectoryResult
  }
  addDir: { params: [request: AddDirRequest]; result: ObjectRecord }
  listRemoteRepos: { params: []; result: GithubRepo[] }
  listRemoteBranches: { params: [owner: string, repo: string]; result: RemoteBranchView[] }
  refreshRemoteBranches: { params: [owner: string, repo: string]; result: RemoteBranchView[] }
  refreshRemoteRepos: { params: []; result: import('../core/types').GithubRepoCache }
  addRemoteRepo: { params: [owner: string, repo: string, localPath?: string]; result: ObjectRecord }
  batchSyncObjects: { params: [ids: string[], all: boolean]; result: import('../core/api').BatchOperationResult }
  batchPublishObjects: {
    params: [ids: string[], request: import('../core/api').BatchPublishRequest]
    result: import('../core/api').BatchOperationResult
  }
  batchCloneRepos: {
    params: [repos: import('../core/api').BatchRepoTarget[], destinationRoot: string]
    result: import('../core/api').BatchOperationResult
  }
  batchDownloadRepos: {
    params: [repos: import('../core/api').BatchRepoTarget[], destinationRoot: string, branch?: string]
    result: import('../core/api').BatchOperationResult
  }
  removeObject: { params: [id: string]; result: void }
  pruneMissingObjects: { params: []; result: import('../core/api').PruneMissingObjectsResult }
  scanWorkspace: { params: []; result: ScanCandidate[] }
  /** D104: manual refresh = deep scan of one workspace (null = 其他 existence check). */
  refreshWorkspace: { params: [root: string | null]; result: import('../core/types').WorkspaceRefreshResult }
  /** D107: the library page verifies the workspace (readdir + exists) when it opens. */
  verifyWorkspace: { params: []; result: { added: number; missing: number } }
  setWorkspace: { params: [roots: string[]]; result: void }
  probeObject: { params: [id: string]; result: ProbeResponse }
  inspectBranches: { params: [id: string]; result: BranchStatus[] }
  listObjectRemotes: { params: [id: string]; result: import('../core/types').RemoteView[] }

  createTask: { params: [request: CreateTaskRequest]; result: TaskRecord }
  pullFilesToLocal: { params: [request: { owner: string; repo: string; ref: string; destination: string }]; result: ObjectRecord }
  cloneRemote: { params: [request: CloneRequest]; result: TaskRecord }
  retryTask: { params: [id: string]; result: TaskRecord }
  cancelTask: { params: [id: string]; result: TaskRecord }
  cancelDraftTasks: { params: []; result: TaskRecord[] }
  clearCompletedTasks: { params: []; result: number }
  getTask: { params: [id: string]; result: TaskRecord | null }
  listTasks: { params: [filter?: TaskListFilter]; result: TaskRecord[] }
  refresh: { params: []; result: void }
  syncObject: {
    params: [id: string, options?: { all?: boolean; refs?: string[] }]
    result: TaskRecord[]
  }

  deleteRemoteRepo: { params: [owner: string, repo: string]; result: void }
  deleteRemoteBranch: { params: [objectId: string, ref: string]; result: void }

  runDoctor: { params: []; result: DoctorReport }
  exportLogs: { params: []; result: ExportLogsResult }
  clearAppFolder: { params: []; result: { removed: number } }

  localServiceInfo: { params: []; result: LocalServiceInfo | null }
}

export type IpcMethod = keyof IpcMethodMap
export type IpcParams<M extends IpcMethod> = IpcMethodMap[M]['params']
export type IpcResult<M extends IpcMethod> = IpcMethodMap[M]['result']

/** Runtime list used by the main-process switch and by contract tests. */
export const IPC_METHODS: readonly IpcMethod[] = [
  'snapshot',
  'settings',
  'updateSettings',
  'listAccounts',
  'listAvatars',
  'addAccount',
  'renameAccount',
  'switchAccount',
  'removeAccount',
  'submitPat',
  'removePat',
  'credentialStatus',
  'authorizeOnedrive',
  'signOutOnedrive',
  'getQuota',
  'startRelayDeploy',
  'relayStatus',
  'runSelfCheck',
  'listObjects',
  'addRepo',
  'addDirectory',
  'markObjectSeen',
  'addDropped',
  'setObjectAccount',
  'setObjectTransport',
  'initLocalGit',
  'publishDirectory',
  'addDir',
  'listRemoteRepos',
  'listRemoteBranches',
  'refreshRemoteBranches',
  'refreshRemoteRepos',
  'addRemoteRepo',
  'batchSyncObjects',
  'batchPublishObjects',
  'batchCloneRepos',
  'batchDownloadRepos',
  'removeObject',
  'pruneMissingObjects',
  'scanWorkspace',
  'refreshWorkspace',
  'verifyWorkspace',
  'setWorkspace',
  'probeObject',
  'inspectBranches',
  'listObjectRemotes',
  'createTask',
  'cloneRemote',
  'pullFilesToLocal',
  'retryTask',
  'cancelTask',
  'cancelDraftTasks',
  'clearCompletedTasks',
  'getTask',
  'listTasks',
  'refresh',
  'syncObject',
  'deleteRemoteRepo',
  'deleteRemoteBranch',
  'runDoctor',
  'exportLogs',
  'clearAppFolder',
  'localServiceInfo'
] as const

/** Native directory picker options (preload → main). */
export interface PickDirectoryOptions {
  title?: string
  defaultPath?: string
}

// ---------------------------------------------------------------------------
// The `window.yichuan` bridge
// ---------------------------------------------------------------------------

/**
 * The only API the renderer can touch. `invoke` maps 1:1 onto the whitelist
 * above; errors come back as envelopes so class/action survive the IPC hop.
 */
export interface YichuanBridge {
  invoke<M extends IpcMethod>(
    method: M,
    ...params: IpcParams<M>
  ): Promise<IpcInvokeResult<IpcResult<M>>>
  /** Subscribe to service + navigate events; returns the unsubscribe function. */
  onEvent(listener: (event: RendererEvent) => void): () => void
  /** Open an http(s) url in the system browser. */
  openExternal(url: string): Promise<void>
  /** Open a local path with the OS default handler (folder → Explorer). */
  openPath(path: string): Promise<void>
  /** Open a terminal whose working directory is path. */
  openTerminal(path: string): Promise<void>
  /** Absolute path of a dragged File; empty string when Electron cannot resolve it. */
  pathForFile(file: File): string
  /** File manager / terminal display names for this OS. */
  platform(): Promise<{ os: 'win32' | 'darwin' | 'linux'; fileManagerLabel: string; terminalLabel: string }>
  /** Native folder picker; null when the user cancels. */
  pickDirectory(options?: PickDirectoryOptions): Promise<string | null>
}

declare global {
  interface Window {
    yichuan: YichuanBridge
  }
}
