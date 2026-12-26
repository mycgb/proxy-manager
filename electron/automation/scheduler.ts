/**
 * 自动化调度器（TASK 10，规格 TASK 10：定时检测 / 失效节点处理 / 自动切换规则）。
 *
 * - automation_tasks 表驱动：task_type = 'periodic_check'，config_json 定义范围与行为。
 * - 每个 enabled 任务一个 timer，按 interval_minutes 周期运行；错过窗口延迟补跑。
 * - 检测结果经 proxytest.persistResult 落库（真实握手，不伪造状态）。
 * - 失效节点处理：检测后发现路由绑定的代理死亡且路由开启 auto_failover →
 *   按该实例候选列表切换到第一个存活候选（不跨实例借用）；require_proxy=true
 *   的实例绝不切直连；候选含 'direct' 仅在实例不强制代理时允许。
 * - 事件：automation:task 广播 + network_events 落库。
 */
import type { AppState } from '../app/state'
import { recordNetworkEvent } from '../monitor/events'
import { checkProxy, DEFAULT_EXIT_IP_ENDPOINT, type ProxyCheckResult } from '../proxies/checker/checker'
import { buildUpstreamEndpoint, requireDb } from '../proxies/endpoint'
import { getRouteRecord, writeRoute, getInstanceRecord } from '../localproxy/routes'
import { getProxyCheckConnectFactoryForTest, persistResult, setProxyCheckConnectFactoryForTest } from '../ipc/commands/proxytest'

export type AutomationTaskType = 'periodic_check'

export interface AutomationTaskConfig {
  scope: 'all' | 'group' | 'ids'
  /** scope=group 时的分组 ID。 */
  group_id?: string
  /** scope=ids 时的代理 ID 列表。 */
  proxy_ids?: string[]
  interval_minutes: number
  /** 是否检测出口 IP（默认 false，减少检测流量）。 */
  detect_exit_ip?: boolean
  /** 检测超时毫秒（默认 10000）。 */
  timeout_ms?: number
  /** 死亡节点是否触发按实例故障转移（默认 true）。 */
  failover_dead?: boolean
}

export interface AutomationTaskRecord {
  id: string
  name: string
  task_type: AutomationTaskType
  config: AutomationTaskConfig
  enabled: boolean
  next_run_at: string | null
  last_run_at: string | null
  last_status: string | null
}

export interface AutomationRunSummary {
  task_id: string
  trigger: 'schedule' | 'manual'
  started_at: string
  finished_at: string
  duration_ms: number
  checked: number
  alive: number
  dead: number
  failover_applied: Array<{ instance_id: string; from_proxy: string; to_proxy: string | null }>
  failover_blocked: Array<{ instance_id: string; reason: string }>
  error_code: string | null
  error_message: string | null
}

const MIN_INTERVAL_MINUTES = 1
const MAX_INTERVAL_MINUTES = 60 * 24 * 7

export function parseAutomationConfig(json: string | null | undefined): AutomationTaskConfig | null {
  if (!json) return null
  try {
    const value = JSON.parse(json) as Partial<AutomationTaskConfig>
    if (
      (value.scope === 'all' || value.scope === 'group' || value.scope === 'ids') &&
      typeof value.interval_minutes === 'number' &&
      value.interval_minutes >= MIN_INTERVAL_MINUTES &&
      value.interval_minutes <= MAX_INTERVAL_MINUTES
    ) {
      return {
        scope: value.scope,
        group_id: value.group_id,
        proxy_ids: value.proxy_ids,
        interval_minutes: value.interval_minutes,
        detect_exit_ip: value.detect_exit_ip ?? false,
        timeout_ms: value.timeout_ms ?? 10_000,
        failover_dead: value.failover_dead ?? true
      }
    }
  } catch {
    // 配置无效 → 视为无配置
  }
  return null
}

