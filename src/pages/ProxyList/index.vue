<script setup lang="ts">
/**
 * 代理管理页（TASK 02）。
 * 全部数据来自真实 IPC 命令（proxy_* / proxy_group_*），无模拟数据。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import {
  groupService, proxyService, sourceService,
  type ProxyGroup, type ProxyListFilter, type ProxyRecord,
  type ProxySort, type ProxySortField
} from '../../services/ipc'

/** 与 electron/sources/default-source.ts 的 DEFAULT_SOURCE_ID 保持一致。 */
const BUILTIN_SOURCE_ID = 'builtin-proxyscrape-csv'
import ProxyFormModal from './components/ProxyFormModal.vue'
import ProxyImportModal from './components/ProxyImportModal.vue'
import ProxyGroupModal from './components/ProxyGroupModal.vue'

const list = reactive({
  items: [] as ProxyRecord[],
  total: 0,
  page: 1,
  pageSize: 20
})
const groups = ref<ProxyGroup[]>([])
const loading = ref(false)
const error = ref<string | null>(null)

const filter = reactive<Required<Pick<ProxyListFilter, 'keyword' | 'protocol' | 'status' | 'group_id'>>>({
  keyword: '',
  protocol: '',
  status: '',
  group_id: ''
})
const selectedIds = ref<Set<string>>(new Set())
const allChecked = computed(
  () => list.items.length > 0 && list.items.every((p) => selectedIds.value.has(p.id))
)

/** 表头排序：全库 SQL 排序，切换表头即回到第 1 页重新拉取。 */
const sort = reactive<ProxySort>({ field: 'created_at', direction: 'desc' })
const DEFAULT_DESC_FIELDS = new Set<ProxySortField>(['created_at', 'last_checked_at', 'latency_ms', 'port'])
function toggleSort(field: ProxySortField): void {
  if (sort.field === field) {
    sort.direction = sort.direction === 'asc' ? 'desc' : 'asc'
  } else {
    sort.field = field
    sort.direction = DEFAULT_DESC_FIELDS.has(field) ? 'desc' : 'asc'
  }
  list.page = 1
  void load()
}
function sortIndicator(field: ProxySortField): string {
  return sort.field !== field ? '↕' : sort.direction === 'asc' ? '↑' : '↓'
}
function ariaSort(field: ProxySortField): 'none' | 'ascending' | 'descending' {
  return sort.field !== field ? 'none' : sort.direction === 'asc' ? 'ascending' : 'descending'
}
const columns: Array<{ field: ProxySortField; label: string }> = [
  { field: 'name', label: '名称' },
  { field: 'protocol', label: '协议' },
  { field: 'host', label: '地址' },
  { field: 'has_credentials', label: '凭据' },
  { field: 'status', label: '状态' },
  { field: 'latency_ms', label: '延迟' },
  { field: 'exit_ip', label: '出口 IP' },
  { field: 'group_name', label: '分组' },
  { field: 'country', label: '国家' },
  { field: 'remark', label: '备注' }
]

const showForm = ref(false)
const showImport = ref(false)
const showGroups = ref(false)
const editing = ref<ProxyRecord | null>(null)

/** 检测状态（TASK 03）：正在检测的代理 id、批量检测进行中、最近一次批量汇总。 */
const checkingIds = ref<Set<string>>(new Set())
const testingBatch = ref(false)
const lastCheckSummary = ref<{ total: number; alive: number; dead: number; at: string; verifyUrl: string } | null>(null)

