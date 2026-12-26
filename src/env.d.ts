/// <reference types="vite/client" />
import type { PreloadApi } from '../electron/shared/ipc-bridge'

declare global {
  interface Window {
    api: PreloadApi
  }
}

export {}
