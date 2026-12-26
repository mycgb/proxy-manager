<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import * as echarts from 'echarts'
import {
  monitorService,
  proxyService,
  type DnsCheckItem,
  type ExitIpRow,
  type LatencyPoint,
  type MonitorOverview,
  type WebRtcCheckResult
} from '../../services/ipc'

const overview = ref<MonitorOverview | null>(null)
const pageError = ref<string | null>(null)

// 延迟历史
const proxies = ref<Array<{ id: string; name: string }>>([])
const latencyProxyId = ref('')
const latencyRange = ref('24h')
const latencyRows = ref<LatencyPoint[]>([])
const latencySummary = ref<{ avg_ms: number | null; min_ms: number | null; max_ms: number | null; sample_count: number } | null>(null)
const latencyBasis = ref('')
const latencyLoading = ref(false)
const latencyError = ref<string | null>(null)
let chart: echarts.ECharts | null = null
const chartEl = ref<HTMLDivElement | null>(null)

// 出口 IP 历史
const exitIpRows = ref<ExitIpRow[]>([])
const exitIpLoading = ref(false)
const exitIpError = ref<string | null>(null)

// DNS 检测
const dnsHostsText = ref('www.baidu.com, github.com')
const dnsRunning = ref(false)
const dnsError = ref<string | null>(null)
const dnsItems = ref<DnsCheckItem[] | null>(null)

// WebRTC 检测
const webrtcRunning = ref(false)
const webrtcError = ref<string | null>(null)
const webrtcResult = ref<WebRtcCheckResult | null>(null)

// 流量
const trafficRange = ref('24h')
const trafficGroupBy = ref<'instance' | 'proxy' | 'time'>('instance')

async function loadBase(): Promise<void> {
  pageError.value = null
  try {
    overview.value = await monitorService.overview()
    const page = await proxyService.list({}, { page: 1, pageSize: 200 })
    proxies.value = page.items.map((r) => ({ id: r.id, name: r.name }))
    if (!latencyProxyId.value && proxies.value.length > 0) latencyProxyId.value = proxies.value[0].id
  } catch (error) {
    pageError.value = error instanceof Error ? error.message : String(error)
  }
}

async function loadLatency(): Promise<void> {
  if (!latencyProxyId.value) return
  latencyLoading.value = true
  latencyError.value = null
  try {
    const result = await monitorService.latency(latencyProxyId.value, latencyRange.value)
    latencyRows.value = result.rows
    latencySummary.value = result.summary
    latencyBasis.value = result.basis
    renderChart()
  } catch (error) {
    latencyError.value = error instanceof Error ? error.message : String(error)
    latencyRows.value = []
  } finally {
    latencyLoading.value = false
  }
}

async function loadExitIp(): Promise<void> {
  if (!latencyProxyId.value) return
  exitIpLoading.value = true
  exitIpError.value = null
  try {
    const result = await monitorService.exitIp(latencyProxyId.value)
    exitIpRows.value = result.rows
  } catch (error) {
    exitIpError.value = error instanceof Error ? error.message : String(error)
  } finally {
    exitIpLoading.value = false
  }
}

function renderChart(): void {
  if (!chartEl.value) return
  if (!chart) chart = echarts.init(chartEl.value)
  chart.setOption({
    backgroundColor: 'transparent',
    tooltip: { trigger: 'axis' },
    grid: { left: 48, right: 16, top: 16, bottom: 28 },
    xAxis: {
      type: 'category',
      data: latencyRows.value.map((r) => r.checked_at.replace('T', ' ').slice(5, 19)),
      axisLabel: { color: '#9aa4b2', fontSize: 10 },
      axisLine: { lineStyle: { color: '#3a4150' } }
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: '#9aa4b2', formatter: '{value} ms' },
      splitLine: { lineStyle: { color: '#2a3040' } }
    },
    series: [
      {
        type: 'line',
        data: latencyRows.value.map((r) => r.latency_ms),
        smooth: true,
        symbol: 'circle',
        symbolSize: 5,
        lineStyle: { color: '#4d9fff' },
        itemStyle: { color: '#4d9fff' },
        areaStyle: { color: 'rgba(77,159,255,0.12)' }
      }
    ]
  })
}

watch([latencyProxyId, latencyRange], () => {
  void loadLatency()
  void loadExitIp()
})

async function runDns(): Promise<void> {
  dnsRunning.value = true
  dnsError.value = null
  dnsItems.value = null
  try {
    const hosts = dnsHostsText.value
      .split(/[,;\s]+/)
      .map((h) => h.trim())
      .filter((h) => h.length > 0)
    const result = await monitorService.dnsCheck(hosts)
    dnsItems.value = result.items
  } catch (error) {
    dnsError.value = error instanceof Error ? error.message : String(error)
  } finally {
    dnsRunning.value = false
  }
}

