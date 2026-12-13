/**
 * Main-process IPC handlers (BUILD.md §2 / IMPLEMENTATION.md §7).
 *
 * Two rules:
 *  1. **Whitelist only.** `IPC_INVOKE` accepts the method names listed in
 *     `shared/ipc.ts` (`IPC_METHODS`); anything else is rejected. The renderer
 *     cannot reach `init` / `dispose` / `subscribe` or any secret material.
 *  2. **Structured errors.** Errors travel as
 *     `{ ok:false, error:{ name:'YichuanError', class, message, action } }`
 *     because Electron would otherwise flatten a thrown Error to its message,
 *     losing the class + action the GUI needs to pick the right banner button.
 */

import { existsSync } from 'node:fs'
import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { openInFileManager, openInTerminal, platformInfo } from './platform'
import type {
  YichuanService,
  AddDirRequest,
  AddDirectoryRequest,
  AddRepoRequest,
  CloneRequest,
  PublishDirectoryRequest,
  TaskListFilter
} from '../core/api'
import { YichuanError, isYichuanError, toYichuanError } from '../core/errors'
import type {
  ObjectTransport, CreateTaskRequest, PermissionItem, ServiceEvent, SettingsPatch } from '../core/types'
import {
  IPC_EVENT,
  IPC_INVOKE,
  IPC_METHODS,
  IPC_NAVIGATE,
  IPC_OPEN_EXTERNAL,
  IPC_OPEN_PATH,
  IPC_OPEN_TERMINAL,
  IPC_PLATFORM,
  IPC_PICK_DIRECTORY,
  type IpcErrorPayload,
  type IpcInvokeResult,
  type IpcMethod,
  type NavigateTarget,
  type PickDirectoryOptions
} from '../shared/ipc'

export interface RegisterIpcOptions {
  service: YichuanService
  /**
   * Getter rather than the instance: the window is created after the service,
   * and events must never be sent to a window that has been destroyed.
   */
  getWindow: () => BrowserWindow | null
  /** Optional hook so the main process can log rejected/unknown IPC calls. */
  onProtocolError?: ((message: string) => void) | undefined
  /** Native dialog lifecycle, for diagnosing shell-level crashes. */
  onDialogEvent?: ((phase: 'open' | 'close' | 'error', detail?: string) => void) | undefined
}

export interface IpcRegistration {
  /** Remove every handler and unsubscribe from the service. */
  dispose(): void
  /** Push a navigate request (tray menu / notification → renderer). */
  navigate(target: NavigateTarget): void
}

function toErrorPayload(error: unknown): IpcErrorPayload {
  const yichuan = isYichuanError(error) ? error : toYichuanError(error)
  return {
    name: 'YichuanError',
    class: yichuan.errorClass,
    message: yichuan.message || '发生未知错误。',
    action: yichuan.action,
    ...(yichuan.detail ? { detail: yichuan.detail } : {})
  }
}

function isMethod(value: unknown): value is IpcMethod {
  return typeof value === 'string' && (IPC_METHODS as readonly string[]).includes(value)
}

