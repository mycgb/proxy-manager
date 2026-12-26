/** 统一 loading / empty / error / success 状态（规格 §15.2）。 */
import { ref, shallowRef, onMounted, onUnmounted, type Ref } from 'vue'

export interface AsyncData<T> {
  data: Ref<T | null>
  loading: Ref<boolean>
  error: Ref<string | null>
  refresh: () => Promise<void>
}

export function useAsyncData<T>(
  loader: () => Promise<T>,
  options: { immediate?: boolean; onSuccess?: (data: T) => void } = {}
): AsyncData<T> {
  const data = shallowRef<T | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)
  let disposed = false

  const refresh = async (): Promise<void> => {
    loading.value = true
    error.value = null
    try {
      const result = await loader()
      if (disposed) return
      data.value = result
      options.onSuccess?.(result)
    } catch (cause) {
      if (disposed) return
      error.value = cause instanceof Error ? cause.message : String(cause)
      data.value = null
    } finally {
      if (!disposed) loading.value = false
    }
  }

  if (options.immediate !== false) void refresh()
  onUnmounted(() => {
    disposed = true
  })

  return { data, loading, error, refresh }
}

/** 页面刷新 / 事件重连后重新拉取真实快照。 */
export function useSnapshotOnReconnect<T>(
  loader: () => Promise<T>
): AsyncData<T> {
  const state = useAsyncData(loader)
  const handler = (): void => {
    void state.refresh()
  }
  onMounted(() => {
    window.addEventListener('online', handler)
    document.addEventListener('visibilitychange', onVisible)
  })
  onUnmounted(() => {
    window.removeEventListener('online', handler)
    document.removeEventListener('visibilitychange', onVisible)
  })
  function onVisible(): void {
    if (document.visibilityState === 'visible') handler()
  }
  return state
}
