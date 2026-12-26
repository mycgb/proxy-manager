<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import {
  browserService,
  proxyService,
  localProxyService,
  IpcError,
  type BrowserInstance,
  type BrowserScanCandidate,
  type LocalProxyStatus,
  type ProxyRecord
} from '../../services/ipc'
import { onEvent } from '../../services/events'

const instances = ref<BrowserInstance[]>([])
const proxies = ref<ProxyRecord[]>([])
const listeners = ref<Record<string, LocalProxyStatus>>({})
const loading = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const busyId = ref<string | null>(null)

/* ---------- 新建 / 编辑 ---------- */
const showForm = ref(false)
const editingId = ref<string | null>(null)
const scanResults = ref<BrowserScanCandidate[]>([])
const scanning = ref(false)
const form = reactive({
  name: '',
  browser_type: 'chrome',
  executable_path: '',
  proxy_mode: 'manual',
  require_proxy: true,
  enabled: true
})

/* ---------- 绑定代理 ---------- */
type BindFilter = 'verified' | 'alive' | 'unknown' | 'dead' | 'all'
const bindTarget = ref<BrowserInstance | null>(null)
const bindProxyId = ref('')
const bindDropdownOpen = ref(false)
const bindKeyword = ref('')
const bindStatusFilter = ref<BindFilter>('verified')
const bindVerifying = ref(false)
const bindTestResult = ref<string | null>(null)

const allProxies = computed(() => proxies.value)
const selectedBindProxy = computed(() => allProxies.value.find((p) => p.id === bindProxyId.value) ?? null)
const proxyStatusCounts = computed(() => {
  let verified = 0
  let alive = 0
  let unknown = 0
  let dead = 0
  for (const p of allProxies.value) {
    if (p.status === 'alive') {
      alive++
      if (p.exit_ip) verified++
    } else if (p.status === 'dead') dead++
    else unknown++
  }
  return { verified, alive, unknown, dead, all: allProxies.value.length }
})
const statusTabs = computed(() => [
  { value: 'verified' as const, label: '已验证', count: proxyStatusCounts.value.verified },
  { value: 'alive' as const, label: '全部可用', count: proxyStatusCounts.value.alive },
  { value: 'unknown' as const, label: '未检测', count: proxyStatusCounts.value.unknown },
  { value: 'dead' as const, label: '失效', count: proxyStatusCounts.value.dead },
  { value: 'all' as const, label: '全部', count: proxyStatusCounts.value.all }
])
/** 已验证（真实 HTTP 出口 IP）> 仅握手 > 未检测 > 失效 */
function proxyRank(p: ProxyRecord): number {
  if (p.status === 'alive') return p.exit_ip ? 0 : 1
  if (p.status === 'dead') return 3
  return 2
}
const bindOptions = computed(() => {
  const keyword = bindKeyword.value.trim().toLowerCase()
  const filter = bindStatusFilter.value
  return allProxies.value
    .filter((p) => {
      if (filter === 'verified' && !(p.status === 'alive' && p.exit_ip)) return false
      if (filter === 'alive' && p.status !== 'alive') return false
      if (filter === 'unknown' && p.status !== 'unknown' && p.status !== 'checking') return false
      if (filter === 'dead' && p.status !== 'dead') return false
      if (!keyword) return true
      return [p.name, p.protocol, p.host, String(p.port), p.exit_ip, p.country, p.remark]
        .some((value) => value && String(value).toLowerCase().includes(keyword))
    })
    .sort((a, b) => {
      const rank = proxyRank(a) - proxyRank(b)
      if (rank !== 0) return rank
      const la = a.latency_ms ?? Number.MAX_SAFE_INTEGER
      const lb = b.latency_ms ?? Number.MAX_SAFE_INTEGER
      if (la !== lb) return la - lb
      return a.name.localeCompare(b.name, 'zh-CN')
    })
})

function proxyStatusBadge(proxy: ProxyRecord): { text: string; class: string; dot: string } {
  if (proxy.status === 'alive') {
    return proxy.exit_ip
      ? { text: '已验证', class: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300', dot: 'bg-emerald-400' }
      : { text: '仅握手', class: 'border-amber-400/30 bg-amber-400/10 text-amber-300', dot: 'bg-amber-400' }
  }
  if (proxy.status === 'dead') {
    return { text: '失效', class: 'border-red-400/30 bg-red-400/10 text-red-300', dot: 'bg-red-400' }
  }
  if (proxy.status === 'checking') {
    return { text: '检测中', class: 'border-amber-400/30 bg-amber-400/10 text-amber-300', dot: 'bg-amber-400' }
  }
  return { text: '未检测', class: 'border-white/10 bg-white/5 text-ink-400', dot: 'bg-ink-600' }
}

function formatCheckAge(iso: string | null): string {
  if (!iso) return '未检测'
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000))
  if (minutes < 1) return '刚刚检测'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

function boundProxyRecord(instance: BrowserInstance): ProxyRecord | null {
  return instance.bound_proxy
    ? allProxies.value.find((p) => p.id === instance.bound_proxy?.id) ?? null
    : null
}

const typeLabels: Record<string, string> = {
  chrome: 'Chrome',
  edge: 'Edge',
  firefox: 'Firefox',
  brave: 'Brave'
}

