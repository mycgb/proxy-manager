<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { navItems } from '../../router'
import { useAppStore } from '../../stores/app'

const route = useRoute()
const store = useAppStore()
const title = computed(
  () => navItems.find((item) => item.path === route.path)?.label ?? 'Proxy Manager'
)
</script>

<template>
  <header
    class="flex h-14 shrink-0 items-center justify-between border-b border-white/10 bg-ink-950/60 px-6 backdrop-blur"
  >
    <div class="flex items-center gap-3">
      <h1 class="text-sm font-medium text-ink-100">{{ title }}</h1>
      <span class="tag">V2.0.0</span>
    </div>
    <div class="flex items-center gap-3 text-xs muted">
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
  </header>
</template>
