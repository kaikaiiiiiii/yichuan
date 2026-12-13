/**
 * Electron main entry (BUILD.md §2 / M0–M1, IMPLEMENTATION.md §5).
 *
 * Startup order:
 *   single-instance lock → paths/logger/clock/runner/safeStorage →
 *   createYichuanService + init (config/index/tasks + loopback HTTP) →
 *   IPC handlers → window → tray → notifier → event wiring.
 *
 * Lifecycle rules:
 *  - closing the window hides it (D25); the service keeps running,
 *  - `--minimized` starts hidden without stealing focus (D26, for `yic`),
 *  - quitting with unfinished tasks asks for confirmation (GUI.md §9) — the
 *    wording makes clear the task keeps running on GitHub and will be
 *    reconciled on the next start (D22),
 *  - `window-all-closed` does not quit: the app lives in the tray.
 */

import { app, dialog, net, shell, BrowserWindow } from 'electron'
import * as path from 'node:path'
import type { YichuanService } from '../core/api'
import type { FetchLike, Logger } from '../core/ports'
import type { ServiceEvent, TaskRecord, TaskState } from '../core/types'
import { createYichuanService } from '../core/services/yichuanService'
import { createClock } from '../core/util/clock'
import { createCommandRunner } from '../core/util/exec'
import { createLogger } from '../core/util/logger'
import { registerIpc, type IpcRegistration } from './ipc'
import { createNotifier, type AppNotifier } from './notifier'
import { createProxyApplier } from './proxy'
import {
  createAppPaths,
  ensureAppDirs,
  resolveDataDir,
  type MainAppPaths
} from './paths'
import { createSafeStorageBackend } from './safeStorageBackend'
import { createTray, type AppTray } from './tray'
import { createMainWindow, showMainWindow } from './window'

const TERMINAL_STATES: readonly TaskState[] = ['done', 'failed', 'invalid', 'skipped', 'cancelled']
const MINIMIZED_FLAG = '--minimized'

// D90: default data lives in `%APPDATA%/Yichuan`; a user-created program
// `data/` directory opts into portable mode. Resolve before Electron touches
// `userData` so the Chromium profile sits in the same data directory.
const resolvedDataDir = resolveDataDir(app)
app.setPath('userData', path.join(resolvedDataDir, 'runtime'))

let mainWindow: BrowserWindow | null = null
let appTray: AppTray | null = null
let ipcRegistration: IpcRegistration | null = null
let notifier: AppNotifier | null = null
let service: YichuanService | null = null
let appLogger: Logger | null = null
let fatalDialogShown = false
let quitting = false
let trayCountTimer: NodeJS.Timeout | null = null

function activeTasks(tasks: TaskRecord[]): TaskRecord[] {
  return tasks.filter((task) => !TERMINAL_STATES.includes(task.state))
}

/**
 * Last-resort diagnostics. A JS error must never take the window down silently:
 * log it (exportable via 设置 → 诊断 → 导出日志) and, for uncaught exceptions,
 * show one dialog. Native browser-process crashes cannot be caught here; those
 * are surfaced by `child-process-gone` when the OS lets us see them.
 */
function logFatal(kind: 'uncaughtException' | 'unhandledRejection', error: unknown): void {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  const stack = error instanceof Error ? error.stack?.slice(0, 4000) : undefined
  appLogger?.error('app', kind, { message, stack })
  if (appLogger === null) console.error(`[yichuan] ${kind}: ${message}`)
}

process.on('unhandledRejection', (reason: unknown) => {
  logFatal('unhandledRejection', reason)
})

process.on('uncaughtException', (error: Error) => {
  logFatal('uncaughtException', error)
  if (app.isReady() && !fatalDialogShown && !quitting) {
    fatalDialogShown = true
    dialog.showErrorBox(
      'Yichuan 内部错误',
      `${error.message}\n\n已写入日志。可在 设置 → 诊断 → 导出日志 中获取详细信息。`
    )
  }
})

app.on('child-process-gone', (_event, details) => {
  appLogger?.error('app', 'child-process-gone', {
    type: details.type,
    reason: details.reason,
    exitCode: details.exitCode
  })
})

/** Refresh the tray "任务中心（N）" label; debounced because events are chatty. */
function scheduleTrayCountRefresh(): void {
  if (!service) return
  if (trayCountTimer !== null) clearTimeout(trayCountTimer)
  trayCountTimer = setTimeout(() => {
    trayCountTimer = null
    if (!service) return
    void service
      .snapshot()
      .then((snapshot) => appTray?.updateTaskCount(activeTasks(snapshot.tasks).length))
      .catch(() => undefined)
  }, 250)
}

