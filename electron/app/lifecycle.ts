/** 应用生命周期与窗口管理（对应规格 §3.3 app/lifecycle.rs）。 */
import { app, BrowserWindow, ipcMain, Menu, shell } from 'electron'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import type { AppState } from './state'
import type { CommandRegistry } from '../ipc/registry'
import type { AppEvent } from '../shared/events'
import { newEventId } from '../logging/setup'
import {
  createWindowControls,
  WINDOW_CONTROL_CHANNEL,
  WINDOW_MAXIMIZED_CHANNEL,
  WINDOW_MAXIMIZED_CHANGED,
  type WindowControlAction
} from './window-controls'

export const IPC_INVOKE = 'app:invoke'
export const IPC_EVENT = 'app:event'

export interface Lifecycle {
  window: BrowserWindow
  emit: <T>(name: string, data: T, instanceId?: string) => AppEvent<T>
  dispose: () => void
}

export function createLifecycle(state: AppState, registry: CommandRegistry): Lifecycle {
  // __dirname 为 <root>/dist-electron/app（编译输出），需回到项目根
  const rendererIndex = join(__dirname, '..', '..', 'dist', 'index.html')
  const devUrl = process.env.PROXY_MANAGER_DEV_URL ?? 'http://127.0.0.1:5173'

  // 隐藏默认菜单栏（File / Edit / View / Window / Help），改用渲染层自绘标题栏
  Menu.setApplicationMenu(null)

  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1000,
    minHeight: 640,
    frame: false,
    // 注意：不能用 show:false + ready-to-show 再显示。
    // Windows 上隐藏创建的窗口后显示会导致输入法上下文（TSF）初始化失败，
    // 真实键盘/中文输入法无法输入（Chromium 已知问题）。backgroundColor 已设置，直接显示不会白屏。
    backgroundColor: '#101218',
    title: 'Proxy Manager V2.0',
    webPreferences: {
      preload: join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })

  window.once('ready-to-show', () => window.focus())

  // 隐藏默认菜单后，浏览器内建的刷新 / DevTools 快捷键需要手动补回
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const key = input.key.toLowerCase()
    if (input.control && key === 'r') {
      event.preventDefault()
      if (input.shift) window.webContents.reloadIgnoringCache()
      else window.webContents.reload()
    } else if (input.key === 'F12' || (input.control && input.shift && key === 'i')) {
      event.preventDefault()
      window.webContents.toggleDevTools()
    }
  })

  const controls = createWindowControls(window)
  const onWindowControl = (_event: Electron.IpcMainEvent, action: WindowControlAction): void =>
    controls.handle(action)
  ipcMain.on(WINDOW_CONTROL_CHANNEL, onWindowControl)
  ipcMain.handle(WINDOW_MAXIMIZED_CHANNEL, () => controls.isMaximized())
  const unsubscribeMaximized = controls.subscribeMaximized((maximized) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(WINDOW_MAXIMIZED_CHANGED, maximized)
    }
  })

  // 禁止渲染进程自行打开外部窗口，外链交给系统浏览器
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  const invokeHandler = (
    _event: Electron.IpcMainInvokeEvent,
    command: string,
    args: Record<string, unknown>
  ): Promise<unknown> => registry.dispatch(command, args ?? {})
  ipcMain.handle(IPC_INVOKE, invokeHandler)

  const emit = <T>(name: string, data: T, instanceId?: string): AppEvent<T> => {
    const event: AppEvent<T> = {
      eventId: newEventId(),
      timestamp: new Date().toISOString(),
      ...(instanceId ? { instanceId } : {}),
      data
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC_EVENT, name, event)
    }
    return event
  }

  const packaged = app.isPackaged
  if (packaged && existsSync(rendererIndex)) {
    void window.loadFile(rendererIndex)
  } else if (packaged) {
    void window.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent('<h1>Renderer build missing</h1><p>Run npm run build first.</p>')
    )
  } else {
    void window.loadURL(devUrl)
  }

  let cleaned = false
  const cleanupIpc = (): void => {
    if (cleaned) return
    cleaned = true
    unsubscribeMaximized()
    ipcMain.removeListener(WINDOW_CONTROL_CHANNEL, onWindowControl)
    ipcMain.removeHandler(WINDOW_MAXIMIZED_CHANNEL)
    ipcMain.removeHandler(IPC_INVOKE)
  }

  const onClosed = (): void => {
    cleanupIpc()
    state.logger.info({ module: 'lifecycle', event: 'window_closed' })
  }
  window.on('closed', onClosed)

  const onBeforeQuit = (): void => {
    emit('app:stopping', { reason: 'before-quit' })
    state.logger.info({ module: 'lifecycle', event: 'app_exit' })
    state.close()
  }
  app.on('before-quit', onBeforeQuit)

  return {
    window,
    emit,
    dispose: () => {
      app.removeListener('before-quit', onBeforeQuit)
      cleanupIpc()
      state.close()
    }
  }
}
