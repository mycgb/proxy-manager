<script setup lang="ts">
import { ref } from 'vue'
import { useAsyncData } from '../../composables/useAsyncData'
import { settingsService, type SettingItem } from '../../services/ipc'

const key = ref('')
const valueText = ref('')
const notice = ref<string | null>(null)
const noticeError = ref(false)

const { data, loading, error, refresh } = useAsyncData<SettingItem[]>(() =>
  settingsService.list()
)

async function save(): Promise<void> {
  notice.value = null
  noticeError.value = false
  if (!key.value.trim()) {
    notice.value = '请填写设置键'
    noticeError.value = true
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(valueText.value || 'null')
  } catch {
    notice.value = '值必须是合法 JSON'
    noticeError.value = true
    return
  }
  try {
    await settingsService.set(key.value.trim(), parsed)
    notice.value = `已保存设置 ${key.value.trim()}`
    await refresh()
  } catch (cause) {
    notice.value = cause instanceof Error ? cause.message : String(cause)
    noticeError.value = true
  }
}
</script>

<template>
  <div class="mx-auto max-w-4xl">
    <div class="mb-5">
      <h2 class="text-lg font-semibold text-ink-100">设置</h2>
      <p class="mt-1 text-sm muted">应用设置持久化到 SQLite 的 app_settings 表，读写均经主进程命令。</p>
    </div>

    <div class="card">
      <div class="card-title">新增 / 更新设置项</div>
      <div class="mt-3 flex flex-wrap items-center gap-2">
        <input v-model="key" class="input w-48" placeholder="设置键，如 ui.theme" />
        <input v-model="valueText" class="input min-w-[220px] flex-1" placeholder='JSON 值，如 "dark"' />
        <button class="btn-primary" :disabled="loading" @click="save">保存</button>
      </div>
      <div v-if="notice" class="mt-2 text-xs" :class="noticeError ? 'text-red-300' : 'text-emerald-300'">
        {{ notice }}
      </div>
    </div>

    <div class="card mt-4">
      <div class="mb-3 flex items-center justify-between">
        <div class="card-title">已存设置项</div>
        <button class="btn" :disabled="loading" @click="refresh()">刷新</button>
      </div>

      <div v-if="loading" class="text-sm muted">加载中…</div>
      <div v-else-if="error" class="text-sm text-red-300">加载失败：{{ error }}</div>
      <div v-else-if="!data || data.length === 0" class="text-sm muted">
        暂无设置项。可在上方添加一项验证数据库读写链路。
      </div>
      <div v-else class="overflow-hidden rounded-lg border border-white/10">
        <table class="w-full table-fixed text-left text-sm">
          <thead class="bg-white/5 text-xs muted">
            <tr>
              <th class="w-2/5 px-3 py-2 font-medium">键</th>
              <th class="w-2/5 px-3 py-2 font-medium">值</th>
              <th class="w-1/5 px-3 py-2 font-medium">更新时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in data" :key="item.key" class="border-t border-white/5">
              <td class="truncate px-3 py-2 font-mono text-xs">{{ item.key }}</td>
              <td class="truncate px-3 py-2 font-mono text-xs">{{ JSON.stringify(item.value) }}</td>
              <td class="truncate px-3 py-2 text-xs muted">{{ item.updated_at }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
