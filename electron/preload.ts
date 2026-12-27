/** 安全的 IPC 桥接层：渲染进程只暴露 invoke / 事件订阅，不暴露 Node 能力。 */
import { contextBridge, ipcRenderer } from 'electron'
import type { ApiResult } from './shared/api'
import { IPC_INVOKE, IPC_EVENT, type PreloadApi } from './shared/ipc-bridge'
import {
  WINDOW_CONTROL_CHANNEL,
  WINDOW_MAXIMIZED_CHANNEL,
  WINDOW_MAXIMIZED_CHANGED
} from './app/window-controls'

const api: PreloadApi = {
  invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<ApiResult<T>> {
    return ipcRenderer.invoke(IPC_INVOKE, command, args) as Promise<ApiResult<T>>
  },
  on(name: string, listener: (payload: unknown) => void): () => void {
    const handler = (
      _event: Electron.IpcRendererEvent,
      eventName: string,
      payload: unknown
    ): void => {
      if (eventName === name) listener(payload)
    }
    ipcRenderer.on(IPC_EVENT, handler)
    return () => ipcRenderer.removeListener(IPC_EVENT, handler)
  },
  onAny(listener: (name: string, payload: unknown) => void): () => void {
    const handler = (
      _event: Electron.IpcRendererEvent,
      eventName: string,
      payload: unknown
    ): void => listener(eventName, payload)
    ipcRenderer.on(IPC_EVENT, handler)
    return () => ipcRenderer.removeListener(IPC_EVENT, handler)
  },
  windowControls: {
    minimize: () => ipcRenderer.send(WINDOW_CONTROL_CHANNEL, 'minimize'),
    toggleMaximize: () => ipcRenderer.send(WINDOW_CONTROL_CHANNEL, 'toggle-maximize'),
    close: () => ipcRenderer.send(WINDOW_CONTROL_CHANNEL, 'close'),
    isMaximized: () => ipcRenderer.invoke(WINDOW_MAXIMIZED_CHANNEL) as Promise<boolean>,
    onMaximizedChange(listener: (maximized: boolean) => void): () => void {
      const handler = (_event: Electron.IpcRendererEvent, maximized: boolean): void =>
        listener(maximized)
      ipcRenderer.on(WINDOW_MAXIMIZED_CHANGED, handler)
      return () => ipcRenderer.removeListener(WINDOW_MAXIMIZED_CHANGED, handler)
    }
  }
}

contextBridge.exposeInMainWorld('api', api)
