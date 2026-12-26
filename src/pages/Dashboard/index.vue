<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useAppStore } from '../../stores/app'
import { monitorService, type MonitorOverview } from '../../services/ipc'

const store = useAppStore()
const info = computed(() => store.info)

const overview = ref<MonitorOverview | null>(null)
const overviewLoading = ref(false)
const overviewError = ref<string | null>(null)
let pollTimer: number | null = null

async function loadOverview(): Promise<void> {
  overviewLoading.value = true
  overviewError.value = null
  try {
    overview.value = await monitorService.overview()
  } catch (error) {
    overviewError.value = error instanceof Error ? error.message : String(error)
  } finally {
    overviewLoading.value = false
  }
}

onMounted(() => {
  void loadOverview()
  // 快照轮询：重新拉取真实快照，不依赖事件补齐（规格 §10）
  pollTimer = window.setInterval(() => void loadOverview(), 15000)
})
onUnmounted(() => {
  if (pollTimer !== null) window.clearInterval(pollTimer)
})

const envRows = computed(() => {
  if (!info.value) return []
  const i = info.value
  return [
    ['平台 / 架构', `${i.platform} / ${i.arch}`],
    ['Electron', i.electronVersion],
    ['Node（主进程）', i.nodeVersion],
    ['数据库文件', i.dbPath],
    ['日志目录', i.logDir],
    ['启动时间', i.startedAt],
    ['已注册命令', `${i.commands.length} 个`]
  ]
})

function fmtBytes(n: number): string {
  if (n === 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function fmtTime(iso: string): string {
  return iso.replace('T', ' ').slice(5, 19)
}

const severityClass = (severity: string): string =>
  severity === 'error'
    ? 'text-red-300'
    : severity === 'warning'
      ? 'text-amber-300'
      : 'text-sky-300'
</script>

<template>
  <div class="mx-auto max-w-5xl">
    <div class="mb-5">
      <h2 class="text-lg font-semibold text-ink-100">仪表盘</h2>
      <p class="mt-1 text-sm muted">
        所有指标来自真实检测与数据库快照，带时间戳；无数据来源的指标如实显示为空。
      </p>
    </div>

    <div v-if="overviewLoading && !overview" class="card text-sm muted">正在读取监控快照…</div>
    <div v-else-if="overviewError" class="card border-red-400/20 bg-red-400/5 text-sm text-red-300">
      监控快照读取失败：{{ overviewError }}
      <button class="btn mt-3" @click="loadOverview">重试</button>
    </div>

    <template v-else-if="overview">
      <div class="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <div class="card">
          <div class="card-title">代理节点</div>
          <div class="mt-2 text-2xl font-semibold text-ink-100">{{ overview.proxies.total }}</div>
          <div class="mt-1 text-xs muted">
            <span class="text-emerald-300">可用 {{ overview.proxies.alive }}</span>
            · <span class="text-red-300">不可用 {{ overview.proxies.dead }}</span>
            · 未检 {{ overview.proxies.unchecked }}
          </div>
        </div>
        <div class="card">
          <div class="card-title">浏览器实例</div>
          <div class="mt-2 text-2xl font-semibold text-ink-100">
            {{ overview.browsers.running }}<span class="text-sm muted"> / {{ overview.browsers.total }}</span>
          </div>
          <div class="mt-1 text-xs muted">运行中 / 总数</div>
        </div>
        <div class="card">
          <div class="card-title">系统代理</div>
          <div class="mt-2 text-lg" :class="overview.system_proxy.enabled ? 'text-emerald-300' : 'text-ink-100'">
            {{ overview.system_proxy.enabled ? '已启用' : '未启用' }}
          </div>
          <div class="mt-1 truncate text-xs muted" :title="overview.system_proxy.upstream ?? ''">
            {{ overview.system_proxy.upstream ?? '未绑定上游' }}
          </div>
        </div>
        <div class="card">
          <div class="card-title">活跃连接</div>
          <div class="mt-2 text-2xl font-semibold text-ink-100">{{ overview.active_sessions }}</div>
          <div class="mt-1 text-xs muted">本地代理会话（TASK 04 接入后产生）</div>
        </div>
      </div>

      <div class="card mt-4">
        <div class="mb-2 flex items-center justify-between">
          <div class="card-title">流量（本地代理实际转发字节）</div>
          <span class="text-xs muted">快照时间 {{ fmtTime(overview.checked_at) }}</span>
        </div>
        <div v-if="overview.traffic.has_data" class="flex flex-wrap gap-6 text-sm text-ink-100">
          <span>上行：{{ fmtBytes(overview.traffic.bytes_up) }}</span>
          <span>下行：{{ fmtBytes(overview.traffic.bytes_down) }}</span>
          <span>连接数：{{ overview.traffic.connections }}</span>
        </div>
        <div v-else class="text-sm muted">
          {{ overview.traffic.note }}
        </div>
      </div>

      <div class="card mt-4">
        <div class="card-title">延迟（最近检测）</div>
        <div class="mt-2 flex flex-wrap items-center gap-6 text-sm text-ink-100">
          <span>
            最近：<span class="font-mono">{{ overview.latency.last_ms !== null ? `${overview.latency.last_ms} ms` : '—' }}</span>
          </span>
          <span>
            平均：<span class="font-mono">{{ overview.latency.avg_ms !== null ? `${overview.latency.avg_ms} ms` : '—' }}</span>
          </span>
          <span class="text-xs muted">样本 {{ overview.latency.sample_count }} 条 · 口径：{{ overview.latency.basis }}</span>
        </div>
        <div v-if="overview.latency.sample_count === 0" class="mt-1 text-xs muted">
          尚无检测记录：在「代理管理」页对任意代理执行「检测」后，这里会出现真实延迟数据。
        </div>
      </div>

      <div class="card mt-4">
        <div class="mb-3 flex items-center justify-between">
          <div class="card-title">最近网络事件</div>
          <button class="btn" :disabled="overviewLoading" @click="loadOverview">刷新</button>
        </div>
        <div v-if="overview.recent_events.length === 0" class="text-sm muted">
          暂无事件。浏览器启动/停止、代理检测、系统代理变更、采集异常等操作会在这里记录（全部脱敏）。
        </div>
        <div v-else class="divide-y divide-white/5">
          <div v-for="event in overview.recent_events.slice(0, 8)" :key="event.id" class="flex items-start gap-3 py-2 text-sm">
            <span class="w-32 shrink-0 font-mono text-xs muted">{{ fmtTime(event.created_at) }}</span>
            <span class="w-20 shrink-0 text-xs" :class="severityClass(event.severity)">{{ event.severity }}</span>
            <span class="w-44 shrink-0 truncate font-mono text-xs text-ink-200">{{ event.event_type }}</span>
            <span class="text-xs text-ink-100">{{ event.message }}</span>
          </div>
        </div>
      </div>
    </template>

    <div v-if="store.loading && !info" class="card mt-4 text-sm muted">正在读取主进程快照…</div>
    <template v-else-if="info">
      <div class="card mt-4">
        <div class="mb-3 flex items-center justify-between">
          <div class="card-title">运行环境</div>
          <button class="btn" @click="store.load()">刷新快照</button>
        </div>
        <div class="grid grid-cols-1 gap-x-8 sm:grid-cols-2">
          <div
            v-for="[label, value] in envRows"
            :key="label"
            class="flex items-center justify-between gap-3 border-b border-white/5 py-2 text-sm"
          >
            <span class="muted shrink-0">{{ label }}</span>
            <span class="truncate font-mono text-xs text-ink-100" :title="value">{{ value }}</span>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