/** Call one whitelisted service method with the positional argument array. */
async function dispatch(service: YichuanService, method: unknown, args: unknown[]): Promise<unknown> {
  if (!isMethod(method)) {
    throw new YichuanError('invalid_request', `未知的 IPC 方法：${String(method)}`)
  }
  switch (method) {
    case 'snapshot':
      return service.snapshot()
    case 'settings':
      return service.settings()
    case 'updateSettings':
      return service.updateSettings(args[0] as SettingsPatch)
    case 'listAvatars':
      return service.listAvatars()
    case 'listAccounts':
      return service.listAccounts()
    case 'addAccount':
      return service.addAccount(args[0] as string | undefined)
    case 'renameAccount':
      return service.renameAccount(args[0] as string, args[1] as string)
    case 'switchAccount':
      return service.switchAccount(args[0] as string)
    case 'removeAccount':
      return service.removeAccount(args[0] as string)
    case 'submitPat':
      return service.submitPat(args[0] as string, args[1] as PermissionItem | undefined)
    case 'removePat':
      return service.removePat()
    case 'credentialStatus':
      return service.credentialStatus()
    case 'authorizeOnedrive':
      return service.authorizeOnedrive()
    case 'signOutOnedrive':
      return service.signOutOnedrive()
    case 'getQuota':
      return service.getQuota()
    case 'startRelayDeploy':
      return service.startRelayDeploy()
    case 'relayStatus':
      return service.relayStatus(args[0] as boolean | undefined)
    case 'runSelfCheck':
      return service.runSelfCheck(args[0] as string | undefined)
    case 'listObjects':
      return service.listObjects()
    case 'addRepo':
      return service.addRepo(args[0] as AddRepoRequest)
    case 'setObjectAccount':
      return service.setObjectAccount(args[0] as string, args[1] as string)
    case 'setObjectTransport':
      return service.setObjectTransport(args[0] as string, args[1] as ObjectTransport)
    case 'addDropped':
      return service.addDropped(args[0] as string[])
    case 'addDirectory':
      return service.addDirectory(args[0] as AddDirectoryRequest)
    case 'markObjectSeen':
      return service.markObjectSeen(args[0] as string)
    case 'initLocalGit':
      return service.initLocalGit(args[0] as string)
    case 'publishDirectory':
      return service.publishDirectory(args[0] as string, args[1] as PublishDirectoryRequest)
    case 'addDir':
      return service.addDir(args[0] as AddDirRequest)
    case 'listRemoteBranches':
      return service.listRemoteBranches(args[0] as string, args[1] as string)
    case 'refreshRemoteBranches':
      return service.refreshRemoteBranches(args[0] as string, args[1] as string)
    case 'listRemoteRepos':
      return service.listRemoteRepos()
    case 'refreshRemoteRepos':
      return service.refreshRemoteRepos()
    case 'addRemoteRepo':
      return service.addRemoteRepo(args[0] as string, args[1] as string, args[2] as string | undefined)
    case 'batchSyncObjects':
      return service.batchSyncObjects(args[0] as string[], args[1] as boolean)
    case 'batchPublishObjects':
      return service.batchPublishObjects(
        args[0] as string[],
        args[1] as import('../core/api').BatchPublishRequest
      )
    case 'batchCloneRepos':
      return service.batchCloneRepos(
        args[0] as import('../core/api').BatchRepoTarget[],
        args[1] as string
      )
    case 'batchDownloadRepos':
      return service.batchDownloadRepos(
        args[0] as import('../core/api').BatchRepoTarget[],
        args[1] as string,
        args[2] as string | undefined
      )
    case 'removeObject':
      return service.removeObject(args[0] as string)
    case 'pruneMissingObjects':
      return service.pruneMissingObjects()
    case 'scanWorkspace':
      return service.scanWorkspace()
    case 'refreshWorkspace':
      return service.refreshWorkspace((args[0] as string | null | undefined) ?? null)
    case 'verifyWorkspace':
      return service.scanWorkspaceLightly()
    case 'setWorkspace':
      return service.setWorkspace(args[0] as string[])
    case 'probeObject':
      return service.probeObject(args[0] as string)
    case 'inspectBranches':
      return service.inspectBranches(args[0] as string)
    case 'listObjectRemotes':
      return service.listObjectRemotes(args[0] as string)
    case 'createTask':
      return service.createTask(args[0] as CreateTaskRequest)
    case 'pullFilesToLocal':
      return service.pullFilesToLocal(args[0] as { owner: string; repo: string; ref: string; destination: string })
    case 'cloneRemote':
      return service.cloneRemote(args[0] as CloneRequest)
    case 'retryTask':
      return service.retryTask(args[0] as string)
    case 'cancelTask':
      return service.cancelTask(args[0] as string)
    case 'cancelDraftTasks':
      return service.cancelDraftTasks()
    case 'clearCompletedTasks':
      return service.clearCompletedTasks()
    case 'getTask':
      return service.getTask(args[0] as string)
    case 'listTasks':
      return service.listTasks(args[0] as TaskListFilter | undefined)
    case 'refresh':
      return service.refresh()
    case 'syncObject':
      return service.syncObject(
        args[0] as string,
        args[1] as { all?: boolean; refs?: string[] } | undefined
      )
    case 'deleteRemoteRepo':
      return service.deleteRemoteRepo(args[0] as string, args[1] as string)
    case 'deleteRemoteBranch':
      return service.deleteRemoteBranch(args[0] as string, args[1] as string)
    case 'runDoctor':
      return service.runDoctor()
    case 'exportLogs':
      return service.exportLogs()
    case 'clearAppFolder':
      return service.clearAppFolder()
    case 'localServiceInfo':
      return service.localServiceInfo()
    default: {
      // Exhaustiveness: adding a method to the map without handling it here is
      // a compile error, not a runtime hole.
      const exhaustive: never = method
      throw new YichuanError('invalid_request', `未实现的 IPC 方法：${String(exhaustive)}`)
    }
  }
}

