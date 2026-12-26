<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import {
  automationService,
  groupService,
  proxyService,
  IpcError,
  type AutomationTask,
  type AutomationRunSummary,
  type ProxyGroup,
  type ProxyRecord
} from '../../services/ipc'

const tasks = ref<AutomationTask[]>([])
const groups = ref<ProxyGroup[]>([])
const proxies = ref<ProxyRecord[]>([])
const loading = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const busyId = ref<string | null>(null)
const lastSummary = ref<AutomationRunSummary | null>(null)

const showForm = ref(false)
const editingId = ref<string | null>(null)
const form = reactive({
  name: '',
  scope: 'all' as 'all' | 'group' | 'ids',
  group_id: '',
  proxy_ids: [] as string[],
  interval_minutes: 30,
  detect_exit_ip: false,
  failover_dead: true
})

function flash(message: string): void {
  notice.value = message
  window.setTimeout(() => {
    if (notice.value === message) notice.value = null
  }, 5000)
}

function errorMessage(cause: unknown): string {
  if (cause instanceof IpcError) return `${cause.code}: ${cause.message}`
  return cause instanceof Error ? cause.message : String(cause)
}

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    tasks.value = await automationService.list()
    try {
      const [groupList, proxyPage] = await Promise.all([groupService.list(), proxyService.list()])
      groups.value = groupList
      proxies.value = proxyPage.items
    } catch {
      groups.value = []
      proxies.value = []
    }
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    loading.value = false
  }
}
void load()

function openCreate(): void {
  editingId.value = null
  Object.assign(form, {
    name: '',
    scope: 'all',
    group_id: '',
    proxy_ids: [],
    interval_minutes: 30,
    detect_exit_ip: false,
    failover_dead: true
  })
  showForm.value = true
}

function openEdit(task: AutomationTask): void {
  editingId.value = task.id
  Object.assign(form, {
    name: task.name,
    scope: task.config.scope,
    group_id: task.config.group_id ?? '',
    proxy_ids: [...(task.config.proxy_ids ?? [])],
    interval_minutes: task.config.interval_minutes,
    detect_exit_ip: task.config.detect_exit_ip,
    failover_dead: task.config.failover_dead
  })
  showForm.value = true
}

async function submitForm(): Promise<void> {
  error.value = null
  const config: Record<string, unknown> = {
    scope: form.scope,
    interval_minutes: form.interval_minutes,
    detect_exit_ip: form.detect_exit_ip,
    failover_dead: form.failover_dead
  }
  if (form.scope === 'group') config.group_id = form.group_id
  if (form.scope === 'ids') config.proxy_ids = form.proxy_ids
  try {
    if (editingId.value) {
      await automationService.update(editingId.value, { name: form.name, config })
      flash('任务已更新')
    } else {
      await automationService.create(form.name, config)
      flash('任务已创建，调度器已按间隔排定')
    }
    showForm.value = false
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  }
}

async function toggleEnabled(task: AutomationTask): Promise<void> {
  busyId.value = task.id
  try {
    await automationService.update(task.id, { enabled: !task.enabled })
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busyId.value = null
  }
}

async function removeTask(task: AutomationTask): Promise<void> {
  if (!window.confirm(`删除任务「${task.name}」？`)) return
  busyId.value = task.id
  try {
    await automationService.remove(task.id)
    flash('任务已删除')
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busyId.value = null
  }
}

