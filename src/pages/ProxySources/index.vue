<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import {
  IpcError,
  sourceService,
  type SourceFetchHistory,
  type SourceFetchSummary,
  type SourceFileImportSummary,
  type SourceRecord
} from '../../services/ipc'

const sources = ref<SourceRecord[]>([])
const loading = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const busyId = ref<string | null>(null)

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    sources.value = await sourceService.list()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    loading.value = false
  }
}
void load()

function errorMessage(cause: unknown): string {
  if (cause instanceof IpcError) return `${cause.code}: ${cause.message}`
  return cause instanceof Error ? cause.message : String(cause)
}

function flash(message: string): void {
  notice.value = message
  window.setTimeout(() => {
    if (notice.value === message) notice.value = null
  }, 4000)
}

/* ---------- 新建 / 编辑 ---------- */
const showForm = ref(false)
const editingId = ref<string | null>(null)
const form = reactive({
  name: '',
  source_type: 'website',
  url: '',
  method: 'GET',
  headers_text: '',
  body_template: '',
  parser_mode: 'auto',
  pattern: '',
  interval_minutes: '' as string | number,
  enabled: false
})

function openCreate(): void {
  editingId.value = null
  Object.assign(form, {
    name: '',
    source_type: 'website',
    url: '',
    method: 'GET',
    headers_text: '',
    body_template: '',
    parser_mode: 'auto',
    pattern: '',
    interval_minutes: '',
    enabled: false
  })
  showForm.value = true
}

function openEdit(source: SourceRecord): void {
  editingId.value = source.id
  Object.assign(form, {
    name: source.name,
    source_type: source.source_type,
    url: source.url ?? '',
    method: source.method,
    headers_text: source.headers ? JSON.stringify(source.headers, null, 2) : '',
    body_template: source.body_template ?? '',
    parser_mode: source.parser_config?.mode ?? 'auto',
    pattern: source.parser_config?.pattern ?? '',
    interval_minutes: source.schedule ? String(source.schedule.intervalMinutes) : '',
    enabled: source.enabled
  })
  showForm.value = true
}

function buildInput(): Record<string, unknown> {
  let headers: Record<string, string> | null = null
  if (form.headers_text.trim()) {
    try {
      headers = JSON.parse(form.headers_text) as Record<string, string>
    } catch {
      throw new Error('请求头必须是合法的 JSON 对象')
    }
  }
  const parserConfig: Record<string, string> = { mode: form.parser_mode }
  if (form.parser_mode === 'html_regex' && form.pattern.trim()) {
    parserConfig.pattern = form.pattern.trim()
  }
  const input: Record<string, unknown> = {
    name: form.name,
    source_type: form.source_type,
    url: form.url || null,
    method: form.method,
    headers,
    body_template: form.body_template || null,
    parser_config: parserConfig,
    schedule: form.interval_minutes
      ? { type: 'interval', interval_minutes: Number(form.interval_minutes) }
      : null,
    enabled: form.enabled
  }
  return input
}

