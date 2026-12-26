<script setup lang="ts">
defineProps<{
  title: string
  task: string
  description: string
  features?: string[]
}>()
</script>

<template>
  <div class="mx-auto max-w-4xl">
    <div class="mb-5 flex items-start justify-between gap-4">
      <div>
        <h2 class="text-lg font-semibold text-ink-100">{{ title }}</h2>
        <p class="mt-1 text-sm muted">{{ description }}</p>
      </div>
      <span class="tag shrink-0">{{ task }}</span>
    </div>

    <div class="card">
      <div class="flex items-center gap-3">
        <div
          class="flex h-9 w-9 items-center justify-center rounded-lg bg-amber-400/10 text-amber-300"
        >
          ⧗
        </div>
        <div>
          <div class="card-title">等待 {{ task }} 实现</div>
          <div class="mt-0.5 text-xs muted">
            本页不展示任何模拟数据；所有指标将在对应任务接入真实来源后启用。
          </div>
        </div>
      </div>

      <div v-if="features?.length" class="mt-5 border-t border-white/10 pt-4">
        <div class="mb-2 text-xs muted">规划能力</div>
        <ul class="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <li v-for="feature in features" :key="feature" class="flex gap-2 text-sm text-ink-200">
            <span class="text-brand-400">·</span>{{ feature }}
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>
