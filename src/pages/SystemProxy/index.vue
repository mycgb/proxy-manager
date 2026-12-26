<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import {
  proxyService,
  systemProxyService,
  IpcError,
  type ProxyRecord,
  type SystemProxyRestoreConfirm,
  type SystemProxyRestoreResult,
  type SystemProxyStatus
} from '../../services/ipc'
import { onEvent } from '../../services/events'

const status = ref<SystemProxyStatus | null>(null)
const proxies = ref<ProxyRecord[]>([])
const loading = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)

/* ---------- 启用表单 ---------- */
const enableProxyId = ref('')
const bypassText = ref('')
const showBypass = ref(false)

/* ---------- 恢复漂移确认 ---------- */
const restoreConfirm = ref<SystemProxyRestoreConfirm | null>(null)

const upstreamProxies = computed(() =>
  proxies.value.filter((p) => p.protocol !== 'https' && !p.has_credentials)
)
const selectedProxy = computed(() =>
  upstreamProxies.value.find((p) => p.id === enableProxyId.value) ?? null
)
const generation = computed(() => status.value?.record.generation ?? 0)

const platformLabels: Record<string, string> = {
  windows: 'Windows（WinINET 用户级代理）',
  macos: 'macOS（networksetup 网络服务）',
  linux: 'Linux（GNOME gsettings）'
}

let offEvents: Array<() => void> = []
let lastLocalWriteAt = 0
let refreshTimer: number | undefined

/** 仅刷新平台状态（写命令已返回最新状态，无需再额外读取一次）。 */
async function loadStatus(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    status.value = await systemProxyService.get()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    loading.value = false
  }
}

async function load(): Promise<void> {
  await loadStatus()
  try {
    const list = await proxyService.list()
    proxies.value = list.items
    if (!enableProxyId.value && upstreamProxies.value.length > 0) {
      enableProxyId.value = upstreamProxies.value[0].id
    }
  } catch {
    proxies.value = []
  }
}
void load()

/** 外部触发的系统代理变更事件：防抖刷新，忽略本页刚刚发起的写操作。 */
function scheduleRefresh(): void {
  if (Date.now() - lastLocalWriteAt < 3000) return
  if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined
    void loadStatus()
  }, 200)
}

function flash(message: string): void {
  notice.value = message
  window.setTimeout(() => {
    if (notice.value === message) notice.value = null
  }, 6000)
}

function errorMessage(cause: unknown): string {
  if (cause instanceof IpcError) return `${cause.code}: ${cause.message}`
  return cause instanceof Error ? cause.message : String(cause)
}

function parseBypass(): string[] | undefined {
  const raw = bypassText.value
    .split(/[;\n]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  return raw.length > 0 ? raw : undefined
}

async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
  busy.value = true
  error.value = null
  try {
    const result = await fn()
    lastLocalWriteAt = Date.now()
    return result
  } catch (cause) {
    error.value = errorMessage(cause)
    return undefined
  } finally {
    busy.value = false
  }
}

function doEnable(): void {
  if (!enableProxyId.value) {
    error.value = '请先选择上游代理'
    return
  }
  void run(async () => {
    const result = await systemProxyService.enable(
      enableProxyId.value,
      generation.value,
      parseBypass()
    )
    status.value = result.status
    flash(
      `系统代理已启用，指向 ${selectedProxyLabel.value}。原配置已备份：${result.backup_summary}`
    )
  })
}

async function doDisable(): Promise<void> {
  await run(async () => {
    const result = await systemProxyService.disable(generation.value)
    status.value = result.status
    flash(`系统代理已禁用，已恢复原配置：${result.restored_summary}`)
  })
}

async function doSwitch(): Promise<void> {
  if (!enableProxyId.value) return
  await run(async () => {
    const result = await systemProxyService.switchProxy(enableProxyId.value, generation.value)
    status.value = result.status
    flash(`已切换上游：${selectedProxyLabel.value}`)
  })
}

async function doBackup(): Promise<void> {
  await run(async () => {
    const result = await systemProxyService.backup()
    flash(`已重新备份当前系统配置：${result.snapshot.summary}`)
    await loadStatus()
  })
}

