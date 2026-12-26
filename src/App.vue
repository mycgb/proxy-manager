<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'
import AppSidebar from './components/layout/AppSidebar.vue'
import AppHeader from './components/layout/AppHeader.vue'
import { useAppStore } from './stores/app'

const store = useAppStore()
let unbind: (() => void) | undefined

onMounted(() => {
  void store.load()
  unbind = store.bindEvents()
})
onUnmounted(() => unbind?.())
</script>

<template>
  <div class="flex h-full">
    <AppSidebar />
    <div class="flex min-w-0 flex-1 flex-col">
      <AppHeader />
      <main class="flex-1 overflow-y-auto p-6">
        <router-view v-slot="{ Component }">
          <component :is="Component" />
        </router-view>
      </main>
    </div>
  </div>
</template>
