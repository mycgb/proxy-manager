<script setup lang="ts">
/** 代理导入弹窗（TASK 02）：TXT / CSV / JSON 粘贴导入。 */
import { reactive, ref } from 'vue'
import { proxyService, type ProxyGroup, type ProxyImportSummary } from '../../../services/ipc'

defineProps<{
  groups: ProxyGroup[]
}>()

const emit = defineEmits<{
  close: []
  imported: [summary: ProxyImportSummary]
}>()

const form = reactive({
  format: 'txt' as 'txt' | 'csv' | 'json',
  content: '',
  group_id: ''
})
const submitting = ref(false)
const error = ref<string | null>(null)
const summary = ref<ProxyImportSummary | null>(null)

const FORMAT_HINTS: Record<string, string> = {
  txt: '每行一条：protocol://user:pass@host:port、host:port:user:pass 或 host:port，支持 # 注释',
  csv: '首行表头，需包含 host 与 port 列；可选 protocol/username/password/name/country/region/remark',
  json: '对象数组：[{ "protocol": "socks5", "host": "1.2.3.4", "port": 1080, "username": "...", "password": "..." }]'
}

async function submit(): Promise<void> {
  error.value = null
  summary.value = null
  submitting.value = true
  try {
    const result = await proxyService.import(form.format, form.content, form.group_id || null)
    summary.value = result
    emit('imported', result)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6" @click.self="emit('close')">
    <div class="max-h-full w-[640px] overflow-y-auto rounded-xl border border-white/10 bg-[#171b23] p-6 shadow-2xl">
      <div class="mb-4 flex items-center justify-between">
        <h3 class="text-base font-medium text-ink-100">导入代理</h3>
        <button class="btn px-2" @click="emit('close')">✕</button>
      </div>

      <template v-if="!summary">
        <div class="grid grid-cols-2 gap-3">
          <label class="flex flex-col gap-1 text-xs muted">
            格式
            <select v-model="form.format" class="input">
              <option value="txt">TXT（每行一条）</option>
              <option value="csv">CSV（表头）</option>
              <option value="json">JSON（数组）</option>
            </select>
          </label>
          <label class="flex flex-col gap-1 text-xs muted">
            导入到分组
            <select v-model="form.group_id" class="input">
              <option value="">（未分组）</option>
              <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
            </select>
          </label>
        </div>
        <p class="mt-2 text-xs muted">{{ FORMAT_HINTS[form.format] }}</p>
        <textarea
          v-model="form.content"
          class="input mt-2 h-56 w-full resize-none font-mono text-xs"
          placeholder="粘贴内容…"
        />

        <div v-if="error" class="mt-3 rounded-lg border border-red-400/20 bg-red-400/5 px-3 py-2 text-xs text-red-300">
          {{ error }}
        </div>

        <div class="mt-4 flex justify-end gap-2">
          <button class="btn" @click="emit('close')">取消</button>
          <button class="btn-primary" :disabled="submitting || form.content.trim().length === 0" @click="submit">
            {{ submitting ? '导入中…' : '导入' }}
          </button>
        </div>
      </template>

      <template v-else>
        <div class="card text-sm">
          <div class="grid grid-cols-3 gap-3 text-center">
            <div>
              <div class="text-2xl text-ink-100">{{ summary.created }}</div>
              <div class="text-xs muted">新建</div>
            </div>
            <div>
              <div class="text-2xl text-ink-100">{{ summary.skipped }}</div>
              <div class="text-xs muted">跳过（重复 / 无效）</div>
            </div>
            <div>
              <div class="text-2xl text-ink-100">{{ summary.issues.length }}</div>
              <div class="text-xs muted">解析问题行</div>
            </div>
          </div>
        </div>
        <div v-if="summary.issues.length > 0" class="mt-3 max-h-40 overflow-y-auto rounded-lg border border-amber-400/20 bg-amber-400/5 p-3 text-xs text-amber-300">
          <div v-for="(issue, i) in summary.issues" :key="i">
            第 {{ issue.line }} 行：{{ issue.message }}
          </div>
        </div>
        <p class="mt-3 text-xs muted">导入内容中的密码已写入系统密钥库，数据库只保存 credential_ref。</p>
        <div class="mt-4 flex justify-end">
          <button class="btn-primary" @click="emit('close')">完成</button>
        </div>
      </template>
    </div>
  </div>
</template>
