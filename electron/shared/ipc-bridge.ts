/** 主进程 / 渲染进程共享的 IPC 契约（不含任何 Electron 运行时依赖）。 */
import type { ApiResult } from './api'

export const IPC_INVOKE = 'app:invoke'
export const IPC_EVENT = 'app:event'

export interface PreloadApi {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<ApiResult<T>>
  on(name: string, listener: (payload: unknown) => void): () => void
  onAny(listener: (name: string, payload: unknown) => void): () => void
}