function nextRunAtFrom(intervalMinutes: number, lastRunAt: string | null): string {
  const intervalMs = intervalMinutes * 60_000
  const base = lastRunAt ? Date.parse(lastRunAt) : 0
  const next = Number.isFinite(base) ? Math.max(base + intervalMs, Date.now()) : Date.now()
  return new Date(next).toISOString()
}

const MIN_DELAY_MS = 5_000
const MAX_DELAY_MS = 10 * 60_000

export class AutomationScheduler {
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly state: AppState
  private running = new Set<string>()

  constructor(
    state: AppState,
    private readonly runOne: (taskId: string, trigger: 'schedule' | 'manual') => Promise<AutomationRunSummary>
  ) {
    this.state = state
  }

  /** 对齐所有启用任务的 timer（启动或任务变更后调用）。 */
  syncFromDb(): void {
    const db = requireDb(this.state)
    this.clearAll()
    const rows = db
      .prepare(`SELECT id, config_json, last_run_at FROM automation_tasks WHERE enabled = 1 AND task_type = 'periodic_check'`)
      .all() as unknown as Array<{ id: string; config_json: string; last_run_at: string | null }>
    for (const row of rows) {
      const config = parseAutomationConfig(row.config_json)
      if (!config) continue
      this.arm(row.id, config, row.last_run_at)
    }
    this.state.logger.info({ module: 'automation', event: 'scheduler_synced', timers: this.timers.size })
  }

  private arm(taskId: string, config: AutomationTaskConfig, lastRunAt: string | null): void {
    const intervalMs = config.interval_minutes * 60_000
    let delay = MIN_DELAY_MS
    if (lastRunAt) {
      const remaining = intervalMs - (Date.now() - Date.parse(lastRunAt))
      delay = Number.isFinite(remaining) ? Math.max(MIN_DELAY_MS, Math.min(remaining, MAX_DELAY_MS)) : MIN_DELAY_MS
    } else {
      delay = Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, intervalMs))
    }
    const timer = setTimeout(() => {
      this.timers.delete(taskId)
      if (this.running.has(taskId)) return
      void this.runOne(taskId, 'schedule')
        .catch(() => {})
        .finally(() => this.syncFromDb())
    }, delay)
    timer.unref?.()
    this.timers.set(taskId, timer)
  }

  clearAll(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  isRunning(taskId: string): boolean {
    return this.running.has(taskId)
  }

  markRunning(taskId: string, value: boolean): void {
    if (value) this.running.add(taskId)
    else this.running.delete(taskId)
  }
}

/* ------------------------------------------------------------------ */
/* 检测执行 + 失效节点处理                                              */
/* ------------------------------------------------------------------ */

interface ScopeRow {
  id: string
  protocol: string
  host: string
  port: number
  credential_ref: string | null
}

/** 按范围取待检测代理行。 */
export function collectScopeRows(state: AppState, config: AutomationTaskConfig): ScopeRow[] {
  const db = requireDb(state)
  if (config.scope === 'all') {
    return db.prepare('SELECT id, protocol, host, port, credential_ref FROM proxies').all() as unknown as ScopeRow[]
  }
  if (config.scope === 'group') {
    return db
      .prepare('SELECT id, protocol, host, port, credential_ref FROM proxies WHERE group_id = ?')
      .all(config.group_id ?? '') as unknown as ScopeRow[]
  }
  const ids = config.proxy_ids ?? []
  return ids
    .map((id) =>
      db.prepare('SELECT id, protocol, host, port, credential_ref FROM proxies WHERE id = ?').get(id) as
        | ScopeRow
        | undefined
    )
    .filter((row): row is ScopeRow => row !== undefined)
}

/**
 * 执行一次定时检测任务：真实检测 → 落库 → 失效节点处理（按实例故障转移）。
 * 凭据仅在内存；测试可注入 connect 工厂。
 */