/** 检测目标网址：填写后必须真实访问该网站成功才标注可用，留空则仅做协议握手。 */
const VERIFY_STORAGE_KEY = 'proxy-manager.verify-url'
const KEYWORD_STORAGE_KEY = 'proxy-manager.verify-keyword'
const DEFAULT_VERIFY_URL = 'http://www.baidu.com/'
const VERIFY_PRESETS = [
  { label: '百度', url: 'http://www.baidu.com/', keyword: '百度' },
  { label: '必应', url: 'https://www.bing.com/', keyword: 'Bing' },
  { label: 'ipify（含出口 IP）', url: 'http://api.ipify.org/', keyword: '' }
]
function loadStored(key: string, fallback: string): string {
  try {
    const stored = window.localStorage.getItem(key)
    return stored === null ? fallback : stored
  } catch {
    return fallback
  }
}
function saveStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // 隐私模式下不允许写入本地存储，忽略即可
  }
}
function loadInitialKeyword(url: string): string {
  const stored = (() => {
    try {
      return window.localStorage.getItem(KEYWORD_STORAGE_KEY)
    } catch {
      return null
    }
  })()
  if (stored !== null) return stored
  const preset = VERIFY_PRESETS.find((p) => p.url === url.trim())
  return preset ? preset.keyword : ''
}
const initialVerifyUrl = loadStored(VERIFY_STORAGE_KEY, DEFAULT_VERIFY_URL)
const verifyUrl = ref(initialVerifyUrl)
const verifyKeyword = ref(loadInitialKeyword(initialVerifyUrl))
watch(verifyUrl, (value) => saveStored(VERIFY_STORAGE_KEY, value))
watch(verifyKeyword, (value) => saveStored(KEYWORD_STORAGE_KEY, value))
function applyPreset(preset: { url: string; keyword: string }): void {
  verifyUrl.value = preset.url
  verifyKeyword.value = preset.keyword
}
function checkOptions(timeoutMs: number): { timeout_ms: number; verify_url?: string; verify_keyword?: string } {
  const raw = verifyUrl.value.trim()
  if (!raw) return { timeout_ms: timeoutMs }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`检测目标网址不合法：${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('检测目标网址仅支持 http/https')
  }
  const keyword = verifyKeyword.value.trim()
  return {
    timeout_ms: timeoutMs,
    verify_url: raw,
    ...(keyword ? { verify_keyword: keyword } : {})
  }
}

const totalPages = computed(() => Math.max(1, Math.ceil(list.total / list.pageSize)))
const hasFilter = computed(() => filter.keyword || filter.protocol || filter.status || filter.group_id)

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    const result = await proxyService.list({
      keyword: filter.keyword.trim() || undefined,
      protocol: filter.protocol || undefined,
      status: filter.status || undefined,
      group_id: filter.group_id || undefined
    }, { page: list.page, pageSize: list.pageSize }, { ...sort })
    list.items = result.items
    list.total = result.total
    // 清理已不存在的选中项
    const alive = new Set(result.items.map((p) => p.id))
    for (const id of [...selectedIds.value]) {
      if (!alive.has(id)) selectedIds.value.delete(id)
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    loading.value = false
  }
}

async function loadGroups(): Promise<void> {
  try {
    groups.value = await groupService.list()
  } catch {
    groups.value = []
  }
}

onMounted(() => {
  void load()
  void loadGroups()
})

watch(filter, () => {
  list.page = 1
  void load()
})

function toggleAll(): void {
  if (allChecked.value) {
    selectedIds.value = new Set()
  } else {
    selectedIds.value = new Set(list.items.map((p) => p.id))
  }
}

function toggle(id: string): void {
  const next = new Set(selectedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedIds.value = next
}

async function removeOne(proxy: ProxyRecord): Promise<void> {
  if (!window.confirm(`删除代理「${proxy.name}」？将同时删除其密钥库凭据。`)) return
  try {
    await proxyService.remove(proxy.id)
    await Promise.all([load(), loadGroups()])
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
}

async function removeSelected(): Promise<void> {
  const ids = [...selectedIds.value]
  if (ids.length === 0) return
  if (!window.confirm(`批量删除选中的 ${ids.length} 个代理？被引用的将跳过。`)) return
  try {
    const result = await proxyService.batchRemove(ids)
    if (result.skipped.length > 0) {
      window.alert(`${result.deleted} 个已删除；${result.skipped.length} 个被跳过（${result.skipped[0].message}）`)
    }
    await Promise.all([load(), loadGroups()])
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
}

async function exportSelected(): Promise<void> {
  const ids = [...selectedIds.value]
  try {
    const result = await proxyService.export(ids, 'txt', false)
    const blob = new Blob([result.content], { type: result.mime })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = result.filename
    link.click()
    URL.revokeObjectURL(url)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
}

function onSaved(): void {
  showForm.value = false
  editing.value = null
  void load()
  void loadGroups()
}

function onImported(): void {
  void load()
  void loadGroups()
}

/** 单条真实检测：真实握手 + 网站访问校验，完成后刷新列表（状态/延迟/出口 IP 来自数据库真实值）。 */
async function testOne(proxy: ProxyRecord): Promise<void> {
  if (checkingIds.value.has(proxy.id)) return
  const next = new Set(checkingIds.value)
  next.add(proxy.id)
  checkingIds.value = next
  error.value = null
  try {
    await proxyService.test(proxy.id, checkOptions(15000))
    await load()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    const done = new Set(checkingIds.value)
    done.delete(proxy.id)
    checkingIds.value = done
  }
}

/** 批量真实检测（选中项，默认并发 5）。 */
async function testSelected(): Promise<void> {
  const ids = [...selectedIds.value]
  if (ids.length === 0 || testingBatch.value || checkingAll.value) return
  testingBatch.value = true
  error.value = null
  try {
    const options = checkOptions(15000)
    const result = await proxyService.batchTest(ids, options)
    lastCheckSummary.value = {
      total: result.summary.total,
      alive: result.summary.alive,
      dead: result.summary.dead,
      at: new Date().toLocaleTimeString(),
      verifyUrl: options.verify_url ?? ''
    }
    await load()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    testingBatch.value = false
  }
}

/** 全量真实检测：分批拉取全库 ID → 每批真实握手，支持实时进度与中途停止。 */
const checkingAll = ref(false)
const stopAllRequested = ref(false)
const allProgress = ref<{ done: number; total: number; alive: number; dead: number } | null>(null)

async function collectAllIds(): Promise<string[]> {
  const ids: string[] = []
  const pageSize = 200
  for (let page = 1; ; page++) {
    const res = await proxyService.list({}, { page, pageSize }, { field: 'created_at', direction: 'desc' })
    ids.push(...res.items.map((p) => p.id))
    if (ids.length >= res.total || res.items.length < pageSize) break
  }
  return ids
}

async function testAll(): Promise<void> {
  if (checkingAll.value) {
    stopAllRequested.value = true
    return
  }
  if (testingBatch.value) return
  checkingAll.value = true
  stopAllRequested.value = false
  error.value = null
  try {
    const options = checkOptions(8000)
    const ids = await collectAllIds()
    let done = 0
    let alive = 0
    let dead = 0
    allProgress.value = { done: 0, total: ids.length, alive: 0, dead: 0 }
    const batchSize = 100
    for (let i = 0; i < ids.length && !stopAllRequested.value; i += batchSize) {
      const chunk = ids.slice(i, i + batchSize)
      const result = await proxyService.batchTest(chunk, options, 20)
      done += chunk.length
      alive += result.summary.alive
      dead += result.summary.dead
      allProgress.value = { done, total: ids.length, alive, dead }
      lastCheckSummary.value = {
        total: done, alive, dead, at: new Date().toLocaleTimeString(), verifyUrl: options.verify_url ?? ''
      }
      await load()
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    checkingAll.value = false
    stopAllRequested.value = false
    void load()
  }
}

/** 立即同步内置 CSV：绕过 CDN 缓存，按 host:port 过滤重复并清理过期节点。 */
const updating = ref(false)
const updateSummary = ref<string | null>(null)

async function updateFromCsv(): Promise<void> {
  if (updating.value) return
  updating.value = true
  error.value = null
  updateSummary.value = null
  try {
    const res = await sourceService.run(BUILTIN_SOURCE_ID, true, 'dedup_replace')
    if (res.status === 'failed' || res.status === 'blocked') {
      error.value = `更新代理失败：${res.error_code ?? ''} ${res.error_message ?? ''}`.trim()
    } else {
      updateSummary.value =
        `已同步最新 CSV（HTTP ${res.http_status ?? '—'}，${res.duration_ms}ms）：` +
        `发现 ${res.items_found} 条，去重/已存在 ${res.items_duplicate}，新增 ${res.items_imported}` +
        (res.items_removed !== undefined ? `，清理过期 ${res.items_removed}` : '') +
        (res.items_invalid > 0 ? `，无效 ${res.items_invalid}` : '')
    }
    await load()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    updating.value = false
  }
}

function statusLabel(proxy: ProxyRecord): { text: string; class: string } {
  switch (proxy.status) {
    case 'alive':
      return { text: '可用', class: 'text-emerald-300' }
    case 'dead':
      return { text: '失效', class: 'text-red-300' }
    case 'checking':
      return { text: '检测中', class: 'text-amber-300' }
    default:
      return { text: '未知', class: 'text-ink-400' }
  }
}
</script>

<template>
  <div class="mx-auto max-w-6xl">
    <div class="mb-4 flex items-end justify-between gap-4">
      <div class="min-w-0">
        <h2 class="text-lg font-semibold text-ink-100">代理管理</h2>
        <p class="mt-1 text-sm muted">共 {{ list.total }} 个节点</p>
      </div>
      <div class="flex shrink-0 gap-2">
        <button class="btn shrink-0 whitespace-nowrap" @click="showGroups = true">分组管理</button>
        <button class="btn shrink-0 whitespace-nowrap" @click="showImport = true">导入</button>
        <button class="btn shrink-0 whitespace-nowrap" :disabled="selectedIds.size === 0" @click="exportSelected">
          导出 TXT（{{ selectedIds.size }}）
        </button>
        <button class="btn-primary shrink-0 whitespace-nowrap" @click="editing = null; showForm = true">新建代理</button>
      </div>
    </div>

    <div class="card">
      <!-- 检测目标网址设置 -->
      <div class="mb-3 grid gap-2 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2">
        <div class="flex flex-wrap items-center gap-2">
          <span class="shrink-0 text-xs font-medium text-ink-200">检测目标网址</span>
          <input
            v-model="verifyUrl"
            class="input w-80 font-mono text-xs"
            placeholder="例如 http://www.baidu.com/（留空 = 仅协议握手）"
            spellcheck="false"
          />
          <button
            v-for="preset in VERIFY_PRESETS"
            :key="preset.url"
            class="btn shrink-0 whitespace-nowrap px-2 text-xs"
            :class="verifyUrl.trim() === preset.url ? 'border-brand-500/60 text-brand-200' : ''"
            @click="applyPreset(preset)"
          >
            {{ preset.label }}
          </button>
          <button class="btn shrink-0 whitespace-nowrap px-2 text-xs" :disabled="!verifyUrl" @click="verifyUrl = ''">
            清空
          </button>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <span class="shrink-0 text-xs font-medium text-ink-200">预期关键字</span>
          <input
            v-model="verifyKeyword"
            class="input w-56 text-xs"
            placeholder="可选，如 百度（拦截伪造 200 页面）"
            spellcheck="false"
          />
          <span class="text-xs muted">
            {{
              verifyUrl.trim()
                ? '已启用网站校验：必须通过该代理真实访问并返回 HTTP 2xx/3xx'
                  + (verifyKeyword.trim() ? `，且页面包含「${verifyKeyword.trim()}」` : '')
                  + ' 才标注可用，否则判失效。'
                : '未启用网站校验：仅完成协议握手即标注可用（可能打不开网页）。'
            }}
          </span>
        </div>
      </div>

      <!-- 筛选工具栏 -->
      <div class="mb-3 flex flex-wrap items-center gap-2">
        <input
          v-model="filter.keyword"
          class="input w-56"
          placeholder="搜索名称 / 主机 / 备注"
        />
        <select v-model="filter.protocol" class="input w-28">
          <option value="">全部协议</option>
          <option v-for="p in ['http', 'https', 'socks4', 'socks4a', 'socks5']" :key="p" :value="p">{{ p }}</option>
        </select>
        <select v-model="filter.status" class="input w-28">
          <option value="">全部状态</option>
          <option value="alive">可用</option>
          <option value="dead">失效</option>
          <option value="unknown">未知</option>
        </select>
        <select v-model="filter.group_id" class="input w-36">
          <option value="">全部分组</option>
          <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
        </select>
        <span class="ml-auto text-xs muted">已选 {{ selectedIds.size }} 项</span>
        <button class="btn" :disabled="selectedIds.size === 0 || testingBatch || checkingAll" @click="testSelected">
          {{ testingBatch ? '检测中…' : `批量检测（${selectedIds.size}）` }}
        </button>
        <button class="btn" :disabled="testingBatch" @click="testAll">
          {{ checkingAll ? (stopAllRequested ? '正在停止…' : '停止检测') : '检测所有代理' }}
        </button>
        <button class="btn" :disabled="updating" @click="updateFromCsv">
          {{ updating ? '更新中…' : '更新代理' }}
        </button>
        <button class="btn" :disabled="selectedIds.size === 0" @click="removeSelected">批量删除</button>
      </div>

      <!-- 最新 CSV 同步结果 -->
      <div
        v-if="updateSummary"
        class="mb-3 rounded-lg border border-emerald-400/20 bg-emerald-400/5 px-3 py-2 text-sm text-emerald-300"
      >
        {{ updateSummary }}
      </div>

      <!-- 全量检测进度 -->
      <div
        v-if="allProgress"
        class="mb-3 rounded-lg border border-sky-400/20 bg-sky-400/5 px-3 py-2 text-sm text-sky-300"
      >
        <div class="flex items-center justify-between">
          <span>
            全量检测：{{ allProgress.done }} / {{ allProgress.total }}（可用 {{ allProgress.alive }}、失效 {{ allProgress.dead }}）
          </span>
          <span>
            {{ checkingAll
              ? (stopAllRequested ? '正在停止（等待当前批完成）…' : '进行中（可点「停止检测」中止）')
              : '已结束' }}
          </span>
        </div>
        <div class="mt-2 h-1 w-full overflow-hidden rounded bg-white/10">
          <div
            class="h-full bg-sky-400 transition-all"
            :style="{ width: `${allProgress.total ? Math.round((allProgress.done / allProgress.total) * 100) : 0}%` }"
          ></div>
        </div>
      </div>

      <!-- 最近批量检测汇总 -->
      <div
        v-if="lastCheckSummary"
        class="mb-3 rounded-lg border border-emerald-400/20 bg-emerald-400/5 px-3 py-2 text-sm text-emerald-300"
      >
        最近批量检测（{{ lastCheckSummary.at }}）：{{ lastCheckSummary.total }} 个 —
        可用 {{ lastCheckSummary.alive }}、失效 {{ lastCheckSummary.dead }}
        <span v-if="lastCheckSummary.verifyUrl" class="ml-1 opacity-80">
          （校验目标 {{ lastCheckSummary.verifyUrl }}）
        </span>
      </div>

      <!-- 错误 / 加载 / 空态 -->
      <div v-if="error" class="mb-3 rounded-lg border border-red-400/20 bg-red-400/5 px-3 py-2 text-sm text-red-300">
        {{ error }}
      </div>
      <div v-if="loading" class="py-10 text-center text-sm muted">加载中…</div>
      <div v-else-if="list.items.length === 0" class="py-10 text-center text-sm muted">
        {{ hasFilter ? '没有符合筛选条件的代理。' : '还没有代理节点，点击「新建代理」或「导入」添加。' }}
      </div>

      <!-- 列表 -->
      <div v-else class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead>
            <tr class="border-b border-white/10 text-left text-xs muted">
              <th class="w-8 py-2">
                <input type="checkbox" :checked="allChecked" @change="toggleAll" />
              </th>
              <th
                v-for="col in columns"
                :key="col.field"
                class="cursor-pointer select-none whitespace-nowrap py-2 hover:text-ink-200"
                :class="sort.field === col.field ? 'text-ink-100' : ''"
                :aria-sort="ariaSort(col.field)"
                :title="`点击按${col.label}排序`"
                @click="toggleSort(col.field)"
              >
                {{ col.label }}<span class="ml-1 text-[10px]">{{ sortIndicator(col.field) }}</span>
              </th>
              <th class="w-44 py-2"></th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="proxy in list.items"
              :key="proxy.id"
              class="border-b border-white/5 hover:bg-white/[0.02]"
            >
              <td class="py-2">
                <input type="checkbox" :checked="selectedIds.has(proxy.id)" @change="toggle(proxy.id)" />
              </td>
              <td class="py-2 text-ink-100">
                <span :title="proxy.id">{{ proxy.name }}</span>
              </td>
              <td class="py-2"><span class="tag">{{ proxy.protocol }}</span></td>
              <td class="py-2 font-mono text-xs text-ink-300">{{ proxy.host }}:{{ proxy.port }}</td>
              <td class="py-2 text-xs">
                <span v-if="proxy.has_credentials" class="text-emerald-300">已存密钥库</span>
                <span v-else class="muted">—</span>
              </td>
              <td class="py-2 text-xs" :class="statusLabel(proxy).class">
                {{ checkingIds.has(proxy.id) ? '检测中' : statusLabel(proxy).text }}
              </td>
              <td class="py-2 font-mono text-xs text-ink-300">
                {{ proxy.latency_ms !== null ? `${proxy.latency_ms} ms` : '—' }}
              </td>
              <td class="py-2 font-mono text-xs text-ink-300" :title="proxy.exit_ip ?? ''">
                {{ proxy.exit_ip || '—' }}
              </td>
              <td class="py-2 text-xs">
                <span v-if="proxy.group_name" class="tag">{{ proxy.group_name }}</span>
                <span v-else class="muted">—</span>
              </td>
              <td class="py-2 text-xs muted">{{ proxy.country || '—' }}</td>
              <td class="max-w-[160px] truncate py-2 text-xs muted" :title="proxy.remark ?? ''">
                {{ proxy.remark || '—' }}
              </td>
              <td class="py-2 text-right">
                <button
                  class="btn mr-1 px-2 text-xs"
                  :disabled="checkingIds.has(proxy.id) || testingBatch || checkingAll"
                  @click="testOne(proxy)"
                >
                  {{ checkingIds.has(proxy.id) ? '检测中…' : '检测' }}
                </button>
                <button class="btn mr-1 px-2 text-xs" @click="editing = proxy; showForm = true">编辑</button>
                <button class="btn px-2 text-xs text-red-300" @click="removeOne(proxy)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 分页 -->
      <div v-if="totalPages > 1" class="mt-3 flex items-center justify-between text-xs muted">
        <span>第 {{ list.page }} / {{ totalPages }} 页，共 {{ list.total }} 条</span>
        <div class="flex gap-2">
          <button class="btn px-2 text-xs" :disabled="list.page <= 1" @click="list.page--; void load()">上一页</button>
          <button class="btn px-2 text-xs" :disabled="list.page >= totalPages" @click="list.page++; void load()">下一页</button>
        </div>
      </div>
    </div>

    <ProxyFormModal
      v-if="showForm"
      :proxy="editing"
      :groups="groups"
      @close="showForm = false; editing = null"
      @saved="onSaved"
    />
    <ProxyImportModal v-if="showImport" :groups="groups" @close="showImport = false" @imported="onImported" />
    <ProxyGroupModal v-if="showGroups" @close="showGroups = false" @changed="loadGroups" />
  </div>
</template>
