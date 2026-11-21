/**
 * The one application window (GUI.md §1, D25).
 *
 * Closing the window means "minimize to tray": the close event is intercepted
 * and the window is hidden while the service keeps running. Only a real quit
 * (tray → 退出 / app.quit) is allowed through, which is what `isQuitting`
 * reports. `startHidden` is reserved for `--minimized` (D26: `kg` launches the
 * APP without stealing focus).
 */

import { BrowserWindow, shell } from 'electron'
import * as path from 'node:path'

export interface CreateWindowOptions {
  preloadPath: string
  /** electron-vite dev server url (`ELECTRON_RENDERER_URL`), absent in prod. */
  devServerUrl?: string | undefined
  /** Called from `close`: return true only when the app is really quitting. */
  isQuitting?: (() => boolean) | undefined
  /** Skip the initial `ready-to-show` reveal (`--minimized`, D26). */
  startHidden?: boolean | undefined
  /** Window icon (resources/icon.png), used by the taskbar in dev. */
  iconPath?: string | undefined
}

export function createMainWindow(options: CreateWindowOptions): BrowserWindow {
  const { preloadPath, devServerUrl, isQuitting, startHidden, iconPath } = options

  const window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 940,
    minHeight: 620,
    title: 'Bighub',
    show: false,
    backgroundColor: '#f6f7f9',
    ...(iconPath ? { icon: iconPath } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  window.once('ready-to-show', () => {
    if (!startHidden) window.show()
  })

  // Close = hide (D25). Interception lives here so any caller gets the same
  // behaviour; the quit decision is owned by main/index.ts.
  window.on('close', (event) => {
    if (isQuitting?.()) return
    event.preventDefault()
    window.hide()
  })

  // Never let the renderer navigate away from the bundle, and open external
  // links in the system browser instead of an Electron window.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    const current = window.webContents.getURL()
    if (url !== current) {
      event.preventDefault()
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    }
  })

  if (devServerUrl) {
    void window.loadURL(devServerUrl)
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  return window
}

/** Restore + focus the main window (tray click, second instance). */
export function showMainWindow(window: BrowserWindow | null): void {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  if (!window.isVisible()) window.show()
  window.focus()
}