export async function runPeriodicCheck(
  state: AppState,
  taskId: string,
  config: AutomationTaskConfig,
  trigger: 'schedule' | 'manual'
): Promise<AutomationRunSummary> {
  const db = requireDb(state)
  const startedAt = new Date().toISOString()
  const summary: AutomationRunSummary = {
    task_id: taskId,
    trigger,
    started_at: startedAt,
    finished_at: startedAt,
    duration_ms: 0,
    checked: 0,
    alive: 0,
    dead: 0,
    failover_applied: [],
    failover_blocked: [],
    error_code: null,
    error_message: null
  }

  try {
    const rows = collectScopeRows(state, config)
    const results: ProxyCheckResult[] = []
    const concurrency = 5
    let cursor = 0
    const detectExitIp = config.detect_exit_ip ?? false
    const timeoutMs = config.timeout_ms ?? 10_000
    const worker = async (): Promise<void> => {
      while (cursor < rows.length) {
        const row = rows[cursor++]
        try {
          const endpoint = buildUpstreamEndpoint(state, row)
          const factory = getProxyCheckConnectFactoryForTest()
          const result = await checkProxy(row.id, endpoint, {
            timeoutMs,
            detectExitIp,
            exitIpEndpoint: DEFAULT_EXIT_IP_ENDPOINT,
            ...(factory ? { handshakeOptions: { tcpConnect: factory } } : {})
          })
          results.push(result)
          persistResult(state, result, detectExitIp)
        } catch (error) {
          results.push({
            proxyId: row.id,
            status: 'dead',
            latencyMs: null,
            targetRttMs: null,
            exitIp: null,
            exitIpEndpoint: null,
            errorCode: 'INTERNAL_ERROR',
            errorMessage: error instanceof Error ? error.message : String(error),
            checkedAt: new Date().toISOString()
          })
        }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(rows.length, 1)) }, () => worker())
    )
    summary.checked = results.length
    summary.alive = results.filter((r) => r.status === 'alive').length
    summary.dead = results.filter((r) => r.status === 'dead').length

    // 失效节点处理：路由绑定的死亡代理 → 按实例候选故障转移
    if (config.failover_dead !== false && summary.dead > 0) {
      handleDeadNodes(state, results, summary)
    }

    recordNetworkEvent(state, {
      eventType: 'automation_check_finished',
      severity: summary.dead > 0 ? 'warning' : 'info',
      message: `定时检测完成：${summary.alive} 存活 / ${summary.dead} 失效（共 ${summary.checked}）`,
      details: {
        task_id: taskId,
        trigger,
        alive: summary.alive,
        dead: summary.dead,
        failover_count: summary.failover_applied.length
      }
    })
  } catch (error) {
    summary.error_code = 'INTERNAL_ERROR'
    summary.error_message = error instanceof Error ? error.message : String(error)
    recordNetworkEvent(state, {
      eventType: 'automation_check_failed',
      severity: 'error',
      message: `定时检测任务失败：${summary.error_message.slice(0, 200)}`,
      details: { task_id: taskId, trigger }
    })
  }

  const now = new Date().toISOString()
  summary.finished_at = now
  summary.duration_ms = Date.parse(now) - Date.parse(startedAt)
  db.prepare(
    `UPDATE automation_tasks SET last_run_at = ?, next_run_at = ?, last_status = ? WHERE id = ?`
  ).run(
    now,
    nextRunAtFrom(config.interval_minutes, now),
    summary.error_code ? 'failed' : 'success',
    taskId
  )
  state.emitEvent(
    'automation:task',
    { task_id: taskId, trigger, summary: { ...summary, failover_applied: undefined, failover_blocked: undefined } },
    undefined
  )
  return summary
}

