import { defineStore } from 'pinia'
import { ref } from 'vue'
import { appService, type AppInfo } from '../services/ipc'
import { onEvent } from '../services/events'

export const useAppStore = defineStore('app', () => {
  const info = ref<AppInfo | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)
  const eventCount = ref(0)
  const lastEventAt = ref<string | null>(null)

  async function load(): Promise<void> {
    loading.value = true
    error.value = null
    try {
      info.value = await appService.info()
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      loading.value = false
    }
  }

  function bindEvents(): () => void {
    return onEvent('app:started', (payload) => {
      eventCount.value += 1
      lastEventAt.value = payload.timestamp
      void load()
    })
  }

  return { info, loading, error, eventCount, lastEventAt, load, bindEvents }
})