async function runWebrtc(): Promise<void> {
  webrtcRunning.value = true
  webrtcError.value = null
  webrtcResult.value = null
  try {
    webrtcResult.value = await monitorService.webrtcCheck()
  } catch (error) {
    webrtcError.value = error instanceof Error ? error.message : String(error)
  } finally {
    webrtcRunning.value = false
  }
}

function fmtTime(iso: string): string {
  return iso.replace('T', ' ').slice(5, 19)
}

let resizeHandler: (() => void) | null = null
onMounted(async () => {
  await loadBase()
  await loadLatency()
  await loadExitIp()
  resizeHandler = () => chart?.resize()
  window.addEventListener('resize', resizeHandler)
})
onUnmounted(() => {
  if (resizeHandler) window.removeEventListener('resize', resizeHandler)
  chart?.dispose()
  chart = null
})
</script>

<template>
  <div class="mx-auto max-w-5xl">
    <div class="mb-5">
      <h2 class="text-lg font-semibold text-ink-100">监控中心</h2>
      <p class="mt-1 text-sm muted">
        流量、连接、延迟、出口 IP 与 DNS / WebRTC 检查。数据全部来自真实检测与转发，带时间戳。
      </p>
    </div>

    <div v-if="pageError" class="card border-red-400/20 bg-red-400/5 text-sm text-red-300">
      数据加载失败：{{ pageError }}
    </div>

    <!-- 延迟历史 -->
    <div class="card">
      <div class="mb-3 flex flex-wrap items-center gap-3">
        <div class="card-title">延迟历史</div>
        <select v-model="latencyProxyId" class="input min-w-48 text-xs">
          <option v-for="p in proxies" :key="p.id" :value="p.id">{{ p.name }}</option>
        </select>
        <select v-model="latencyRange" class="input text-xs">
          <option value="1h">最近 1 小时</option>
          <option value="24h">最近 24 小时</option>
          <option value="7d">最近 7 天</option>
          <option value="30d">最近 30 天</option>
        </select>
        <span v-if="latencySummary && latencySummary.sample_count > 0" class="text-xs muted">
          均值 {{ latencySummary.avg_ms }}ms · 最低 {{ latencySummary.min_ms }}ms · 最高 {{ latencySummary.max_ms }}ms
        </span>
      </div>
      <div v-if="latencyError" class="text-sm text-red-300">{{ latencyError }}</div>
      <div v-else-if="latencyRows.length === 0" class="py-6 text-center text-sm muted">
        {{ latencyProxyId ? '该时间范围内无检测记录（先在代理管理页执行检测）' : '尚无代理可选' }}
      </div>
      <div v-show="latencyRows.length > 0" ref="chartEl" class="h-64 w-full" />
      <div class="mt-1 text-xs muted">口径：{{ latencyBasis }}</div>
    </div>

    <!-- 出口 IP 历史 -->
    <div class="card mt-4">
      <div class="card-title">出口 IP 检测历史（{{ proxies.find((p) => p.id === latencyProxyId)?.name ?? '—' }}）</div>
      <div v-if="exitIpError" class="mt-2 text-sm text-red-300">{{ exitIpError }}</div>
      <div v-else-if="exitIpRows.length === 0" class="mt-2 text-sm muted">该代理暂无出口 IP 检测记录。</div>
      <table v-else class="mt-2 w-full text-xs">
        <thead>
          <tr class="border-b border-white/10 text-left muted">
            <th class="py-2">时间</th>
            <th class="py-2">出口 IP</th>
            <th class="py-2">检测端点</th>
            <th class="py-2">目标往返</th>
            <th class="py-2">状态</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, i) in exitIpRows" :key="i" class="border-b border-white/5">
            <td class="py-2 font-mono">{{ fmtTime(row.checked_at) }}</td>
            <td class="py-2 font-mono text-ink-100">{{ row.exit_ip ?? '—' }}</td>
            <td class="py-2 font-mono muted">{{ row.exit_ip_endpoint ?? '未记录' }}</td>
            <td class="py-2 font-mono">{{ row.latency_ms !== null ? `${row.latency_ms}ms` : '—' }}</td>
            <td class="py-2" :class="row.status === 'alive' ? 'text-emerald-300' : 'text-red-300'">{{ row.status }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- DNS 检测 -->
    <div class="card mt-4">
      <div class="card-title">DNS 检测（本机系统 DNS 真实解析）</div>
      <div class="mt-2 flex flex-wrap items-center gap-2">
        <input v-model="dnsHostsText" class="input min-w-64 flex-1 text-xs" placeholder="逗号分隔的域名" />
        <button class="btn" :disabled="dnsRunning" @click="runDns">
          {{ dnsRunning ? '检测中…' : '执行检测' }}
        </button>
      </div>
      <div v-if="dnsError" class="mt-2 text-sm text-red-300">{{ dnsError }}</div>
      <table v-if="dnsItems && dnsItems.length > 0" class="mt-3 w-full text-xs">
        <thead>
          <tr class="border-b border-white/10 text-left muted">
            <th class="py-2">目标</th>
            <th class="py-2">IPv4</th>
            <th class="py-2">IPv6</th>
            <th class="py-2">耗时</th>
            <th class="py-2">结果</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in dnsItems" :key="item.host" class="border-b border-white/5">
            <td class="py-2 font-mono text-ink-100">{{ item.host }}</td>
            <td class="py-2 font-mono">{{ item.ipv4.join(', ') || '—' }}</td>
            <td class="py-2 font-mono">{{ item.ipv6.join(', ') || '—' }}</td>
            <td class="py-2 font-mono">{{ item.latency_ms }}ms</td>
            <td class="py-2" :class="item.ok ? 'text-emerald-300' : 'text-red-300'">
              {{ item.ok ? '成功' : item.error_message }}
            </td>
          </tr>
        </tbody>
      </table>
      <div v-else-if="dnsItems" class="mt-2 text-sm muted">全部目标解析失败。</div>
    </div>

    <!-- WebRTC 检测 -->
    <div class="card mt-4">
      <div class="card-title">WebRTC 泄漏检测（浏览器侧探测）</div>
      <p class="mt-1 text-xs muted">
        启动临时 headless 浏览器（独立临时目录，不影响已配置实例）收集 ICE 候选：srflx 为经 STUN 探测的公网 IP；
        host 候选为 mDNS .local 表示浏览器已隐藏本地 IP。仅作为检测能力，不宣称可拦截所有泄漏。
      </p>
      <div class="mt-2">
        <button class="btn" :disabled="webrtcRunning" @click="runWebrtc">
          {{ webrtcRunning ? '检测中…' : '执行检测' }}
        </button>
      </div>
      <div v-if="webrtcError" class="mt-2 text-sm text-red-300">{{ webrtcError }}</div>
      <div v-if="webrtcResult" class="mt-3 text-sm">
        <template v-if="webrtcResult.ok">
          <div class="flex flex-wrap gap-6">
            <span>
              公网 IP（srflx）：
              <span class="font-mono" :class="webrtcResult.public_ips.length > 0 ? 'text-amber-300' : 'text-emerald-300'">
                {{ webrtcResult.public_ips.join(', ') || '未探测到' }}
              </span>
            </span>
            <span>
              本地 IP 暴露：
              <span class="font-mono" :class="webrtcResult.local_ips.length > 0 ? 'text-red-300' : 'text-emerald-300'">
                {{ webrtcResult.local_ips.join(', ') || '未暴露' }}
              </span>
            </span>
            <span class="muted">mDNS 隐藏候选 {{ webrtcResult.host_mdns_count }} 个</span>
            <span class="muted">耗时 {{ webrtcResult.latency_ms }}ms · {{ fmtTime(webrtcResult.checked_at) }}</span>
          </div>
        </template>
        <template v-else>
          <div class="text-red-300">检测失败：{{ webrtcResult.error_message }}（{{ webrtcResult.error_code }}）</div>
        </template>
      </div>
    </div>

    <!-- 流量（空态说明） -->
    <div class="card mt-4">
      <div class="mb-2 flex flex-wrap items-center gap-3">
        <div class="card-title">流量统计</div>
        <select v-model="trafficRange" class="input text-xs">
          <option value="1h">最近 1 小时</option>
          <option value="24h">最近 24 小时</option>
          <option value="7d">最近 7 天</option>
        </select>
        <select v-model="trafficGroupBy" class="input text-xs">
          <option value="instance">按浏览器实例</option>
          <option value="proxy">按代理节点</option>
          <option value="time">按时间</option>
        </select>
      </div>
      <div class="text-sm muted">
        流量统计来自本地代理实际转发的字节数（TASK 04「本地代理服务」接入后产生）。
        未经过本地代理的流量不计入；当前无数据，如实显示为空，不生成虚构数值。
      </div>
    </div>
  </div>
</template>
