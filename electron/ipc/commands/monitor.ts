/**
 * 监控中心命令（TASK 09，规格 §9.5）。
 * 数据真实性约束（规格 §2.6）：流量统计仅来自 traffic_statistics（本地代理实际转发的字节，
 * 由 TASK 04 写入）；未接入前流量相关命令返回空集并如实标注。延迟口径明确标注。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { CommandRegistry } from '../registry'
import { AppError, ErrorCode } from '../../shared/errors'
import type { AppState } from '../../app/state'
import { queryNetworkEvents, rowsToNetworkEvents, type EventHistoryFilter, type NetworkEventRow } from '../../monitor/events'
import { runDnsCheck, type DnsCheckItem, type DnsResolverLike } from '../../monitor/dnscheck'
import { runWebRtcCheck, type WebRtcCheckResult } from '../../monitor/webrtccheck'
import { recordNetworkEvent } from '../../monitor/events'
import { getBrowserRuntime } from './browsers'

function requireDb(state: AppState): DatabaseSync {
  const db = state.database
  if (!db) {
    throw new AppError(ErrorCode.DB_ERROR, '数据库未初始化')
  }
  return db
}

/** range 支持 1h / 24h / 7d / 30d，默认 24h。返回 ISO 起点与毫秒数。 */
function parseRange(raw: unknown): { since: string; label: string; ms: number } {
  const value = typeof raw === 'string' ? raw : '24h'
  const table: Record<string, number> = {
    '1h': 3600_000,
    '24h': 24 * 3600_000,
    '7d': 7 * 24 * 3600_000,
    '30d': 30 * 24 * 3600_000
  }
  const ms = table[value]
  if (ms === undefined) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'range 仅支持 1h / 24h / 7d / 30d')
  }
  return { since: new Date(Date.now() - ms).toISOString(), label: value, ms }
}

const TRAFFIC_NOTE =
  '流量统计来自本地代理实际转发的字节（proxy_sessions / traffic_statistics，连接结束时写入）。'
const TRAFFIC_NOTE_EMPTY =
  '暂无本地转发数据：启动实例的本地代理并产生流量后，这里会显示真实转发字节。'

function trafficNote(hasData: boolean): string {
  return hasData ? TRAFFIC_NOTE : TRAFFIC_NOTE_EMPTY
}

/** 测试钩子：注入固定 DNS resolver（仅测试使用，生产为 null）。 */
let testDnsResolver: DnsResolverLike | null = null
export function setDnsResolverForTest(resolver: DnsResolverLike | null): void {
  testDnsResolver = resolver
}

export interface MonitorOverview {
  proxies: { total: number; alive: number; dead: number; unchecked: number }
  browsers: { total: number; running: number; running_ids: string[] }
  system_proxy: { enabled: boolean; upstream: string | null; generation: number | null }
  traffic: { bytes_up: number; bytes_down: number; connections: number; has_data: boolean; note: string }
  active_sessions: number
  latency: {
    avg_ms: number | null
    last_ms: number | null
    sample_count: number
    basis: string
  }
  recent_events: NetworkEventRow[]
  checked_at: string
}

function rowToNetworkEvents(rows: unknown[]): NetworkEventRow[] {
  return rowsToNetworkEvents(rows)
}