export function registerIpc(options: RegisterIpcOptions): IpcRegistration {
  const { service, getWindow } = options
  /**
   * Native directory pickers must never overlap. Electron 45 + Windows 11 has
   * a shell-level crash (explorerframe.dll_unloaded) when a picker is dismissed
   * while its parent window is being hidden/closed, so this handler is
   * deliberately synchronous and re-entrancy-guarded: the UI thread is blocked
   * while the shell dialog is alive, and a second request is rejected.
   */
  let directoryPickerOpen = false

  const send = (channel: string, payload: unknown): void => {
    const window = getWindow()
    if (!window || window.isDestroyed()) return
    if (window.webContents.isDestroyed()) return
    window.webContents.send(channel, payload)
  }

  ipcMain.handle(
    IPC_INVOKE,
    async (_event, method: unknown, params: unknown): Promise<IpcInvokeResult> => {
      const args = Array.isArray(params) ? params : []
      try {
        return { ok: true, value: await dispatch(service, method, args) }
      } catch (error) {
        const payload = toErrorPayload(error)
        options.onProtocolError?.(`ipc ${String(method)} failed: ${payload.class}: ${payload.message}`)
        return { ok: false, error: payload }
      }
    }
  )

  ipcMain.handle(IPC_OPEN_EXTERNAL, async (_event, url: unknown): Promise<void> => {
    const target = typeof url === 'string' ? url : ''
    let parsed: URL
    try {
      parsed = new URL(target)
    } catch {
      throw new Error('只允许打开 http/https 链接。')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('只允许打开 http/https 链接。')
    }
    await shell.openExternal(target)
  })

  ipcMain.handle(IPC_OPEN_PATH, async (_event, raw: unknown): Promise<void> => {
    const target = typeof raw === 'string' ? raw : ''
    if (target.length === 0) return
    await openInFileManager(target)
  })

    ipcMain.handle(IPC_OPEN_TERMINAL, async (_event, raw: unknown): Promise<void> => {
      const target = typeof raw === 'string' ? raw : ''
      if (target.length === 0) return
      openInTerminal(target)
    })

    ipcMain.handle(IPC_PLATFORM, async (): Promise<unknown> => platformInfo())

    ipcMain.handle(IPC_PICK_DIRECTORY, async (_event, raw: unknown): Promise<string | null> => {
    if (directoryPickerOpen) {
      throw new YichuanError('invalid_request', '目录选择窗口已打开，请先完成或取消它。', {
        detail: 'directory picker already open'
      })
    }
    const pick = (raw ?? {}) as PickDirectoryOptions
    const defaultPath =
      typeof pick.defaultPath === 'string' && pick.defaultPath.length > 0 && existsSync(pick.defaultPath)
        ? pick.defaultPath
        : undefined
    const dialogOptions = {
      // `createDirectory` is macOS-only; keep the Windows picker as plain as
      // possible (the shell's extra affordances are where the native crashes
      // were observed).
      properties: ['openDirectory'] as Array<'openDirectory'>,
      ...(pick.title ? { title: pick.title } : {}),
      ...(defaultPath ? { defaultPath } : {})
    }
    const window = getWindow()
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore()
      if (!window.isVisible()) window.show()
      window.focus()
    }
    directoryPickerOpen = true
    options.onDialogEvent?.('open', pick.title ?? 'directory')
    try {
      // Sync API: the dialog runs on the UI thread, so the window cannot be
      // hidden/destroyed underneath it (the async variant posts to a dialog
      // thread and could outlive the parent HWND).
      const result =
        window && !window.isDestroyed()
          ? dialog.showOpenDialogSync(window, dialogOptions)
          : dialog.showOpenDialogSync(dialogOptions)
      return result?.[0] ?? null
    } catch (error) {
      options.onDialogEvent?.('error', error instanceof Error ? error.message : String(error))
      throw error
    } finally {
      directoryPickerOpen = false
      options.onDialogEvent?.('close', pick.title ?? 'directory')
    }
  })

  const unsubscribe = service.subscribe((event: ServiceEvent) => {
    send(IPC_EVENT, event)
  })

  return {
    dispose(): void {
      unsubscribe()
      ipcMain.removeHandler(IPC_INVOKE)
      ipcMain.removeHandler(IPC_OPEN_EXTERNAL)
      ipcMain.removeHandler(IPC_PICK_DIRECTORY)
    },
    navigate(target: NavigateTarget): void {
      send(IPC_NAVIGATE, target)
    }
  }
}
