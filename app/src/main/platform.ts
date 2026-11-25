/**
 * OS integration for the library context menu (D69).
 *
 * Two facts the menu needs and only the main process can answer:
 *  - which file manager / terminal the user actually has, so the menu says
 *    "在 资源管理器 中打开" instead of inventing a name;
 *  - how to launch that terminal, which differs per platform.
 */

import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import * as path from 'node:path'
import { shell } from 'electron'

/**
 * Explorer / Files only ever offer these verbs on folders that exist, so a
 * missing directory turns into a Windows error dialog (0x8007010b). Refuse up
 * front and let the caller show a readable message instead.
 */
function assertDirectory(target: string): string {
  const dir = target.length > 0 ? target : process.cwd()
  if (!existsSync(dir)) {
    throw new Error(`目录不存在：${dir}`)
  }
  return dir
}

export interface PlatformInfo {
  os: 'win32' | 'darwin' | 'linux'
  /** Name shown in the menu: 资源管理器 / 访达 / 文件管理器. */
  fileManagerLabel: string
  /** Name shown in the menu: 终端 / 命令行 / 终端. */
  terminalLabel: string
}

type Platform = PlatformInfo['os']

function currentPlatform(): Platform {
  if (process.platform === 'win32') return 'win32'
  if (process.platform === 'darwin') return 'darwin'
  return 'linux'
}

/**
 * Windows Terminal is an app-execution alias under `…\Microsoft\WindowsApps`.
 * `existsSync` cannot see those reparse points (stat fails, readdir works), so
 * the directory is listed instead of stat'ed.
 */
function dirHas(dir: string, name: string): boolean {
  try {
    const wanted = name.toLowerCase()
    return readdirSync(dir).some((entry) => entry.toLowerCase() === wanted)
  } catch {
    return false
  }
}

function hasWindowsTerminal(): boolean {
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData && dirHas(path.join(localAppData, 'Microsoft', 'WindowsApps'), 'wt.exe')) return true
  const pathParts = (process.env.PATH ?? '').split(';')
  return pathParts.some((dir) => dir.length > 0 && dirHas(dir, 'wt.exe'))
}

let cached: PlatformInfo | null = null

export function platformInfo(): PlatformInfo {
  if (cached) return cached
  const os = currentPlatform()
  if (os === 'win32') {
    const modern = hasWindowsTerminal()
    cached = { os, fileManagerLabel: '资源管理器', terminalLabel: modern ? '终端' : '命令行' }
  } else if (os === 'darwin') {
    cached = { os, fileManagerLabel: '访达', terminalLabel: '终端' }
  } else {
    cached = { os, fileManagerLabel: '文件管理器', terminalLabel: '终端' }
  }
  return cached
}

/** Open a local folder in the OS file manager. */
export async function openInFileManager(target: string): Promise<void> {
  const dir = assertDirectory(target)
  await shell.openPath(dir)
}

function detached(command: string, args: string[]): void {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref()
}

/**
 * Open a terminal whose working directory is `target`.
 *
 * Windows prefers Windows Terminal (`wt -d`), falls back to a plain cmd window.
 * macOS uses Terminal.app; Linux tries the usual emulator names in order.
 */
export function openInTerminal(target: string): void {
  const dir = assertDirectory(target)
  const info = platformInfo()
  if (info.os === 'win32') {
    if (info.terminalLabel === '终端') {
      // wt.exe is an execution alias; `start` resolves it through the shell.
      detached('cmd.exe', ['/c', 'start', '', 'wt.exe', '-d', dir])
      return
    }
    detached('cmd.exe', ['/c', 'start', '', 'cmd.exe', '/K', 'cd', '/d', dir])
    return
  }
  if (info.os === 'darwin') {
    detached('open', ['-a', 'Terminal', dir])
    return
  }
  const candidates: Array<[string, string[]]> = [
    ['x-terminal-emulator', ['--working-directory', dir]],
    ['gnome-terminal', ['--working-directory', dir]],
    ['konsole', ['--workdir', dir]],
    ['xfce4-terminal', ['--working-directory', dir]],
    ['xterm', ['-cd', dir]]
  ]
  for (const [command, args] of candidates) {
    try {
      detached(command, args)
      return
    } catch {
      // try the next one
    }
  }
  void shell.openPath(dir)
}