let unbindEvents: Array<() => void> = []

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    await refreshRuntime()
    await loadAllProxies()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    loading.value = false
  }
}

/** 仅刷新实例与本地代理运行态，用于后台轮询（不重复拉全量代理）。 */
async function refreshRuntime(): Promise<void> {
  try {
    instances.value = await browserService.list()
    await loadListeners()
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

function isAlreadyStoppedError(cause: unknown, keyword = '未在运行'): boolean {
  return cause instanceof IpcError && cause.code === 'INVALID_ARGUMENT' && cause.message.includes(keyword)
}

async function loadAllProxies(): Promise<void> {
  try {
    const pageSize = 200
    const first = await proxyService.list({}, { page: 1, pageSize })
    const items = [...first.items]
    const pages = Math.min(20, Math.ceil(first.total / pageSize))
    for (let page = 2; page <= pages; page++) {
      const next = await proxyService.list({}, { page, pageSize })
      items.push(...next.items)
    }
    proxies.value = items
  } catch {
    proxies.value = []
  }
}

async function loadListeners(): Promise<void> {
  try {
    const map: Record<string, LocalProxyStatus> = {}
    for (const item of await localProxyService.list()) {
      map[item.instance_id] = item
    }
    listeners.value = map
  } catch {
    listeners.value = {}
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}
void load()

function flash(message: string): void {
  notice.value = message
  window.setTimeout(() => {
    if (notice.value === message) notice.value = null
  }, 4000)
}

function errorMessage(cause: unknown): string {
  if (cause instanceof IpcError) return `${cause.code}: ${cause.message}`
  return cause instanceof Error ? cause.message : String(cause)
}

function openCreate(): void {
  editingId.value = null
  Object.assign(form, {
    name: '',
    browser_type: 'chrome',
    executable_path: '',
    proxy_mode: 'manual',
    require_proxy: true,
    enabled: true
  })
  showForm.value = true
}

function openEdit(instance: BrowserInstance): void {
  editingId.value = instance.id
  Object.assign(form, {
    name: instance.name,
    browser_type: instance.browser_type,
    executable_path: instance.executable_path,
    proxy_mode: instance.proxy_mode,
    require_proxy: instance.require_proxy,
    enabled: instance.enabled
  })
  showForm.value = true
}

async function scanBrowsers(): Promise<void> {
  scanning.value = true
  try {
    scanResults.value = await browserService.scan()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    scanning.value = false
  }
}

function applyScan(candidate: BrowserScanCandidate): void {
  form.browser_type = candidate.browser_type
  form.executable_path = candidate.executable_path
  if (!form.name) form.name = `${candidate.name} 实例`
}

async function submitForm(): Promise<void> {
  error.value = null
  try {
    const input = {
      name: form.name,
      browser_type: form.browser_type,
      executable_path: form.executable_path,
      proxy_mode: form.proxy_mode,
      require_proxy: form.require_proxy,
      enabled: form.enabled
    }
    if (editingId.value) {
      await browserService.update(editingId.value, input)
      flash('实例已更新')
    } else {
      await browserService.add(input)
      flash('实例已创建')
    }
    showForm.value = false
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

async function toggleEnabled(instance: BrowserInstance): Promise<void> {
  try {
    await browserService.update(instance.id, { enabled: !instance.enabled })
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

async function createProfile(instance: BrowserInstance): Promise<void> {
  busyId.value = instance.id
  try {
    await browserService.createProfile(instance.id, `${instance.name} - 副本`)
    flash('已派生新 Profile 实例')
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busyId.value = null
  }
}

async function removeInstance(instance: BrowserInstance): Promise<void> {
  if (!window.confirm(`删除实例「${instance.name}」？受管 Profile 目录将一并删除。`)) return
  busyId.value = instance.id
  try {
    await browserService.remove(instance.id)
    flash('实例已删除')
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busyId.value = null
  }
}

async function startInstance(instance: BrowserInstance): Promise<void> {
  busyId.value = instance.id
  error.value = null
  try {
    const result = await browserService.start(instance.id)
    flash(
      `${result.degraded ? '⚠ 已禁用浏览器沙箱降级启动 — ' : ''}已启动（PID ${result.pid}，${result.proxy_used ? '经代理转发' : '直连'}）${result.warning ? `：${result.warning}` : ''}`
    )
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busyId.value = null
  }
}

async function stopInstance(instance: BrowserInstance): Promise<void> {
  busyId.value = instance.id
  error.value = null
  try {
    const result = await browserService.stop(instance.id)
    flash(`已停止（运行 ${result.uptime_seconds}s）`)
    await load()
  } catch (cause) {
    if (isAlreadyStoppedError(cause)) {
      flash('浏览器已不在运行，状态已刷新')
      await refreshRuntime()
    } else {
      error.value = errorMessage(cause)
    }
  } finally {
    busyId.value = null
  }
}

function openBind(instance: BrowserInstance): void {
  bindTarget.value = instance
  bindProxyId.value = instance.bound_proxy?.id ?? ''
  bindStatusFilter.value = 'verified'
  bindKeyword.value = ''
  bindDropdownOpen.value = false
  bindTestResult.value = null
}

/* ---------- 本地代理（TASK 04/05） ---------- */
const failoverTarget = ref<BrowserInstance | null>(null)
const failoverLoading = ref(false)
const failoverError = ref<string | null>(null)
const failoverGeneration = ref(0)
const failoverKeyword = ref('')
const failoverForm = reactive({
  mode: 'manual' as 'direct' | 'manual' | 'auto',
  auto_failover: false,
  candidates: [] as string[]
})
/** 故障转移只使用检测通过的可用代理（与后端 tryFailover 过滤口径一致）。 */
const currentBoundProxyId = computed(() => failoverTarget.value?.bound_proxy?.id ?? null)
const failoverAliveIds = computed(
  () => new Set(allProxies.value.filter((p) => p.status === 'alive').map((p) => p.id))
)
const failoverOptions = computed(() => {
  const keyword = failoverKeyword.value.trim().toLowerCase()
  return allProxies.value
    .filter((p) => {
      if (p.status !== 'alive' || p.id === currentBoundProxyId.value) return false
      if (!keyword) return true
      return [p.name, p.protocol, p.host, String(p.port), p.exit_ip, p.country]
        .some((value) => value && String(value).toLowerCase().includes(keyword))
    })
    .sort((a, b) => {
      const rank = proxyRank(a) - proxyRank(b)
      if (rank !== 0) return rank
      const la = a.latency_ms ?? Number.MAX_SAFE_INTEGER
      const lb = b.latency_ms ?? Number.MAX_SAFE_INTEGER
      if (la !== lb) return la - lb
      return a.name.localeCompare(b.name, 'zh-CN')
    })
})
const staleFailoverCandidates = computed(() =>
  failoverForm.candidates.filter(
    (id) =>
      id !== 'direct' &&
      (!failoverAliveIds.value.has(id) || id === currentBoundProxyId.value)
  )
)
function pruneStaleFailoverCandidates(): void {
  failoverForm.candidates = failoverForm.candidates.filter(
    (id) =>
      id === 'direct' ||
      (failoverAliveIds.value.has(id) && id !== currentBoundProxyId.value)
  )
}

async function startListener(instance: BrowserInstance): Promise<void> {
  busyId.value = instance.id
  error.value = null
  try {
    await localProxyService.start(instance.id)
    flash(`本地代理已启动：127.0.0.1:${instance.local_port}（浏览器指向本地入口，切换上游无需改浏览器配置）`)
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busyId.value = null
  }
}

async function stopListener(instance: BrowserInstance): Promise<void> {
  busyId.value = instance.id
  error.value = null
  try {
    await localProxyService.stop(instance.id)
    flash('本地代理已停止')
    await load()
  } catch (cause) {
    if (isAlreadyStoppedError(cause, '本地代理未在运行')) {
      flash('本地代理已不在运行，状态已刷新')
      await refreshRuntime()
    } else {
      error.value = errorMessage(cause)
    }
  } finally {
    busyId.value = null
  }
}

async function restartListener(instance: BrowserInstance): Promise<void> {
  busyId.value = instance.id
  try {
    await localProxyService.restart(instance.id)
    flash('本地代理已重启')
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busyId.value = null
  }
}

async function openFailover(instance: BrowserInstance): Promise<void> {
  failoverTarget.value = instance
  failoverLoading.value = true
  failoverError.value = null
  failoverKeyword.value = ''
  error.value = null
  try {
    const binding = await localProxyService.getBinding(instance.id)
    failoverForm.mode = binding.route?.mode ?? (instance.proxy_mode as 'direct' | 'manual' | 'auto')
    failoverForm.auto_failover = binding.route?.auto_failover ?? false
    failoverForm.candidates = [...(binding.route?.failover_candidates ?? [])]
    failoverGeneration.value = binding.route?.generation ?? 0
  } catch (cause) {
    error.value = errorMessage(cause)
    failoverTarget.value = null
  } finally {
    failoverLoading.value = false
  }
}

async function submitFailover(): Promise<void> {
  const target = failoverTarget.value
  if (!target) return
  failoverLoading.value = true
  failoverError.value = null
  error.value = null
  try {
    // 只提交当前可用的候选；必须展开为普通数组，Vue Proxy 无法被 Electron IPC 结构化克隆
    const candidates = [
      ...new Set(
        failoverForm.candidates.filter(
          (id) =>
            id === 'direct' ||
            (failoverAliveIds.value.has(id) && id !== currentBoundProxyId.value)
        )
      )
    ]
    const binding = await localProxyService.setMode(target.id, failoverForm.mode, {
      auto_failover: failoverForm.auto_failover,
      failover_candidates: candidates,
      expected_generation: failoverGeneration.value
    })
    failoverGeneration.value = binding.route?.generation ?? failoverGeneration.value
    flash(`路由已更新（mode=${binding.route?.mode}，generation ${binding.route?.generation}）`)
    failoverTarget.value = null
    await load()
  } catch (cause) {
    const message = errorMessage(cause)
    failoverError.value = message
    error.value = message
  } finally {
    failoverLoading.value = false
  }
}

function toggleCandidate(proxyId: string): void {
  const idx = failoverForm.candidates.indexOf(proxyId)
  if (idx === -1) failoverForm.candidates.push(proxyId)
  else failoverForm.candidates.splice(idx, 1)
}

async function testSelectedProxy(): Promise<boolean> {
  if (!bindProxyId.value) return false
  bindVerifying.value = true
  bindTestResult.value = null
  try {
    const { result } = await proxyService.test(bindProxyId.value, { timeout_ms: 8000, detect_exit_ip: true })
    await loadAllProxies()
    if (result.status !== 'alive') {
      bindTestResult.value = `实测失败：${result.errorMessage ?? result.errorCode ?? '代理不可用'}`
      return false
    }
    bindTestResult.value = result.exitIp
      ? `实测通过 · 出口 IP ${result.exitIp} · 延迟 ${result.latencyMs ?? '未知'}ms`
      : '仅握手通过（未取到出口 IP，可能打不开网页），建议换一条'
    return true
  } catch (cause) {
    bindTestResult.value = `实测异常：${errorMessage(cause)}`
    return false
  } finally {
    bindVerifying.value = false
  }
}

async function submitBind(): Promise<void> {
  const target = bindTarget.value
  if (!target) return
  if (target.require_proxy && !bindProxyId.value) return
  error.value = null
  if (bindProxyId.value) {
    // 免费代理失效很快：绑定前做一次真实握手 + 出口 IP 实测，避免绑上刚过期的代理
    const ok = await testSelectedProxy()
    if (!ok) {
      error.value = bindTestResult.value ?? '绑定前实测未通过，请换一条代理'
      return
    }
  }
  try {
    if (bindProxyId.value) {
      await browserService.bindProxy(target.id, bindProxyId.value, target.route_generation)
      flash(`代理已绑定${bindTestResult.value ? `（${bindTestResult.value}）` : ''}`)
    } else {
      await browserService.unbindProxy(target.id, target.route_generation)
      flash('已解绑（direct 模式）')
    }
    bindTarget.value = null
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
    bindTarget.value = null
  }
}

function uptimeLabel(instance: BrowserInstance): string {
  if (!instance.running || instance.uptime_seconds === null) return ''
  const minutes = Math.floor(instance.uptime_seconds / 60)
  return minutes > 0 ? `${minutes}m ${instance.uptime_seconds % 60}s` : `${instance.uptime_seconds}s`
}

let pollTimer: number | null = null

onMounted(() => {
  unbindEvents = [
    onEvent('browser:started', () => void load()),
    onEvent('browser:stopped', () => void load()),
    onEvent('route:changed', () => void load())
  ]
  // 浏览器可能自行关闭而不触发事件，定期同步运行态避免按钮停留在过期的「停止」
  pollTimer = window.setInterval(() => {
    const active = instances.value.some((item) => item.running) ||
      Object.values(listeners.value).some((item) => item.running)
    if (active) void refreshRuntime()
  }, 3000)
})
onUnmounted(() => {
  for (const off of unbindEvents) off()
  unbindEvents = []
  if (pollTimer !== null) window.clearInterval(pollTimer)
  pollTimer = null
})
</script>

<template>
  <div class="flex h-full flex-col gap-4 overflow-y-auto p-6">
    <div class="flex items-start justify-between gap-4">
      <div class="min-w-0">
        <h1 class="text-lg font-semibold text-ink-100">浏览器管理</h1>
        <p class="mt-1 text-sm muted">
          扫描本机浏览器、独立 Profile、Chromium/Firefox 启动器与代理绑定路由。强制代理实例未绑定代理时拒绝启动。
        </p>
      </div>
      <div class="flex shrink-0 gap-2">
        <button class="btn whitespace-nowrap" @click="load">刷新</button>
        <button class="btn-primary whitespace-nowrap" @click="openCreate">新建实例</button>
      </div>
    </div>

    <div v-if="notice" class="rounded-lg border border-brand-500/30 bg-brand-500/10 px-3 py-2 text-sm text-brand-200">
      {{ notice }}
    </div>
    <div v-if="error" class="rounded-lg border border-red-400/20 bg-red-400/5 px-3 py-2 text-sm text-red-300">
      {{ error }}
    </div>

    <div v-if="loading" class="py-10 text-center text-sm muted">加载中…</div>

    <div v-else-if="instances.length === 0" class="card py-12 text-center">
      <p class="text-sm muted">还没有浏览器实例。新建一个，或先点「扫描」查看本机可用的浏览器。</p>
    </div>

    <div v-else class="grid gap-3">
      <article v-for="instance in instances" :key="instance.id" class="card !p-4">
        <!-- 第一行：名称 + 状态徽章 -->
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="whitespace-nowrap text-base font-semibold text-ink-100">{{ instance.name }}</h2>
          <span class="tag whitespace-nowrap">{{ typeLabels[instance.browser_type] ?? instance.browser_type }}</span>
          <span
            class="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-0.5 text-xs"
            :class="instance.running
              ? 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300'
              : 'border-white/10 bg-white/5 text-ink-400'"
          >
            <span class="h-1.5 w-1.5 rounded-full" :class="instance.running ? 'bg-emerald-400' : 'bg-ink-600'"></span>
            {{ instance.running ? `运行中 · PID ${instance.pid}` : '已停止' }}
          </span>
          <span
            v-if="instance.require_proxy"
            class="tag whitespace-nowrap"
            :class="instance.bound_proxy ? 'border-emerald-400/30 text-emerald-300' : 'border-amber-400/30 text-amber-300'"
          >
            {{ instance.bound_proxy ? '强制代理 ✓' : '强制代理 · 未绑定' }}
          </span>
          <span v-if="!instance.enabled" class="tag whitespace-nowrap">已停用</span>
        </div>

        <!-- 第二行：实例信息 -->
        <div class="mt-3 grid gap-1 rounded-lg border border-white/5 bg-black/20 px-3 py-2 text-xs">
          <div class="flex flex-wrap items-center gap-x-5 gap-y-1">
            <span class="muted">本地端口 <span class="font-mono text-ink-200">{{ instance.local_port }}</span></span>
            <span class="muted">
              代理
              <span class="text-ink-200">
                {{
                  instance.bound_proxy
                    ? `${instance.bound_proxy.name}（${instance.bound_proxy.protocol}://${instance.bound_proxy.host}:${instance.bound_proxy.port}）`
                    : instance.proxy_mode === 'direct'
                      ? 'direct 直连'
                      : '未绑定'
                }}
              </span>
              <template v-if="boundProxyRecord(instance)">
                <span
                  class="ml-1.5 inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px]"
                  :class="proxyStatusBadge(boundProxyRecord(instance)!).class"
                >
                  <span class="h-1.5 w-1.5 rounded-full" :class="proxyStatusBadge(boundProxyRecord(instance)!).dot"></span>
                  {{ proxyStatusBadge(boundProxyRecord(instance)!).text }}
                </span>
                <span class="ml-1" :class="formatCheckAge(boundProxyRecord(instance)!.last_checked_at).includes('分钟') ? 'text-amber-300' : ''">
                  {{ formatCheckAge(boundProxyRecord(instance)!.last_checked_at) }}
                </span>
              </template>
            </span>
            <span v-if="instance.running" class="muted">已运行 <span class="text-ink-200">{{ uptimeLabel(instance) }}</span></span>
          </div>
          <p class="truncate font-mono text-ink-400/70" :title="instance.executable_path">{{ instance.executable_path }}</p>
        </div>
        <p
          v-if="boundProxyRecord(instance)?.status === 'dead' || (boundProxyRecord(instance)?.status === 'alive' && !boundProxyRecord(instance)?.exit_ip)"
          class="mt-2 rounded-md border border-amber-400/20 bg-amber-400/5 px-2.5 py-1.5 text-xs text-amber-300"
        >
          当前绑定的代理{{ boundProxyRecord(instance)?.status === 'dead' ? '已检测失效' : '仅握手通过，未验证 HTTP 数据转发' }}，浏览器可能无法打开网站。点「绑定代理」重选并实测。
        </p>

        <p
          v-if="listeners[instance.id]?.running"
          class="mt-2 rounded-md border border-emerald-400/20 bg-emerald-400/5 px-2.5 py-1.5 text-xs text-emerald-300"
        >
          本地代理运行中：{{ listeners[instance.id].host }}:{{ listeners[instance.id].port }}
          · 活动连接 {{ listeners[instance.id].connections }}
          · ↑{{ formatBytes(listeners[instance.id].bytes_up) }} ↓{{ formatBytes(listeners[instance.id].bytes_down) }}
          <span v-if="listeners[instance.id].total_connections > 0">
            （累计 {{ listeners[instance.id].total_connections }} 条）
          </span>
        </p>
        <p
          v-else-if="listeners[instance.id] && listeners[instance.id].last_error"
          class="mt-2 text-xs text-red-300"
        >
          本地代理错误：{{ listeners[instance.id].last_error }}
        </p>

        <!-- 第三行：分组操作栏 -->
        <div class="mt-3 flex flex-wrap items-center gap-1.5 border-t border-white/5 pt-3">
          <div class="flex flex-wrap items-center gap-1.5">
            <button
              v-if="!listeners[instance.id]?.running"
              class="action-primary"
              :disabled="busyId === instance.id || !instance.enabled"
              @click="startListener(instance)"
            >
              启动本地代理
            </button>
            <button
              v-else
              class="action-btn"
              :disabled="busyId === instance.id"
              @click="stopListener(instance)"
            >
              停止本地代理
            </button>
            <button
              v-if="listeners[instance.id]?.running"
              class="action-btn"
              :disabled="busyId === instance.id"
              @click="restartListener(instance)"
            >
              重启
            </button>
          </div>

          <span class="mx-1 h-4 w-px bg-white/10"></span>

          <div class="flex flex-wrap items-center gap-1.5">
            <button
              v-if="!instance.running"
              class="action-primary"
              :disabled="busyId === instance.id || !instance.enabled"
              @click="startInstance(instance)"
            >
              启动浏览器
            </button>
            <button
              v-else
              class="action-danger"
              :disabled="busyId === instance.id"
              @click="stopInstance(instance)"
            >
              停止浏览器
            </button>
          </div>

          <span class="mx-1 h-4 w-px bg-white/10"></span>

          <div class="flex flex-wrap items-center gap-1.5">
            <button class="action-btn" @click="openBind(instance)">绑定代理</button>
            <button class="action-btn" @click="openFailover(instance)">路由 / 故障转移</button>
          </div>

          <span class="mx-1 h-4 w-px bg-white/10"></span>

          <div class="flex flex-wrap items-center gap-1.5">
            <button class="action-btn" :disabled="busyId === instance.id || instance.running" @click="createProfile(instance)">
              派生 Profile
            </button>
            <button class="action-btn" @click="openEdit(instance)">编辑</button>
            <button class="action-btn" :disabled="instance.running" @click="toggleEnabled(instance)">
              {{ instance.enabled ? '停用' : '启用' }}
            </button>
            <button class="action-danger" :disabled="instance.running" @click="removeInstance(instance)">删除</button>
          </div>
        </div>
      </article>
    </div>

    <!-- 新建 / 编辑弹窗 -->
    <teleport to="body">
      <div v-if="showForm" class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" @click.self="showForm = false">
        <div class="modal-panel max-h-[85vh] w-[600px] overflow-y-auto">
          <div class="flex items-center justify-between">
            <h2 class="text-base font-semibold text-ink-100">{{ editingId ? '编辑实例' : '新建浏览器实例' }}</h2>
            <button class="btn px-2" @click="showForm = false">✕</button>
          </div>
          <div class="mt-4 grid gap-3 text-sm">
            <div class="rounded-lg border border-white/10 bg-white/5 p-3">
              <div class="flex items-center justify-between">
                <span class="muted">扫描本机浏览器</span>
                <button class="btn" :disabled="scanning" @click="scanBrowsers">
                  {{ scanning ? '扫描中…' : '扫描' }}
                </button>
              </div>
              <div v-if="scanResults.length > 0" class="mt-2 grid gap-1">
                <button
                  v-for="candidate in scanResults"
                  :key="candidate.executable_path"
                  class="btn justify-start text-left text-xs"
                  @click="applyScan(candidate)"
                >
                  {{ candidate.name }} — {{ candidate.executable_path }}
                </button>
              </div>
              <p v-else-if="!scanning" class="mt-2 text-xs text-ink-400/70">
                点击扫描后，从结果中选择一个填入下方表单。
              </p>
            </div>
            <label class="grid gap-1">
              <span class="muted">名称</span>
              <input v-model="form.name" class="input" placeholder="如：店铺账号 1" />
            </label>
            <div class="grid grid-cols-2 gap-3">
              <label class="grid gap-1">
                <span class="muted">浏览器类型</span>
                <select v-model="form.browser_type" class="input">
                  <option value="chrome">Chrome</option>
                  <option value="edge">Edge</option>
                  <option value="firefox">Firefox</option>
                  <option value="brave">Brave</option>
                </select>
              </label>
              <label class="grid gap-1">
                <span class="muted">代理模式</span>
                <select v-model="form.proxy_mode" class="input">
                  <option value="manual">manual（按绑定代理）</option>
                  <option value="direct">direct（直连）</option>
                </select>
              </label>
            </div>
            <label class="grid gap-1">
              <span class="muted">可执行文件路径</span>
              <input v-model="form.executable_path" class="input font-mono" placeholder="C:\Program Files\...\chrome.exe" />
            </label>
            <label class="flex items-center gap-2">
              <input v-model="form.require_proxy" type="checkbox" />
              <span class="muted">强制代理（未绑定代理时禁止启动，防止真实 IP 泄漏）</span>
            </label>
            <label class="flex items-center gap-2">
              <input v-model="form.enabled" type="checkbox" />
              <span class="muted">启用</span>
            </label>
          </div>
          <div class="mt-4 flex justify-end gap-2">
            <button class="btn" @click="showForm = false">取消</button>
            <button class="btn-primary" @click="submitForm">{{ editingId ? '保存' : '创建' }}</button>
          </div>
        </div>
      </div>
    </teleport>

    <!-- 绑定代理弹窗 -->
    <teleport to="body">
      <div v-if="bindTarget" class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" @click.self="bindTarget = null">
        <div class="modal-panel flex max-h-[88vh] w-[640px] flex-col overflow-y-auto">
          <div class="flex items-start justify-between gap-3">
            <div>
              <h2 class="text-base font-semibold text-ink-100">绑定代理 — {{ bindTarget.name }}</h2>
              <p class="mt-1 text-xs muted">
                当前路由 generation {{ bindTarget.route_generation }}。保存时以该版本提交，过期会拒绝（ROUTE_VERSION_CONFLICT）。
                <span v-if="listeners[bindTarget.id]?.running">
                  本地代理运行中：切换后新连接立即使用新代理（热切换），已建立连接不受影响。
                </span>
              </p>
            </div>
            <button class="btn px-2" @click="bindTarget = null">✕</button>
          </div>

          <div
            v-if="bindTarget.require_proxy"
            class="mt-3 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-300"
          >
            该实例已启用「强制代理」，必须选择一条代理，不能解绑为直连。
          </div>

          <div class="mt-4">
            <div class="flex items-center justify-between text-sm">
              <span class="text-ink-200">选择代理</span>
              <span class="text-xs muted">共 {{ proxyStatusCounts.all }} 条 · 已验证 {{ proxyStatusCounts.verified }} 条</span>
            </div>

            <!-- 下拉触发器：显示名称与状态 -->
            <button
              type="button"
              class="mt-2 flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-sm transition"
              :class="bindDropdownOpen ? 'border-brand-500/60 bg-brand-500/10' : 'border-white/10 bg-black/20 hover:bg-white/5'"
              @click="bindDropdownOpen = !bindDropdownOpen"
            >
              <span v-if="selectedBindProxy" class="flex min-w-0 items-center gap-2">
                <span
                  class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px]"
                  :class="proxyStatusBadge(selectedBindProxy).class"
                >
                  <span class="h-1.5 w-1.5 rounded-full" :class="proxyStatusBadge(selectedBindProxy).dot"></span>
                  {{ proxyStatusBadge(selectedBindProxy).text }}
                </span>
                <span class="truncate font-medium text-ink-100">{{ selectedBindProxy.name }}</span>
                <span class="shrink-0 font-mono text-xs muted">
                  {{ selectedBindProxy.protocol }}://{{ selectedBindProxy.host }}:{{ selectedBindProxy.port }}
                </span>
              </span>
              <span v-else class="muted">{{ bindTarget.require_proxy ? '请选择一条可用代理' : '未选择（直连）' }}</span>
              <span class="shrink-0 text-xs muted">{{ bindDropdownOpen ? '▲' : '▼' }}</span>
            </button>

            <!-- 展开的搜索 + 状态筛选 + 列表 -->
            <div v-if="bindDropdownOpen" class="mt-2 rounded-lg border border-white/10 bg-[#101218] p-2">
              <div class="flex flex-wrap items-center gap-2">
                <input
                  v-model="bindKeyword"
                  class="input min-w-[180px] flex-1 text-xs"
                  placeholder="搜索名称 / 地址 / 出口 IP / 国家…"
                />
                <div class="flex flex-wrap gap-1">
                  <button
                    v-for="tab in statusTabs"
                    :key="tab.value"
                    type="button"
                    class="whitespace-nowrap rounded-md border px-2 py-1 text-xs transition"
                    :class="bindStatusFilter === tab.value
                      ? 'border-brand-500/50 bg-brand-500/20 text-brand-200'
                      : 'border-white/10 bg-white/5 text-ink-400 hover:bg-white/10'"
                    @click="bindStatusFilter = tab.value"
                  >
                    {{ tab.label }} {{ tab.count }}
                  </button>
                </div>
              </div>

              <div class="mt-2 max-h-60 overflow-y-auto rounded-md border border-white/5">
                <p v-if="bindOptions.length === 0" class="px-3 py-6 text-center text-xs muted">
                  没有符合条件的代理，试试切换状态筛选或清空搜索词
                </p>
                <button
                  v-for="proxy in bindOptions.slice(0, 300)"
                  :key="proxy.id"
                  type="button"
                  class="flex w-full items-center gap-2 border-b border-white/5 px-2.5 py-2 text-left text-xs transition hover:bg-white/5"
                  :class="bindProxyId === proxy.id ? 'bg-brand-500/15' : ''"
                  @click="bindProxyId = proxy.id; bindDropdownOpen = false"
                >
                  <span
                    class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px]"
                    :class="proxyStatusBadge(proxy).class"
                  >
                    <span class="h-1.5 w-1.5 rounded-full" :class="proxyStatusBadge(proxy).dot"></span>
                    {{ proxyStatusBadge(proxy).text }}
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="flex items-center gap-2">
                      <span class="truncate font-medium text-ink-100">{{ proxy.name }}</span>
                      <span class="shrink-0 font-mono text-ink-400">{{ proxy.protocol }}://{{ proxy.host }}:{{ proxy.port }}</span>
                    </span>
                    <span class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-ink-400/70">
                      <span v-if="proxy.latency_ms !== null">{{ proxy.latency_ms }} ms</span>
                      <span v-if="proxy.exit_ip">出口 {{ proxy.exit_ip }}</span>
                      <span v-if="proxy.country">{{ proxy.country }}</span>
                      <span :class="formatCheckAge(proxy.last_checked_at).includes('小时') || formatCheckAge(proxy.last_checked_at).includes('天') ? 'text-amber-300' : ''">
                        {{ formatCheckAge(proxy.last_checked_at) }}
                      </span>
                    </span>
                  </span>
                  <span v-if="bindProxyId === proxy.id" class="shrink-0 text-brand-400">✓</span>
                </button>
              </div>
              <p v-if="bindOptions.length > 300" class="mt-1 text-[11px] muted">
                列表仅显示前 300 条，输入关键词可缩小范围
              </p>
            </div>
          </div>

          <p class="mt-2 text-[11px] muted">
            「已验证」= 真实 HTTP 请求取到出口 IP；「仅握手」只完成 CONNECT/SOCKS 握手，可能打不开网页。免费代理失效很快，保存前会自动实测一次。
          </p>
          <p v-if="bindTestResult" class="mt-2 text-xs" :class="bindTestResult.includes('失败') || bindTestResult.includes('异常') || bindTestResult.includes('仅握手') ? 'text-red-300' : 'text-emerald-300'">
            {{ bindTestResult }}
          </p>

          <div class="mt-4 flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="action-btn"
                :disabled="!bindProxyId || bindVerifying"
                @click="testSelectedProxy"
              >
                {{ bindVerifying ? '实测中…' : '实测所选' }}
              </button>
              <button
                v-if="!bindTarget.require_proxy"
                type="button"
                class="action-btn"
                :disabled="bindVerifying"
                @click="bindProxyId = ''; bindDropdownOpen = false; bindTestResult = null"
              >
                清空（改用直连）
              </button>
            </div>
            <div class="flex gap-2">
              <button class="btn" :disabled="bindVerifying" @click="bindTarget = null">取消</button>
              <button
                class="btn-primary"
                :disabled="bindVerifying || (bindTarget.require_proxy && !bindProxyId)"
                @click="submitBind"
              >
                {{ bindVerifying ? '实测中…' : '保存并绑定' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </teleport>
    <!-- 路由 / 故障转移弹窗（TASK 05） -->
    <teleport to="body">
      <div
        v-if="failoverTarget && !failoverLoading"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
        @click.self="failoverTarget = null"
      >
        <div class="modal-panel w-[560px]">
          <h2 class="text-base font-semibold text-ink-100">路由与故障转移 — {{ failoverTarget.name }}</h2>
          <p class="mt-1 text-xs muted">
            当前路由 generation {{ failoverGeneration }}；保存时使用真实数据库快照，过期会拒绝（ROUTE_VERSION_CONFLICT）。
          </p>
          <div class="mt-4 grid gap-3 text-sm">
            <label class="grid gap-1">
              <span class="muted">路由模式</span>
              <select v-model="failoverForm.mode" class="input">
                <option value="manual">manual（按绑定代理转发）</option>
                <option value="auto">auto（绑定代理 + 自动故障转移）</option>
                <option value="direct" :disabled="failoverTarget.require_proxy">
                  direct（直连，仅不强制代理时可用）
                </option>
              </select>
            </label>
            <label class="flex items-center gap-2">
              <input v-model="failoverForm.auto_failover" type="checkbox" />
              <span class="muted">自动故障转移（当前代理失效时按候选列表切换，仅限本实例）</span>
            </label>
            <div class="grid gap-1.5">
              <div class="flex items-center justify-between gap-2">
                <span class="muted">故障转移候选（仅可用代理，按顺序尝试）</span>
                <span class="text-xs text-ink-300">
                  已选 {{ failoverForm.candidates.filter((id) => (failoverAliveIds.has(id) && id !== currentBoundProxyId) || id === 'direct').length }} 条
                </span>
              </div>
              <input
                v-model="failoverKeyword"
                class="input text-xs"
                placeholder="搜索可用代理（名称 / 地址 / 出口 IP / 国家）"
                spellcheck="false"
              />
              <div class="grid max-h-52 gap-1 overflow-y-auto rounded-lg border border-white/10 p-2">
                <label
                  v-for="proxy in failoverOptions.slice(0, 300)"
                  :key="proxy.id"
                  class="flex items-center gap-2 text-xs"
                >
                  <input
                    type="checkbox"
                    :checked="failoverForm.candidates.includes(proxy.id)"
                    @change="toggleCandidate(proxy.id)"
                  />
                  <span
                    class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px]"
                    :class="proxyStatusBadge(proxy).class"
                  >
                    <span class="h-1.5 w-1.5 rounded-full" :class="proxyStatusBadge(proxy).dot"></span>
                    {{ proxyStatusBadge(proxy).text }}
                  </span>
                  <span class="truncate">{{ proxy.name }}（{{ proxy.protocol }}://{{ proxy.host }}:{{ proxy.port }}）</span>
                  <span v-if="proxy.latency_ms !== null" class="shrink-0 font-mono text-[11px] text-ink-400/70">
                    {{ proxy.latency_ms }}ms
                  </span>
                </label>
                <p v-if="failoverOptions.length === 0" class="text-xs muted">
                  {{ allProxies.length === 0 ? '还没有代理，先到代理列表添加。' : '没有匹配的可用代理，可换关键词或先到代理管理页检测。' }}
                </p>
                <p v-else-if="failoverOptions.length > 300" class="text-[11px] muted">
                  仅显示前 300 条可用代理，可用上方搜索框缩小范围。
                </p>
              </div>
              <div
                v-if="staleFailoverCandidates.length > 0"
                class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-400/30 bg-amber-400/10 px-2 py-1.5 text-xs text-amber-300"
              >
                <span>已保存的 {{ staleFailoverCandidates.length }} 条候选已失效或为当前绑定代理，不会参与轮换。</span>
                <button type="button" class="action-btn" @click="pruneStaleFailoverCandidates">
                  清理失效候选
                </button>
              </div>
              <p class="text-xs text-ink-400/70">
                仅检测通过的可用代理参与故障转移，单次连接最多尝试 5 条；require_proxy 实例不会自动切直连。
              </p>
            </div>
          </div>
          <p v-if="failoverError" class="mt-3 rounded-md border border-red-400/30 bg-red-400/10 px-2 py-1.5 text-xs text-red-300">
            {{ failoverError }}
          </p>
          <div class="mt-4 flex justify-end gap-2">
            <button class="btn" @click="failoverTarget = null">取消</button>
            <button class="btn-primary" :disabled="failoverLoading" @click="submitFailover">保存路由</button>
          </div>
        </div>
      </div>
    </teleport>
  </div>
</template>

<style scoped>
.action-btn {
  @apply whitespace-nowrap rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs text-ink-100 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40;
}
.action-primary {
  @apply whitespace-nowrap rounded-lg border border-brand-500/40 bg-brand-600/80 px-2.5 py-1.5 text-xs text-white transition hover:bg-brand-500/80 disabled:cursor-not-allowed disabled:opacity-40;
}
.action-danger {
  @apply whitespace-nowrap rounded-lg border border-red-400/20 bg-red-400/5 px-2.5 py-1.5 text-xs text-red-300 transition hover:bg-red-400/15 disabled:cursor-not-allowed disabled:opacity-40;
}
</style>