async function doRestore(force: boolean): Promise<void> {
  await run(async () => {
    const result = await systemProxyService.restore(force, generation.value)
    if ('needs_confirm' in result && result.needs_confirm) {
      restoreConfirm.value = result
      return
    }
    const restored = result as SystemProxyRestoreResult
    restoreConfirm.value = null
    status.value = restored.status
    flash(
      `已恢复原始配置：${restored.backup_summary}` +
        (restored.drift ? `（覆盖了 ${restored.drift_fields.length} 处外部改动）` : '')
    )
  })
}

function doRecoveryRestore(): void {
  void doRestore(true)
}

const selectedProxyLabel = computed(() => {
  const proxy = selectedProxy.value
  if (proxy) return `${proxy.name}（${proxy.protocol}://${proxy.host}:${proxy.port}）`
  const bound = status.value?.record.upstream
  return bound ? `${bound.name}（${bound.protocol}://${bound.host}:${bound.port}）` : ''
})

function rawEntries(raw: Record<string, string | null> | undefined): Array<[string, string]> {
  if (!raw) return []
  return Object.entries(raw).map(([key, value]) => [key, value === null ? '（未设置）' : value])
}

onMounted(() => {
  offEvents = [onEvent('system:proxy-changed', scheduleRefresh)]
})
onUnmounted(() => {
  for (const off of offEvents) off()
  offEvents = []
  if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
})
</script>

