/**
 * Preload: the contextBridge facade (BUILD.md §2, IMPLEMENTATION.md §7).
 *
 * Runs with contextIsolation on and exposes exactly one object — `window.yichuan`.
 * No `node:` module, no ipcRenderer handle, no path is handed to the renderer;
 * every call goes through a channel that the main process validates against the
 * `IPC_METHODS` whitelist.
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  IPC_EVENT,
  IPC_INVOKE,
  IPC_NAVIGATE,
  IPC_OPEN_EXTERNAL,
  IPC_OPEN_PATH,
  IPC_OPEN_TERMINAL,
  IPC_PLATFORM,
  IPC_PICK_DIRECTORY
} from '../shared/ipc'
import type {
  YichuanBridge,
  IpcInvokeResult,
  IpcMethod,
  NavigateTarget,
  PickDirectoryOptions,
  RendererEvent
} from '../shared/ipc'

const bridge: YichuanBridge = {
  // The variadic signature is what makes `invoke('createTask', request)` typed;
  // the implementation collapses the tuple into one array for IPC.
  invoke: ((method: IpcMethod, ...params: unknown[]) =>
    ipcRenderer.invoke(IPC_INVOKE, method, params)) as YichuanBridge['invoke'],

  onEvent(listener: (event: RendererEvent) => void): () => void {
    const onServiceEvent = (_event: unknown, payload: RendererEvent): void => {
      listener(payload)
    }
    const onNavigate = (_event: unknown, target: NavigateTarget): void => {
      listener({ type: 'navigate', target })
    }
    ipcRenderer.on(IPC_EVENT, onServiceEvent)
    ipcRenderer.on(IPC_NAVIGATE, onNavigate)
    return () => {
      ipcRenderer.removeListener(IPC_EVENT, onServiceEvent)
      ipcRenderer.removeListener(IPC_NAVIGATE, onNavigate)
    }
  },

  openExternal(url: string): Promise<void> {
    return ipcRenderer.invoke(IPC_OPEN_EXTERNAL, url) as Promise<void>
  },

  openPath(path: string): Promise<void> {
    return ipcRenderer.invoke(IPC_OPEN_PATH, path) as Promise<void>
  },

  openTerminal(path: string): Promise<void> {
    return ipcRenderer.invoke(IPC_OPEN_TERMINAL, path) as Promise<void>
  },

  /** Absolute path of a drag-and-dropped File (Electron 32+ removed File.path). */
  pathForFile(file: File): string {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },

  platform(): Promise<{ os: 'win32' | 'darwin' | 'linux'; fileManagerLabel: string; terminalLabel: string }> {
    return ipcRenderer.invoke(IPC_PLATFORM) as Promise<{
      os: 'win32' | 'darwin' | 'linux'
      fileManagerLabel: string
      terminalLabel: string
    }>
  },

  pickDirectory(options?: PickDirectoryOptions): Promise<string | null> {
    return ipcRenderer.invoke(IPC_PICK_DIRECTORY, options) as Promise<string | null>
  }
}

contextBridge.exposeInMainWorld('yichuan', bridge)

// `IpcInvokeResult` is referenced here so the type stays public in declarations
// even though preload callers only see it through `YichuanBridge`.
export type { IpcInvokeResult }