/** 扫描绑定到死亡代理的路由并执行按实例故障转移。 */
export function handleDeadNodes(
  state: AppState,
  results: ProxyCheckResult[],
  summary: AutomationRunSummary
): void {
  const db = requireDb(state)
  const deadIds = new Set(results.filter((r) => r.status === 'dead').map((r) => r.proxyId))
  const aliveIds = new Set(results.filter((r) => r.status === 'alive').map((r) => r.proxyId))
  const routes = db
    .prepare('SELECT instance_id, proxy_id FROM proxy_routes WHERE proxy_id IS NOT NULL')
    .all() as unknown as Array<{ instance_id: string; proxy_id: string }>
  for (const route of routes) {
    if (!deadIds.has(route.proxy_id)) continue
    const routeRecord = getRouteRecord(db, route.instance_id)
    let instanceName = route.instance_id
    try {
      instanceName = getInstanceRecord(db, route.instance_id).name
    } catch {
      continue
    }
    if (!routeRecord || !routeRecord.auto_failover) {
      summary.failover_blocked.push({
        instance_id: route.instance_id,
        reason: '该实例未开启自动故障转移'
      })
      recordNetworkEvent(state, {
        eventType: 'failover_skipped',
        severity: 'warning',
        message: `实例「${instanceName}」绑定的代理已失效，未开启自动故障转移`,
        instanceId: route.instance_id,
        proxyId: route.proxy_id,
        details: { reason: 'auto_failover_disabled' }
      })
      continue
    }
    // 候选顺序：当前实例路由候选 → 命中存活节点
    const instanceRow = db
      .prepare('SELECT require_proxy FROM browser_instances WHERE id = ?')
      .get(route.instance_id) as { require_proxy: number } | undefined
    if (!instanceRow) continue
    const candidate = routeRecord.failover_candidates.find(
      (id) => id !== 'direct' && aliveIds.has(id)
    )
    // 'direct' 候选仅在实例未强制代理时允许（规格 §5.4）
    const allowDirect =
      routeRecord.failover_candidates.includes('direct') && instanceRow.require_proxy === 0
    if (candidate) {
      try {
        const { generation } = writeRoute(state, route.instance_id, candidate, -1)
        summary.failover_applied.push({
          instance_id: route.instance_id,
          from_proxy: route.proxy_id,
          to_proxy: candidate
        })
        recordNetworkEvent(state, {
          eventType: 'failover_applied',
          severity: 'warning',
          message: `实例「${instanceName}」绑定代理失效，已自动切换到候选代理（generation ${generation}）`,
          instanceId: route.instance_id,
          proxyId: candidate,
          details: { from_proxy: route.proxy_id, to_proxy: candidate, generation }
        })
        state.emitEvent('automation:task', {
          task_type: 'failover',
          instance_id: route.instance_id,
          from_proxy: route.proxy_id,
          to_proxy: candidate
        }, route.instance_id)
      } catch (error) {
        summary.failover_blocked.push({
          instance_id: route.instance_id,
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    } else if (allowDirect) {
      try {
        const { generation } = writeRoute(state, route.instance_id, null, -1)
        summary.failover_applied.push({
          instance_id: route.instance_id,
          from_proxy: route.proxy_id,
          to_proxy: null
        })
        recordNetworkEvent(state, {
          eventType: 'failover_applied',
          severity: 'warning',
          message: `实例「${instanceName}」绑定代理失效，用户允许直连兜底，已切换 direct（generation ${generation}）`,
          instanceId: route.instance_id,
          details: { from_proxy: route.proxy_id, to_proxy: 'direct', generation }
        })
      } catch (error) {
        summary.failover_blocked.push({
          instance_id: route.instance_id,
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    } else {
      summary.failover_blocked.push({
        instance_id: route.instance_id,
        reason: '候选列表中无存活代理，且不允许直连兜底（保持绑定，连接将被阻断）'
      })
      recordNetworkEvent(state, {
        eventType: 'failover_unavailable',
        severity: 'error',
        message: `实例「${instanceName}」绑定代理失效且无可用候选（require_proxy 阻断直连）`,
        instanceId: route.instance_id,
        proxyId: route.proxy_id,
        details: { reason: 'no_alive_candidate' }
      })
    }
  }
}

/** 测试钩子透传（periodic check 使用与 proxy_test 相同的注入点）。 */
export function setAutomationConnectFactoryForTest(
  factory: ((host: string, port: number) => Promise<import('node:net').Socket>) | null
): void {
  setProxyCheckConnectFactoryForTest(factory)
}