<template>
  <div class="flex h-full flex-col gap-4 overflow-y-auto p-6">
    <div class="flex items-center justify-between">
      <div>
        <h1 class="text-lg font-semibold text-ink-100">系统代理</h1>
        <p class="mt-1 text-sm muted">
          读取 / 启用 / 禁用 / 恢复操作系统代理。启用前自动备份原始配置；应用正常退出时自动恢复。
        </p>
      </div>
      <button class="btn" :disabled="busy" @click="load">刷新</button>
    </div>

    <div v-if="notice" class="rounded-lg border border-brand-500/30 bg-brand-500/10 px-3 py-2 text-sm text-brand-200">
      {{ notice }}
    </div>
    <div v-if="error" class="rounded-lg border border-red-400/20 bg-red-400/5 px-3 py-2 text-sm text-red-300">
      {{ error }}
    </div>

    <!-- 异常退出恢复提示 -->
    <div
      v-if="status?.recovery_required"
      class="rounded-lg border border-amber-400/30 bg-amber-400/10 px-4 py-3 text-sm text-amber-200"
    >
      <div class="font-medium">检测到系统代理残留</div>
      <p class="mt-1 text-xs text-amber-200/80">{{ status.recovery_message }}</p>
      <div class="mt-3 flex gap-2">
        <button class="btn-primary" :disabled="busy" @click="doRecoveryRestore">恢复原始配置</button>
        <button class="btn" :disabled="busy" @click="load">暂不处理</button>
      </div>
    </div>

    <div v-if="loading" class="py-10 text-center text-sm muted">加载中…</div>

    <template v-else-if="status">
      <!-- 平台支持与当前配置 -->
      <div class="card">
        <div class="flex items-start justify-between gap-4">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="font-medium text-ink-100">当前系统配置</span>
              <span class="tag">{{ platformLabels[status.platform] ?? status.platform }}</span>
              <span
                class="tag"
                :class="status.supported ? 'border-emerald-400/30 text-emerald-300' : 'border-amber-400/30 text-amber-300'"
              >
                {{ status.supported ? '支持管理' : '不支持' }}
              </span>
              <span
                class="tag"
                :class="status.record.enabled ? 'border-brand-400/40 text-brand-200' : ''"
              >
                {{ status.record.enabled ? '已启用' : '未启用' }}
              </span>
              <span
                v-if="status.drift"
                class="tag border-amber-400/30 text-amber-300"
                title="系统设置在本应用之外被修改过"
              >
                检测到外部改动
              </span>
            </div>
            <p class="mt-1.5 text-xs muted">{{ status.capabilities }}</p>
            <p v-if="!status.supported" class="mt-1 text-xs text-amber-300">
              原因：{{ status.unsupported_reason }}
            </p>
          </div>
          <div class="flex shrink-0 gap-2">
            <button class="btn" :disabled="busy || !status.supported" @click="doBackup">重新备份</button>
          </div>
        </div>
        <div v-if="status.current" class="mt-3 rounded-lg border border-white/10 bg-white/5 p-3">
          <p class="text-xs muted">当前值（核验）</p>
          <p class="mt-1 text-xs text-ink-200">{{ status.current.summary }}</p>
          <div class="mt-2 grid gap-x-6 gap-y-1 text-xs text-ink-400 sm:grid-cols-2">
            <div v-for="[key, value] in rawEntries(status.current.raw)" :key="key" class="truncate">
              <span class="muted">{{ key }}：</span>{{ value }}
            </div>
          </div>
        </div>
      </div>

      <!-- 启用 / 操作区 -->
      <div class="card">
        <div class="flex items-center justify-between">
          <span class="font-medium text-ink-100">上游代理</span>
          <span class="text-xs muted">generation {{ generation }}</span>
        </div>

        <template v-if="!status.record.enabled">
          <p class="mt-2 text-xs muted">
            选择一个代理作为系统代理上游。启用后系统流量将经过该代理；应用退出时自动恢复原配置。
          </p>
          <div class="mt-3 flex flex-wrap items-end gap-3">
            <label class="grid min-w-[260px] flex-1 gap-1">
              <span class="muted">代理</span>
              <select v-model="enableProxyId" class="input">
                <option value="" disabled>选择代理…</option>
                <option v-for="proxy in upstreamProxies" :key="proxy.id" :value="proxy.id">
                  {{ proxy.name }}（{{ proxy.protocol }}://{{ proxy.host }}:{{ proxy.port }}）
                </option>
              </select>
            </label>
            <button class="btn" @click="showBypass = !showBypass">
              {{ showBypass ? '收起绕过列表' : '绕过列表设置' }}
            </button>
            <button class="btn-primary" :disabled="busy || !status.supported || !enableProxyId" @click="doEnable">
              启用系统代理
            </button>
          </div>
          <div v-if="showBypass" class="mt-3">
            <label class="grid gap-1">
              <span class="muted">绕过列表（分号或换行分隔，留空用默认本机+内网段）</span>
              <textarea
                v-model="bypassText"
                class="input min-h-[64px] font-mono text-xs"
                placeholder="<local>;localhost;127.*;10.*;192.168.*"
              ></textarea>
            </label>
          </div>
        </template>

        <template v-else>
          <p class="mt-2 text-xs muted">
            当前指向：<span class="text-ink-200">{{ selectedProxyLabel }}</span>
            <span v-if="status.record.has_backup"> · 原配置已备份（{{ status.record.backup_taken_at }}）</span>
          </p>
          <div class="mt-3 flex flex-wrap items-end gap-3">
            <label class="grid min-w-[260px] flex-1 gap-1">
              <span class="muted">切换到</span>
              <select v-model="enableProxyId" class="input">
                <option v-for="proxy in upstreamProxies" :key="proxy.id" :value="proxy.id">
                  {{ proxy.name }}（{{ proxy.protocol }}://{{ proxy.host }}:{{ proxy.port }}）
                </option>
              </select>
            </label>
            <button class="btn" :disabled="busy || !enableProxyId" @click="doSwitch">切换代理</button>
            <button class="btn text-red-300" :disabled="busy" @click="doDisable">禁用并恢复</button>
          </div>
        </template>

        <div
          v-if="status.record.has_backup"
          class="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-2"
        >
          <span class="text-xs muted">
            备份存在（{{ status.record.backup_taken_at }}）。恢复将只写回备份记录的字段。
          </span>
          <button class="btn text-xs" :disabled="busy" @click="doRestore(false)">恢复原始配置</button>
        </div>
      </div>
    </template>

    <!-- 漂移确认弹窗 -->
    <teleport to="body">
      <div
        v-if="restoreConfirm"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
        @click.self="restoreConfirm = null"
      >
        <div class="modal-panel w-[480px]">
          <h2 class="text-base font-semibold text-ink-100">恢复系统代理配置</h2>
          <p class="mt-2 text-sm text-amber-200">{{ restoreConfirm.message }}</p>
          <p class="mt-2 text-xs muted">
            备份内容：{{ restoreConfirm.backup_summary }}
          </p>
          <p class="mt-1 text-xs muted">
            被外部修改的字段：{{ restoreConfirm.drift_fields.join('、') }}
          </p>
          <div class="mt-4 flex justify-end gap-2">
            <button class="btn" @click="restoreConfirm = null">取消</button>
            <button class="btn-primary" :disabled="busy" @click="doRestore(true)">覆盖并恢复</button>
          </div>
        </div>
      </div>
    </teleport>
  </div>
</template>
