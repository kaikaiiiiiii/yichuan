/**
 * Preload: the contextBridge facade (BUILD.md §2, IMPLEMENTATION.md §7).
 *
 * Runs with contextIsolation on and exposes exactly one object — `window.bighub`.
 * No `node:` module, no ipcRenderer handle, no path is handed to the renderer;
 * every call goes through a channel that the main process validates against the
 * `IPC_METHODS` whitelist.
 */

import { contextBridge, ipcRenderer } from 'electron'
import {
  IPC_EVENT,
  IPC_INVOKE,
  IPC_NAVIGATE,
  IPC_OPEN_EXTERNAL,
  IPC_PICK_DIRECTORY
} from '../shared/ipc'
import type {
  BighubBridge,
  IpcInvokeResult,
  IpcMethod,
  NavigateTarget,
  PickDirectoryOptions,
  RendererEvent
} from '../shared/ipc'

const bridge: BighubBridge = {
  // The variadic signature is what makes `invoke('createTask', request)` typed;
  // the implementation collapses the tuple into one array for IPC.
  invoke: ((method: IpcMethod, ...params: unknown[]) =>
    ipcRenderer.invoke(IPC_INVOKE, method, params)) as BighubBridge['invoke'],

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

  pickDirectory(options?: PickDirectoryOptions): Promise<string | null> {
    return ipcRenderer.invoke(IPC_PICK_DIRECTORY, options) as Promise<string | null>
  }
}

contextBridge.exposeInMainWorld('bighub', bridge)

// `IpcInvokeResult` is referenced here so the type stays public in declarations
// even though preload callers only see it through `BighubBridge`.
export type { IpcInvokeResult }
