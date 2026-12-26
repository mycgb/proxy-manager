/**
 * 事件订阅封装（规格 §10）。
 * UI 断线重连后应重新拉取快照，不能只依赖事件补齐状态。
 */
export interface AppEventPayload<T = unknown> {
  eventId: string
  timestamp: string
  instanceId?: string
  data: T
}

export function onEvent<T = unknown>(
  name: string,
  listener: (payload: AppEventPayload<T>) => void
): () => void {
  if (!window.api) return () => undefined
  return window.api.on(name, (payload) => listener(payload as AppEventPayload<T>))
}

export function onAnyEvent(
  listener: (name: string, payload: AppEventPayload) => void
): () => void {
  if (!window.api) return () => undefined
  return window.api.onAny((name, payload) => listener(name, payload as AppEventPayload))
}
