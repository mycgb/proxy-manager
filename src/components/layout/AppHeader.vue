<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { navItems } from '../../router'
import { useAppStore } from '../../stores/app'

const route = useRoute()
const store = useAppStore()
const title = computed(
  () => navItems.find((item) => item.path === route.path)?.label ?? 'Proxy Manager'
)
const maximized = ref(false)
const controls = window.api?.windowControls
let offMaximized: (() => void) | undefined

onMounted(() => {
  if (!controls) return
  void controls.isMaximized().then((value) => {
    maximized.value = value
  })
  offMaximized = controls.onMaximizedChange((value) => {
    maximized.value = value
  })
})
onUnmounted(() => offMaximized?.())

function onDragDoubleClick(event: MouseEvent): void {
  if ((event.target as HTMLElement).closest('.app-no-drag')) return
  controls?.toggleMaximize()
}
</script>

<template>
  <header
    class="app-drag flex h-12 shrink-0 items-center justify-between border-b border-white/10 bg-ink-950/60 backdrop-blur"
    @dblclick="onDragDoubleClick"
  >
    <div class="flex items-center gap-3">
      <h1 class="text-sm font-medium text-ink-100">{{ title }}</h1>
      <span class="tag">V2.0.0</span>
    </div>
    <div class="flex h-full items-center">
      <div class="flex items-center gap-3 pr-5 text-xs muted">
        <span
          class="inline-block h-1.5 w-1.5 rounded-full"
          :class="store.error ? 'bg-red-400' : store.info ? 'bg-emerald-400' : 'bg-amber-400'"
        />
        <span>{{
          store.error
            ? '主进程连接异常'
            : store.info
              ? `已连接 · Node ${store.info.nodeVersion}`
              : '正在连接主进程'
        }}</span>
        <span class="text-ink-400/50">|</span>
        <span class="font-mono">{{ store.info?.platform ?? '--' }}</span>
      </div>
      <div class="app-no-drag flex h-full items-stretch">
        <button
          type="button"
          class="flex w-11 items-center justify-center text-ink-300 transition hover:bg-white/10 hover:text-ink-100"
          title="最小化"
          aria-label="最小化"
          @click="controls?.minimize()"
        >
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M4 10h12" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
          </svg>
        </button>
        <button
          type="button"
          class="flex w-11 items-center justify-center text-ink-300 transition hover:bg-white/10 hover:text-ink-100"
          :title="maximized ? '还原' : '最大化'"
          :aria-label="maximized ? '还原' : '最大化'"
          @click="controls?.toggleMaximize()"
        >
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <rect
              v-if="!maximized"
              x="4.5"
              y="4.5"
              width="11"
              height="11"
              rx="1.5"
              stroke="currentColor"
              stroke-width="1.4"
            />
            <template v-else>
              <rect
                x="3.5"
                y="6"
                width="10"
                height="10"
                rx="1.5"
                stroke="currentColor"
                stroke-width="1.4"
              />
              <path
                d="M6.5 6V4.5A1.5 1.5 0 0 1 8 3h8.5A1.5 1.5 0 0 1 18 4.5V13a1.5 1.5 0 0 1-1.5 1.5H16"
                stroke="currentColor"
                stroke-width="1.4"
                stroke-linecap="round"
              />
            </template>
          </svg>
        </button>
        <button
          type="button"
          class="flex w-11 items-center justify-center text-ink-300 transition hover:bg-red-600 hover:text-white"
          title="关闭"
          aria-label="关闭"
          @click="controls?.close()"
        >
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path
              d="M5 5l10 10M15 5L5 15"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
            />
          </svg>
        </button>
      </div>
    </div>
  </header>
</template>
