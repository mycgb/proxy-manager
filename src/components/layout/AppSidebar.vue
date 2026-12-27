<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { navItems, type NavItem } from '../../router'

const route = useRoute()
const groups = computed(() => {
  const map = new Map<string, NavItem[]>()
  for (const item of navItems) {
    const list = map.get(item.group) ?? []
    list.push(item)
    map.set(item.group, list)
  }
  return [...map.entries()]
})
</script>

<template>
  <aside class="flex w-56 shrink-0 flex-col border-r border-white/10 bg-ink-950/80">
    <div class="app-drag flex items-center gap-3 px-5 py-5">
      <div
        class="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-600/20 text-lg text-brand-400"
      >
        ◈
      </div>
      <div class="min-w-0">
        <div class="truncate text-sm font-semibold text-ink-100">Proxy Manager</div>
        <div class="text-[11px] muted">V2.0 · 开发基线</div>
      </div>
    </div>

    <nav class="flex-1 overflow-y-auto px-3 pb-4">
      <div v-for="[group, items] in groups" :key="group" class="mb-4">
        <div class="mb-1 px-2 text-[10px] uppercase tracking-widest text-ink-400/70">
          {{ group }}
        </div>
        <router-link
          v-for="item in items"
          :key="item.path"
          :to="item.path"
          class="mb-0.5 flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] transition"
          :class="
            route.path === item.path
              ? 'bg-brand-600/15 text-brand-400'
              : 'text-ink-400 hover:bg-white/5 hover:text-ink-100'
          "
        >
          <span class="w-4 text-center text-sm">{{ item.icon }}</span>
          <span class="flex-1">{{ item.label }}</span>
        </router-link>
      </div>
    </nav>
  </aside>
</template>
