/**
 * Tray icon + menu (GUI.md §9).
 *
 *  显示主窗口
 *  任务中心（N）
 *  ────────
 *  退出
 *
 * Left click shows the window. Closing the window hides it here (D25), so this
 * menu is the only way back apart from launching Bighub again (second-instance).
 */

import { Menu, Tray, nativeImage } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'

export interface CreateTrayOptions {
  iconPath: string
  onShow: () => void
  onTaskCenter: () => void
  onQuit: () => void
}

export interface AppTray {
  tray: Tray
  /** Update the "任务中心（N）" count (N = active tasks, hidden when 0). */
  updateTaskCount(count: number): void
  destroy(): void
}

export function createTray(options: CreateTrayOptions): AppTray {
  const image = nativeImage.createFromPath(options.iconPath)
  const tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image)
  tray.setToolTip('Bighub')

  let taskCount = 0

  const buildMenu = (): Menu =>
    Menu.buildFromTemplate([
      {
        label: '显示主窗口',
        click: () => options.onShow()
      },
      {
        label: taskCount > 0 ? `任务中心（${taskCount}）` : '任务中心',
        click: () => options.onTaskCenter()
      },
      { type: 'separator' },
      {
        label: '退出',
        click: () => options.onQuit()
      }
    ] satisfies MenuItemConstructorOptions[])

  tray.setContextMenu(buildMenu())
  tray.on('click', () => options.onShow())

  return {
    tray,
    updateTaskCount(count: number): void {
      const next = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
      if (next === taskCount) return
      taskCount = next
      tray.setContextMenu(buildMenu())
      tray.setToolTip(taskCount > 0 ? `Bighub · ${taskCount} 个任务进行中` : 'Bighub')
    },
    destroy(): void {
      if (!tray.isDestroyed()) tray.destroy()
    }
  }
}
