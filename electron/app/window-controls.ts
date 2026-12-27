/** 无边框窗口的最小化 / 最大化 / 关闭控制逻辑（与主进程窗口对象解耦，便于单测）。 */

export const WINDOW_CONTROL_CHANNEL = 'window:control'
export const WINDOW_MAXIMIZED_CHANNEL = 'window:is-maximized'
export const WINDOW_MAXIMIZED_CHANGED = 'window:maximized-changed'

export type WindowControlAction = 'minimize' | 'toggle-maximize' | 'close'

export interface WindowControlTarget {
  minimize(): void
  maximize(): void
  unmaximize(): void
  isMaximized(): boolean
  close(): void
  on(event: 'maximize' | 'unmaximize', listener: () => void): void
}

export interface WindowControlsBridge {
  handle(action: WindowControlAction): void
  isMaximized(): boolean
  subscribeMaximized(listener: (maximized: boolean) => void): () => void
}

export function createWindowControls(target: WindowControlTarget): WindowControlsBridge {
  const listeners = new Set<(maximized: boolean) => void>()
  const notify = (maximized: boolean): void => {
    for (const listener of listeners) listener(maximized)
  }
  target.on('maximize', () => notify(true))
  target.on('unmaximize', () => notify(false))

  return {
    handle(action) {
      switch (action) {
        case 'minimize':
          target.minimize()
          break
        case 'toggle-maximize':
          if (target.isMaximized()) target.unmaximize()
          else target.maximize()
          break
        case 'close':
          target.close()
          break
      }
    },
    isMaximized: () => target.isMaximized(),
    subscribeMaximized(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}