async function runNow(task: AutomationTask): Promise<void> {
  busyId.value = task.id
  error.value = null
  try {
    const summary = await automationService.runNow(task.id)
    lastSummary.value = summary
    if (summary.error_code) {
      error.value = `任务执行失败：${summary.error_message}`
    } else {
      flash(
        `检测完成：${summary.alive} 存活 / ${summary.dead} 失效（共 ${summary.checked}）` +
          (summary.failover_applied.length > 0 ? `，已自动故障转移 ${summary.failover_applied.length} 个实例` : '')
      )
    }
    await load()
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally {
    busyId.value = null
  }
}

const scopeLabel: Record<string, string> = {
  all: '全部代理',
  group: '按分组',
  ids: '指定代理'
}

function proxyLabel(id: string): string {
  const proxy = proxies.value.find((item) => item.id === id)
  return proxy ? `${proxy.name}（${proxy.protocol}://${proxy.host}:${proxy.port}）` : id
}

const selectedProxyLabels = computed(() => form.proxy_ids.map(proxyLabel))
</script>

<template>
  <div class="flex h-full flex-col gap-4 overflow-y-auto p-6">
    <div class="flex items-center justify-between">
      <div>
        <h1 class="text-lg font-semibold text-ink-100">自动化</h1>
        <p class="mt-1 text-sm muted">
          定时检测（真实握手）、失效节点处理与按实例自动切换。失效节点只在该实例候选列表内切换，不跨实例借用。
        </p>
      </div>
      <div class="flex gap-2">
        <button class="btn" @click="load">刷新</button>
        <button class="btn-primary" @click="openCreate">新建任务</button>
      </div>
    </div>

    <div v-if="notice" class="rounded-lg border border-brand-500/30 bg-brand-500/10 px-3 py-2 text-sm text-brand-200">
      {{ notice }}
    </div>
    <div v-if="error" class="rounded-lg border border-red-400/20 bg-red-400/5 px-3 py-2 text-sm text-red-300">
      {{ error }}
    </div>

    <!-- 最近一次手动执行摘要 -->
    <div v-if="lastSummary" class="card">
      <div class="flex items-center justify-between">
        <h2 class="text-sm font-medium text-ink-100">最近一次执行（{{ lastSummary.trigger === 'manual' ? '手动' : '定时' }}）</h2>
        <button class="btn px-2 text-xs" @click="lastSummary = null">关闭</button>
      </div>
      <div class="mt-2 grid grid-cols-3 gap-3 text-xs">
        <div class="rounded-lg border border-white/10 bg-white/5 p-2">
          检测 {{ lastSummary.checked }} 条 · 存活 {{ lastSummary.alive }} · 失效 {{ lastSummary.dead }}
        </div>
        <div class="rounded-lg border border-white/10 bg-white/5 p-2">
          故障转移 {{ lastSummary.failover_applied.length }} 个实例
        </div>
        <div class="rounded-lg border border-white/10 bg-white/5 p-2">
          耗时 {{ (lastSummary.duration_ms / 1000).toFixed(1) }}s
        </div>
      </div>
      <div v-if="lastSummary.failover_applied.length > 0" class="mt-2 text-xs text-emerald-300">
        已切换：{{ lastSummary.failover_applied.map((item) => `${item.instance_id.slice(0, 8)}… → ${item.to_proxy ? item.to_proxy.slice(0, 8) + '…' : 'direct'}`).join('；') }}
      </div>
      <div v-if="lastSummary.failover_blocked.length > 0" class="mt-1 text-xs text-amber-300">
        未切换：{{ lastSummary.failover_blocked.map((item) => `${item.instance_id.slice(0, 8)}…（${item.reason}）`).join('；') }}
      </div>
    </div>

    <div v-if="loading" class="py-10 text-center text-sm muted">加载中…</div>

    <div v-else-if="tasks.length === 0" class="card py-12 text-center">
      <p class="text-sm muted">还没有自动化任务。新建一个定时检测任务，失效节点将按候选列表自动切换。</p>
    </div>

    <div v-else class="grid gap-3">
      <div v-for="task in tasks" :key="task.id" class="card">
        <div class="flex items-start justify-between gap-4">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium text-ink-100">{{ task.name }}</span>
              <span class="tag">定时检测</span>
              <span
                class="tag"
                :class="task.enabled ? 'border-emerald-400/30 text-emerald-300' : ''"
              >
                {{ task.enabled ? '已启用' : '已停用' }}
              </span>
              <span
                v-if="task.last_status"
                class="tag"
                :class="task.last_status === 'success' ? 'border-emerald-400/30 text-emerald-300' : 'border-red-400/30 text-red-300'"
              >
                上次：{{ task.last_status }}
              </span>
            </div>
            <p class="mt-1.5 text-xs muted">
              范围：{{ scopeLabel[task.config.scope] }}
              <span v-if="task.config.scope === 'group'">
                （{{ groups.find((g) => g.id === task.config.group_id)?.name ?? task.config.group_id }}）
              </span>
              <span v-else-if="task.config.scope === 'ids'">（{{ task.config.proxy_ids?.length ?? 0 }} 个）</span>
              · 每 {{ task.config.interval_minutes }} 分钟
              · 出口 IP 检测{{ task.config.detect_exit_ip ? '开' : '关' }}
              · 失效节点处理{{ task.config.failover_dead ? '开' : '关' }}
            </p>
            <p class="mt-1 text-xs text-ink-400/70">
              上次运行：{{ task.last_run_at ?? '从未运行' }} · 下次运行：{{ task.next_run_at ?? '—' }}
            </p>
            <p v-if="task.config.scope === 'ids'" class="mt-1 max-w-xl truncate text-xs text-ink-400/70">
              {{ (task.config.proxy_ids ?? []).map(proxyLabel).join('、') }}
            </p>
          </div>
          <div class="flex shrink-0 flex-wrap justify-end gap-2">
            <button
              class="btn-primary"
              :disabled="busyId === task.id"
              @click="runNow(task)"
            >
              {{ busyId === task.id ? '运行中…' : '立即执行' }}
            </button>
            <button class="btn" @click="openEdit(task)">编辑</button>
            <button class="btn" :disabled="busyId === task.id" @click="toggleEnabled(task)">
              {{ task.enabled ? '停用' : '启用' }}
            </button>
            <button class="btn text-red-300" :disabled="busyId === task.id" @click="removeTask(task)">删除</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 新建 / 编辑弹窗 -->
    <teleport to="body">
      <div v-if="showForm" class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6" @click.self="showForm = false">
        <div class="modal-panel max-h-[85vh] w-[560px] overflow-y-auto">
          <div class="flex items-center justify-between">
            <h2 class="text-base font-semibold text-ink-100">{{ editingId ? '编辑任务' : '新建定时检测任务' }}</h2>
            <button class="btn px-2" @click="showForm = false">✕</button>
          </div>
          <div class="mt-4 grid gap-3 text-sm">
            <label class="grid gap-1">
              <span class="muted">任务名称</span>
              <input v-model="form.name" class="input" placeholder="如：核心节点每 15 分钟巡检" />
            </label>
            <div class="grid grid-cols-2 gap-3">
              <label class="grid gap-1">
                <span class="muted">检测范围</span>
                <select v-model="form.scope" class="input">
                  <option value="all">全部代理</option>
                  <option value="group">按分组</option>
                  <option value="ids">指定代理</option>
                </select>
              </label>
              <label class="grid gap-1">
                <span class="muted">检测间隔（分钟）</span>
                <input v-model.number="form.interval_minutes" class="input" type="number" min="1" max="10080" />
              </label>
            </div>
            <label v-if="form.scope === 'group'" class="grid gap-1">
              <span class="muted">分组</span>
              <select v-model="form.group_id" class="input">
                <option value="" disabled>选择分组</option>
                <option v-for="group in groups" :key="group.id" :value="group.id">{{ group.name }}</option>
              </select>
            </label>
            <div v-if="form.scope === 'ids'" class="grid gap-1">
              <span class="muted">代理（可多选）</span>
              <div class="grid max-h-40 gap-1 overflow-y-auto rounded-lg border border-white/10 p-2">
                <label v-for="proxy in proxies" :key="proxy.id" class="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    :checked="form.proxy_ids.includes(proxy.id)"
                    @change="
                      () => {
                        const idx = form.proxy_ids.indexOf(proxy.id)
                        if (idx === -1) form.proxy_ids.push(proxy.id)
                        else form.proxy_ids.splice(idx, 1)
                      }
                    "
                  />
                  <span>{{ proxy.name }}（{{ proxy.protocol }}://{{ proxy.host }}:{{ proxy.port }}）</span>
                </label>
              </div>
              <p v-if="selectedProxyLabels.length > 0" class="text-xs text-ink-400/70">
                已选 {{ selectedProxyLabels.length }} 个
              </p>
            </div>
            <label class="flex items-center gap-2">
              <input v-model="form.detect_exit_ip" type="checkbox" />
              <span class="muted">同时检测出口 IP（会产生额外检测流量，默认关闭）</span>
            </label>
            <label class="flex items-center gap-2">
              <input v-model="form.failover_dead" type="checkbox" />
              <span class="muted">失效节点处理：绑定实例按候选列表自动故障转移</span>
            </label>
          </div>
          <div class="mt-4 flex justify-end gap-2">
            <button class="btn" @click="showForm = false">取消</button>
            <button class="btn-primary" @click="submitForm">{{ editingId ? '保存' : '创建' }}</button>
          </div>
        </div>
      </div>
    </teleport>
  </div>
</template>