/** Quit path shared by the tray menu and `before-quit` (GUI.md §9). */
async function requestQuit(): Promise<void> {
  if (quitting) return
  const currentService = service
  const window = mainWindow

  if (currentService) {
    const snapshot = await currentService.snapshot().catch(() => null)
    const running = snapshot ? activeTasks(snapshot.tasks) : []
    if (running.length > 0) {
      const options = {
        type: 'warning' as const,
        buttons: ['仍然退出', '返回'],
        defaultId: 1,
        cancelId: 1,
        title: '退出 Yichuan',
        message: `还有 ${running.length} 个任务在进行中`,
        detail:
          '任务会继续在 GitHub 上执行，但本机将不再跟踪它，下次启动时会自动对账。'
      }
      const result = window && !window.isDestroyed()
        ? await dialog.showMessageBox(window, options)
        : await dialog.showMessageBox(options)
      if (result.response !== 0) return
    }
  }

  quitting = true
  try {
    if (trayCountTimer !== null) {
      clearTimeout(trayCountTimer)
      trayCountTimer = null
    }
    ipcRegistration?.dispose()
    ipcRegistration = null
    notifier?.dispose()
    notifier = null
    if (currentService) await currentService.dispose()
    service = null
  } catch {
    // A failed dispose must not trap the user in a zombie process.
  } finally {
    appTray?.destroy()
    appTray = null
    app.quit()
  }
}

async function bootstrap(): Promise<void> {
  app.setAppUserModelId('app.yichuan.desktop')

  const paths: MainAppPaths = createAppPaths(app)
  ensureAppDirs(paths)

  const clock = createClock()
  const logger = createLogger({
    file: paths.logFile,
    clock,
    mirrorToConsole: !app.isPackaged
  })
  appLogger = logger
  logger.info('app', 'Yichuan 启动', {
    version: app.getVersion(),
    packaged: app.isPackaged,
    dataDir: paths.dataDir
  })

  const runner = createCommandRunner()
  const secretBackend = createSafeStorageBackend()
  // D109: API clients use Chromium's network stack so the session proxy
  // (system/PAC or manual) applies; git keeps its own separate routes.
  const apiFetch: FetchLike = (input, init) =>
    net.fetch(input as Parameters<typeof net.fetch>[0], init as Parameters<typeof net.fetch>[1])

  const currentService = await createYichuanService({
    paths,
    clock,
    logger,
    runner,
    secretBackend,
    openExternal: { open: (url: string) => shell.openExternal(url) },
    appVersion: app.getVersion(),
    fetch: apiFetch,
    applyProxy: createProxyApplier()
  })
  service = currentService
  const identity = await currentService.init()
  logger.info('app', '服务已就绪', { httpUrl: identity.httpUrl })

  ipcRegistration = registerIpc({
    service: currentService,
    getWindow: () => mainWindow,
    onProtocolError: (message) => logger.warn('ipc', message),
    onDialogEvent: (phase, detail) => logger.info('dialog', phase, { detail: detail ?? null })
  })

  const preloadPath = path.join(__dirname, '../preload/index.js')
  mainWindow = createMainWindow({
    preloadPath,
    devServerUrl: process.env.ELECTRON_RENDERER_URL,
    isQuitting: () => quitting,
    startHidden: process.argv.includes(MINIMIZED_FLAG),
    iconPath: path.join(app.getAppPath(), 'resources', 'icon.png')
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    logger.error('app', 'render-process-gone', { reason: details.reason, exitCode: details.exitCode })
  })
  mainWindow.on('unresponsive', () => {
    logger.warn('app', 'main window unresponsive')
  })

  appTray = createTray({
    iconPath: path.join(app.getAppPath(), 'resources', 'tray.png'),
    onShow: () => showMainWindow(mainWindow),
    onTaskCenter: () => {
      showMainWindow(mainWindow)
      ipcRegistration?.navigate('task-center')
    },
    onQuit: () => {
      void requestQuit()
    }
  })

  notifier = createNotifier({
    subscribe: (listener: (event: ServiceEvent) => void) => currentService.subscribe(listener),
    isEnabled: async () => {
      const snapshot = await currentService.snapshot().catch(() => null)
      return snapshot?.notifications.enabled ?? true
    },
    onClick: () => {
      showMainWindow(mainWindow)
      ipcRegistration?.navigate('task-center')
    }
  })

  // Keep the tray count honest without one snapshot per event.
  currentService.subscribe(() => scheduleTrayCountRefresh())
  scheduleTrayCountRefresh()

  // Show the window once everything is wired (unless `--minimized`).
  if (!process.argv.includes(MINIMIZED_FLAG)) showMainWindow(mainWindow)
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  // Another Yichuan already owns the port / credentials (DESIGN §2.1).
  app.quit()
} else {
  app.on('second-instance', () => {
    showMainWindow(mainWindow)
  })

  app.on('window-all-closed', () => {
    // Stay resident in the tray: the service must keep reconciling (D25).
  })

  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    void requestQuit()
  })

  app.on('activate', () => {
    showMainWindow(mainWindow)
  })

  void app
    .whenReady()
    .then(bootstrap)
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      try {
        dialog.showErrorBox('Yichuan 启动失败', message)
      } finally {
        quitting = true
        app.quit()
      }
    })
}