export function registerMonitorCommands(registry: CommandRegistry): void {
  registry.register('monitor_overview', (_args, state) => {
    const db = requireDb(state)
    const proxyCounts = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'alive' THEN 1 ELSE 0 END) AS alive,
           SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END) AS dead,
           SUM(CASE WHEN status = 'unchecked' OR status IS NULL THEN 1 ELSE 0 END) AS unchecked
         FROM proxies`
      )
      .get() as { total: number; alive: number | null; dead: number | null; unchecked: number | null }
    const browserCounts = db
      .prepare(`SELECT COUNT(*) AS total FROM browser_instances`)
      .get() as { total: number }
    const browserRows = db
      .prepare(`SELECT id FROM browser_instances`)
      .all() as unknown as Array<{ id: string }>
    const runtime = getBrowserRuntime()
    const runningIds = browserRows.map((b) => b.id).filter((id) => runtime.isRunning(id))
    const systemRow = db
      .prepare(`SELECT enabled FROM system_proxy_settings WHERE id = 'system'`)
      .get() as { enabled: number } | undefined
    const systemRoute = db
      .prepare(`SELECT proxy_id, generation FROM proxy_routes WHERE instance_id = 'system'`)
      .get() as { proxy_id: string | null; generation: number } | undefined
    let upstream: string | null = null
    if (systemRoute?.proxy_id) {
      const proxy = db
        .prepare('SELECT protocol, host, port FROM proxies WHERE id = ?')
        .get(systemRoute.proxy_id) as { protocol: string; host: string; port: number } | undefined
      upstream = proxy ? `${proxy.protocol}://${proxy.host}:${proxy.port}` : null
    }
    const traffic = db
      .prepare(
        `SELECT COALESCE(SUM(bytes_up), 0) AS up, COALESCE(SUM(bytes_down), 0) AS down,
                COALESCE(SUM(connections), 0) AS connections, COUNT(*) AS rows_count
         FROM traffic_statistics`
      )
      .get() as { up: number; down: number; connections: number; rows_count: number }
    const activeSessions = db
      .prepare(`SELECT COUNT(*) AS n FROM proxy_sessions WHERE ended_at IS NULL`)
      .get() as { n: number }
    const latencyStats = db
      .prepare(
        `SELECT AVG(latency_ms) AS avg_ms,
                (SELECT latency_ms FROM proxy_check_history
                 WHERE check_type IN ('protocol', 'latency') AND status = 'alive' AND latency_ms IS NOT NULL
                 ORDER BY checked_at DESC LIMIT 1) AS last_ms,
                COUNT(*) AS sample_count
         FROM proxy_check_history
         WHERE check_type IN ('protocol', 'latency') AND status = 'alive' AND latency_ms IS NOT NULL`
      )
      .get() as { avg_ms: number | null; last_ms: number | null; sample_count: number }
    const recentEvents = db
      .prepare(`SELECT * FROM network_events ORDER BY created_at DESC, rowid DESC LIMIT 10`)
      .all() as unknown as Record<string, unknown>[]
    const data: MonitorOverview = {
      proxies: {
        total: proxyCounts.total,
        alive: proxyCounts.alive ?? 0,
        dead: proxyCounts.dead ?? 0,
        unchecked: proxyCounts.unchecked ?? 0
      },
      browsers: { total: browserCounts.total, running: runningIds.length, running_ids: runningIds },
      system_proxy: {
        enabled: (systemRow?.enabled ?? 0) === 1,
        upstream,
        generation: systemRoute?.generation ?? null
      },
      traffic: {
        bytes_up: traffic.up,
        bytes_down: traffic.down,
        connections: traffic.connections,
        has_data: traffic.rows_count > 0,
        note: trafficNote(traffic.rows_count > 0)
      },
      active_sessions: activeSessions.n,
      latency: {
        avg_ms: latencyStats.avg_ms !== null ? Math.round(latencyStats.avg_ms) : null,
        last_ms: latencyStats.last_ms,
        sample_count: latencyStats.sample_count,
        basis: 'TCP 建连 + 代理握手（不含目标 HTTP 往返）'
      },
      recent_events: rowToNetworkEvents(recentEvents),
      checked_at: new Date().toISOString()
    }
    return data
  })

  registry.register('monitor_traffic', (args, state) => {
    const db = requireDb(state)
    const range = parseRange(args.range)
    const groupBy = (typeof args.group_by === 'string' ? args.group_by : 'instance') as 'instance' | 'proxy' | 'time'
    if (!['instance', 'proxy', 'time'].includes(groupBy)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'group_by 仅支持 instance / proxy / time')
    }
    const select = (() => {
      if (groupBy === 'instance') {
        return `SELECT instance_id AS key, SUM(bytes_up) AS bytes_up, SUM(bytes_down) AS bytes_down,
                       SUM(connections) AS connections, MIN(started_at) AS first_at, MAX(ended_at) AS last_at
                FROM traffic_statistics WHERE started_at >= ? GROUP BY instance_id ORDER BY bytes_down DESC`
      }
      if (groupBy === 'proxy') {
        return `SELECT proxy_id AS key, SUM(bytes_up) AS bytes_up, SUM(bytes_down) AS bytes_down,
                       SUM(connections) AS connections, MIN(started_at) AS first_at, MAX(ended_at) AS last_at
                FROM traffic_statistics WHERE started_at >= ? GROUP BY proxy_id ORDER BY bytes_down DESC`
      }
      return `SELECT substr(started_at, 1, 13) AS key, SUM(bytes_up) AS bytes_up, SUM(bytes_down) AS bytes_down,
                     SUM(connections) AS connections, MIN(started_at) AS first_at, MAX(ended_at) AS last_at
              FROM traffic_statistics WHERE started_at >= ? GROUP BY key ORDER BY key`
    })()
    const rows = db.prepare(select).all(range.since) as unknown as Array<Record<string, unknown>>
    return { range: range.label, group_by: groupBy, rows, note: trafficNote(rows.length > 0) }
  })

  registry.register('monitor_proxy_stats', (args, state) => {
    const db = requireDb(state)
    const proxyId = String(args.proxy_id ?? '')
    const range = parseRange(args.range)
    const proxy = db.prepare('SELECT id, name FROM proxies WHERE id = ?').get(proxyId) as
      | { id: string; name: string }
      | undefined
    if (!proxy) throw new AppError(ErrorCode.PROXY_NOT_FOUND, `proxy not found: ${proxyId}`)
    const rows = db
      .prepare(
        `SELECT started_at, ended_at, bytes_up, bytes_down, connections, instance_id
         FROM traffic_statistics WHERE proxy_id = ? AND started_at >= ? ORDER BY started_at`
      )
      .all(proxyId, range.since) as unknown as Array<Record<string, unknown>>
    return {
      proxy_id: proxyId,
      proxy_name: proxy.name,
      range: range.label,
      rows,
      note: trafficNote(rows.length > 0)
    }
  })

  registry.register('monitor_browser_stats', (args, state) => {
    const db = requireDb(state)
    const instanceId = String(args.instance_id ?? '')
    const range = parseRange(args.range)
    const instance = db
      .prepare('SELECT id, name FROM browser_instances WHERE id = ?')
      .get(instanceId) as { id: string; name: string } | undefined
    if (!instance) throw new AppError(ErrorCode.INSTANCE_NOT_FOUND, `instance not found: ${instanceId}`)
    const rows = db
      .prepare(
        `SELECT started_at, ended_at, bytes_up, bytes_down, connections, proxy_id
         FROM traffic_statistics WHERE instance_id = ? AND started_at >= ? ORDER BY started_at`
      )
      .all(instanceId, range.since) as unknown as Array<Record<string, unknown>>
    return {
      instance_id: instanceId,
      instance_name: instance.name,
      range: range.label,
      rows,
      note: trafficNote(rows.length > 0)
    }
  })

  registry.register('monitor_latency', (args, state) => {
    const db = requireDb(state)
    const proxyId = String(args.proxy_id ?? '')
    const range = parseRange(args.range)
    const proxy = db.prepare('SELECT id, name FROM proxies WHERE id = ?').get(proxyId) as
      | { id: string; name: string }
      | undefined
    if (!proxy) throw new AppError(ErrorCode.PROXY_NOT_FOUND, `proxy not found: ${proxyId}`)
    const rows = db
      .prepare(
        `SELECT checked_at, latency_ms, check_type
         FROM proxy_check_history
         WHERE proxy_id = ? AND status = 'alive' AND latency_ms IS NOT NULL
           AND check_type IN ('protocol', 'latency') AND checked_at >= ?
         ORDER BY checked_at`
      )
      .all(proxyId, range.since) as unknown as Array<{ checked_at: string; latency_ms: number; check_type: string }>
    const values = rows.map((r) => r.latency_ms)
    return {
      proxy_id: proxyId,
      proxy_name: proxy.name,
      range: range.label,
      rows,
      summary: {
        sample_count: rows.length,
        avg_ms: values.length > 0 ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null,
        min_ms: values.length > 0 ? Math.min(...values) : null,
        max_ms: values.length > 0 ? Math.max(...values) : null
      },
      basis: 'TCP 建连 + 代理握手（不含目标 HTTP 往返）'
    }
  })

  registry.register('monitor_exit_ip', (args, state) => {
    const db = requireDb(state)
    const proxyId = String(args.proxy_id ?? '')
    const proxy = db.prepare('SELECT id, name FROM proxies WHERE id = ?').get(proxyId) as
      | { id: string; name: string }
      | undefined
    if (!proxy) throw new AppError(ErrorCode.PROXY_NOT_FOUND, `proxy not found: ${proxyId}`)
    const rows = db
      .prepare(
        `SELECT checked_at, exit_ip, exit_ip_endpoint, latency_ms, status
         FROM proxy_check_history
         WHERE proxy_id = ? AND check_type = 'exit_ip'
         ORDER BY checked_at DESC LIMIT 100`
      )
      .all(proxyId) as unknown as Array<{
      checked_at: string
      exit_ip: string | null
      exit_ip_endpoint: string | null
      latency_ms: number | null
      status: string
    }>
    return { proxy_id: proxyId, proxy_name: proxy.name, rows }
  })

  registry.register('monitor_dns_check', async (args, state) => {
    const hosts = Array.isArray(args.hosts)
      ? (args.hosts as unknown[]).filter((h): h is string => typeof h === 'string' && h.length > 0)
      : []
    const items: DnsCheckItem[] = await runDnsCheck(hosts, {
      timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
      resolver: testDnsResolver ?? undefined
    })
    recordNetworkEvent(state, {
      eventType: 'dns_check',
      severity: items.every((i) => i.ok) ? 'info' : 'warning',
      message: `DNS 检测完成：${items.filter((i) => i.ok).length}/${items.length} 个目标解析成功`,
      details: {
        targets: items.map((i) => ({ host: i.host, ok: i.ok, latency_ms: i.latency_ms }))
      }
    })
    return { items, checked_at: new Date().toISOString() }
  })

  registry.register('monitor_webrtc_check', async (args, state) => {
    const db = requireDb(state)
    const result: WebRtcCheckResult = await runWebRtcCheck(db, {
      stunServer: typeof args.stun_server === 'string' && args.stun_server ? args.stun_server : undefined,
      gatherTimeoutMs: typeof args.gather_timeout_ms === 'number' ? args.gather_timeout_ms : undefined,
      executablePath: typeof args.executable_path === 'string' && args.executable_path ? args.executable_path : undefined
    })
    recordNetworkEvent(state, {
      eventType: 'webrtc_check',
      severity: result.ok ? 'info' : 'error',
      message: result.ok
        ? `WebRTC 检测完成：公网 IP ${result.public_ips.length > 0 ? result.public_ips.join(', ') : '未探测到'}；本地 IP ${result.local_ips.length > 0 ? '暴露' : '未暴露'}`
        : `WebRTC 检测失败：${result.error_message ?? '未知原因'}`,
      details: {
        public_ips: result.public_ips,
        host_mdns_count: result.host_mdns_count,
        local_ips: result.local_ips,
        stun_server: result.stun_server
      }
    })
    return result
  })

  registry.register('monitor_history', (args, state) => {
    const db = requireDb(state)
    const filter = (args.filter ?? {}) as {
      severity?: string
      event_type?: string
      instance_id?: string
      proxy_id?: string
    }
    const eventFilter: EventHistoryFilter = {
      severity: typeof filter.severity === 'string' ? filter.severity : null,
      eventType: typeof filter.event_type === 'string' ? filter.event_type : null,
      instanceId: typeof filter.instance_id === 'string' ? filter.instance_id : null,
      proxyId: typeof filter.proxy_id === 'string' ? filter.proxy_id : null
    }
    const pagination = (args.pagination ?? {}) as { page?: number; pageSize?: number }
    return queryNetworkEvents(db, eventFilter, pagination)
  })
}