async function submitForm(): Promise<void> {
  error.value = null
  try {
    const input = buildInput()
    if (editingId.value) {
      await sourceService.update(editingId.value, input)
      flash('来源已更新')
    } else {
      await sourceService.create(input)
      flash('来源已创建')
    }
    showForm.value = false
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

/* ---------- 操作 ---------- */
async function toggleEnabled(source: SourceRecord): Promise<void> {
  try {
    await sourceService.update(source.id, { enabled: !source.enabled })
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

function applySummary(summary: SourceFetchSummary): void {
  if (summary.status === 'blocked') {
    flash(`已拦截：${summary.error_message ?? 'SSRF 防护'}`)
  } else if (summary.status === 'failed') {
    flash(`失败：${summary.error_message ?? '未知错误'}`)
  } else {
    flash(
      `${summary.status === 'partial' ? '部分成功' : '成功'}：发现 ${summary.items_found} 条，入库 ${summary.items_imported} 条，重复 ${summary.items_duplicate} 条（${summary.duration_ms}ms）`
    )
  }
}

async function runSource(source: SourceRecord, mode: 'run' | 'test'): Promise<void> {
  busyId.value = source.id
  error.value = null
  try {
    const summary = mode === 'run' ? await sourceService.run(source.id) : await sourceService.test(source.id)
    applySummary(summary)
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busyId.value = null
  }
}

async function stopSource(source: SourceRecord): Promise<void> {
  try {
    await sourceService.stop(source.id)
    flash('已请求停止')
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

async function removeSource(source: SourceRecord): Promise<void> {
  if (!window.confirm(`确认删除来源「${source.name}」及其全部采集历史？`)) return
  try {
    await sourceService.remove(source.id)
    flash('来源已删除')
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

/* ---------- 历史 ---------- */
const showHistory = ref(false)
const historyOf = ref<SourceRecord | null>(null)
const historyRows = ref<SourceFetchHistory[]>([])
const historyTotal = ref(0)
const historyLoading = ref(false)

async function openHistory(source: SourceRecord): Promise<void> {
  historyOf.value = source
  showHistory.value = true
  historyLoading.value = true
  try {
    const result = await sourceService.history(source.id, 1, 100)
    historyRows.value = result.items
    historyTotal.value = result.total
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    historyLoading.value = false
  }
}

function historyStatusClass(status: string): string {
  switch (status) {
    case 'success':
      return 'text-emerald-300'
    case 'partial':
      return 'text-amber-300'
    case 'blocked':
      return 'text-orange-300'
    default:
      return 'text-red-300'
  }
}

function historyStatusLabel(status: string): string {
  switch (status) {
    case 'success':
      return '成功'
    case 'partial':
      return '部分成功'
    case 'blocked':
      return '已拦截'
    default:
      return '失败'
  }
}

/* ---------- 文件导入 ---------- */
const showImport = ref(false)
const importPath = ref('')
const importFormat = ref('auto')
const importing = ref(false)
const importResult = ref<SourceFileImportSummary | null>(null)

async function submitImport(): Promise<void> {
  importing.value = true
  error.value = null
  try {
    importResult.value = await sourceService.importFile(importPath.value, importFormat.value)
    flash(`文件导入完成：入库 ${importResult.value.imported} 条`)
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    importing.value = false
  }
}

/* ---------- 展示辅助 ---------- */
const typeLabels: Record<string, string> = { website: '网页', api: 'API', file: '文件' }
const statusLabels: Record<string, string> = {
  success: '成功',
  partial: '部分成功',
  failed: '失败',
  blocked: '已拦截'
}

function statusClass(source: SourceRecord): string {
  switch (source.last_status) {
    case 'success':
      return 'text-emerald-300'
    case 'partial':
      return 'text-amber-300'
    case 'blocked':
      return 'text-orange-300'
    case 'failed':
      return 'text-red-300'
    default:
      return 'muted'
  }
}

function formatTime(value: string | null): string {
  if (!value) return '—'
  return value.replace('T', ' ').slice(0, 19)
}

const headersHint = computed(
  () => 'JSON 对象，如 {"Authorization": "cred:<uuid>"}，cred: 前缀的值会在抓取时从密钥库解密'
)
</script>

<template>
  <div class="flex h-full flex-col gap-4 overflow-y-auto p-6">
    <div class="flex items-center justify-between">
      <div>
        <h1 class="text-lg font-semibold text-ink-100">代理来源</h1>
        <p class="mt-1 text-sm muted">网站 / API 采集（SSRF 防护）、文件导入、定时计划与采集历史。</p>
      </div>
      <div class="flex gap-2">
        <button class="btn" @click="load">刷新</button>
        <button class="btn" @click="showImport = true">导入文件</button>
        <button class="btn-primary" @click="openCreate">新建来源</button>
      </div>
    </div>

    <div v-if="notice" class="rounded-lg border border-brand-500/30 bg-brand-500/10 px-3 py-2 text-sm text-brand-200">
      {{ notice }}
    </div>
    <div v-if="error" class="rounded-lg border border-red-400/20 bg-red-400/5 px-3 py-2 text-sm text-red-300">
      {{ error }}
    </div>

    <div v-if="loading" class="py-10 text-center text-sm muted">加载中…</div>

    <div v-else-if="sources.length === 0" class="card py-12 text-center">
      <p class="text-sm muted">还没有采集来源。新建一个来源，或直接导入本地代理文件。</p>
    </div>

    <div v-else class="grid gap-3">
      <div v-for="source in sources" :key="source.id" class="card">
        <div class="flex items-start justify-between gap-4">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="font-medium text-ink-100">{{ source.name }}</span>
              <span class="tag">{{ typeLabels[source.source_type] ?? source.source_type }}</span>
              <span
                class="tag"
                :class="source.enabled ? 'border-emerald-400/30 text-emerald-300' : ''"
              >
                {{ source.enabled ? '已启用' : '已停用' }}
              </span>
              <span v-if="source.schedule" class="tag">每 {{ source.schedule.intervalMinutes }} 分钟</span>
            </div>
            <p v-if="source.url" class="mt-1.5 truncate text-sm muted">{{ source.url }}</p>
            <p class="mt-1.5 text-xs muted">
              最近执行：{{ formatTime(source.last_run_at) }}
              <span v-if="source.last_status" :class="statusClass(source)">
                （{{ statusLabels[source.last_status] ?? source.last_status }}）
              </span>
              <span v-if="source.next_run_at">　下次：{{ formatTime(source.next_run_at) }}</span>
            </p>
          </div>
          <div class="flex shrink-0 flex-wrap justify-end gap-2">
            <button class="btn" :disabled="busyId === source.id" @click="runSource(source, 'test')">测试</button>
            <button
              v-if="source.source_type !== 'file'"
              class="btn-primary"
              :disabled="busyId === source.id"
              @click="runSource(source, 'run')"
            >
              立即采集
            </button>
            <button class="btn" @click="stopSource(source)">停止</button>
            <button class="btn" @click="openHistory(source)">历史</button>
            <button class="btn" @click="openEdit(source)">编辑</button>
            <button class="btn" @click="toggleEnabled(source)">
              {{ source.enabled ? '停用' : '启用' }}
            </button>
            <button class="btn text-red-300" @click="removeSource(source)">删除</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 新建 / 编辑弹窗 -->
    <teleport to="body">
      <div v-if="showForm" class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" @click.self="showForm = false">
        <div class="modal-panel max-h-[85vh] w-[560px] overflow-y-auto">
          <h2 class="text-base font-semibold text-ink-100">{{ editingId ? '编辑来源' : '新建来源' }}</h2>
          <div class="mt-4 grid gap-3 text-sm">
            <label class="grid gap-1">
              <span class="muted">名称</span>
              <input v-model="form.name" class="input" placeholder="如：免费代理列表 A" />
            </label>
            <label class="grid gap-1">
              <span class="muted">类型</span>
              <select v-model="form.source_type" class="input">
                <option value="website">网页解析</option>
                <option value="api">API</option>
              </select>
            </label>
            <label class="grid gap-1">
              <span class="muted">URL（仅 http/https）</span>
              <input v-model="form.url" class="input" placeholder="https://example.com/proxies.txt" />
            </label>
            <div class="grid grid-cols-2 gap-3">
              <label class="grid gap-1">
                <span class="muted">方法</span>
                <select v-model="form.method" class="input">
                  <option>GET</option>
                  <option>POST</option>
                  <option>HEAD</option>
                </select>
              </label>
              <label class="grid gap-1">
                <span class="muted">定时采集间隔（分钟，留空关闭）</span>
                <input v-model="form.interval_minutes" class="input" placeholder="30" />
              </label>
            </div>
            <label class="grid gap-1">
              <span class="muted">请求头（JSON，可选）</span>
              <textarea v-model="form.headers_text" class="input h-16 font-mono" :placeholder="headersHint"></textarea>
            </label>
            <label class="grid gap-1">
              <span class="muted">请求体模板（POST 时使用，可选）</span>
              <textarea v-model="form.body_template" class="input h-16 font-mono"></textarea>
            </label>
            <div class="grid grid-cols-2 gap-3">
              <label class="grid gap-1">
                <span class="muted">解析方式</span>
                <select v-model="form.parser_mode" class="input">
                  <option value="auto">自动识别</option>
                  <option value="txt">TXT</option>
                  <option value="csv">CSV</option>
                  <option value="json">JSON</option>
                  <option value="html_regex">自定义正则</option>
                </select>
              </label>
              <label v-if="form.parser_mode === 'html_regex'" class="grid gap-1">
                <span class="muted">正则（host/port 命名组或 1-3 号组）</span>
                <input v-model="form.pattern" class="input font-mono" placeholder="(\d+\.\d+\.\d+\.\d+):(\d+)" />
              </label>
            </div>
            <label class="flex items-center gap-2">
              <input v-model="form.enabled" type="checkbox" />
              <span class="muted">启用（启用且配置定时后自动采集）</span>
            </label>
          </div>
          <div class="mt-4 flex justify-end gap-2">
            <button class="btn" @click="showForm = false">取消</button>
            <button class="btn-primary" @click="submitForm">{{ editingId ? '保存' : '创建' }}</button>
          </div>
        </div>
      </div>
    </teleport>

    <!-- 历史弹窗 -->
    <teleport to="body">
      <div v-if="showHistory" class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" @click.self="showHistory = false">
        <div class="modal-panel max-h-[85vh] w-[760px] overflow-y-auto">
          <div class="flex items-center justify-between">
            <h2 class="text-base font-semibold text-ink-100">采集历史 — {{ historyOf?.name }}</h2>
            <button class="btn" @click="showHistory = false">关闭</button>
          </div>
          <p class="mt-1 text-xs muted">共 {{ historyTotal }} 条记录</p>
          <div v-if="historyLoading" class="py-8 text-center text-sm muted">加载中…</div>
          <table v-else class="mt-3 w-full text-left text-xs">
            <thead class="text-ink-400">
              <tr class="border-b border-white/10">
                <th class="py-2">时间</th>
                <th class="py-2">触发</th>
                <th class="py-2">状态</th>
                <th class="py-2">HTTP</th>
                <th class="py-2">发现/入库/重复/无效</th>
                <th class="py-2">耗时</th>
                <th class="py-2">错误</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="historyRows.length === 0">
                <td colspan="7" class="py-6 text-center muted">还没有采集记录</td>
              </tr>
              <tr v-for="row in historyRows" :key="row.id" class="border-b border-white/5">
                <td class="py-2 muted">{{ formatTime(row.started_at) }}</td>
                <td class="py-2">
                  <span class="tag">{{ row.trigger === 'schedule' ? '定时' : row.trigger === 'test' ? '测试' : row.trigger === 'import_file' ? '文件' : '手动' }}</span>
                </td>
                <td class="py-2" :class="historyStatusClass(row.status)">{{ historyStatusLabel(row.status) }}</td>
                <td class="py-2 muted">{{ row.http_status ?? '—' }}</td>
                <td class="py-2">
                  {{ row.items_found }} / {{ row.items_imported }} / {{ row.items_duplicate }} / {{ row.items_invalid }}
                </td>
                <td class="py-2 muted">{{ row.duration_ms }}ms</td>
                <td class="py-2" :class="row.error_code ? 'text-red-300' : 'muted'">
                  {{ row.error_code ?? '—' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </teleport>

    <!-- 文件导入弹窗 -->
    <teleport to="body">
      <div v-if="showImport" class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" @click.self="showImport = false">
        <div class="modal-panel w-[520px]">
          <h2 class="text-base font-semibold text-ink-100">导入本地代理文件</h2>
          <div class="mt-4 grid gap-3 text-sm">
            <label class="grid gap-1">
              <span class="muted">文件路径（TXT / CSV / JSON，≤2MB）</span>
              <input v-model="importPath" class="input" placeholder="D:\proxies.txt" />
            </label>
            <label class="grid gap-1">
              <span class="muted">格式</span>
              <select v-model="importFormat" class="input">
                <option value="auto">自动识别</option>
                <option value="txt">TXT</option>
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
              </select>
            </label>
            <div v-if="importResult" class="rounded-lg border border-white/10 bg-white/5 p-3 text-xs">
              <p>发现 {{ importResult.total }} 条 · 入库 {{ importResult.imported }} · 重复 {{ importResult.duplicate }} · 无效 {{ importResult.invalid }}</p>
              <p v-if="importResult.issues.length > 0" class="mt-1 text-amber-300">
                {{ importResult.issues.length }} 条解析问题（首条：第 {{ importResult.issues[0].line }} 行 {{ importResult.issues[0].message }}）
              </p>
            </div>
          </div>
          <div class="mt-4 flex justify-end gap-2">
            <button class="btn" @click="showImport = false">关闭</button>
            <button class="btn-primary" :disabled="importing || !importPath" @click="submitImport">
              {{ importing ? '导入中…' : '导入' }}
            </button>
          </div>
        </div>
      </div>
    </teleport>
  </div>
</template>
