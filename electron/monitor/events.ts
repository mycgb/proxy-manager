/**
 * 网络事件基础设施（TASK 09，规格 §2.6 / §8.1 network_events / §10）。
 * 所有事件落库前经 security/redact 脱敏，并通过 emitEvent 广播实时通知。
 * 事件记录失败不阻断主流程（尽力而为）。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AppState } from '../app/state'
import { redactObject, redactText } from '../security/redact'

export type NetworkEventSeverity = 'info' | 'warning' | 'error'

export interface NetworkEventInput {
  eventType: string
  severity?: NetworkEventSeverity
  message: string
  instanceId?: string | null
  proxyId?: string | null
  details?: Record<string, unknown>
}

export interface NetworkEventRow {
  id: string
  instance_id: string | null
  proxy_id: string | null
  event_type: string
  severity: string
  message: string
  details: Record<string, unknown> | null
  created_at: string
}

const VALID_SEVERITIES = new Set(['info', 'warning', 'error'])

/** 写入一条网络事件（脱敏 → 落库 → 广播）。失败只写日志，不抛出。 */
export function recordNetworkEvent(state: AppState, input: NetworkEventInput): NetworkEventRow | null {
  const db = state.database
  if (!db) return null
  const severity = input.severity && VALID_SEVERITIES.has(input.severity) ? input.severity : 'info'
  const row: NetworkEventRow = {
    id: randomUUID(),
    instance_id: input.instanceId ?? null,
    proxy_id: input.proxyId ?? null,
    event_type: input.eventType,
    severity,
    message: redactText(input.message).slice(0, 500),
    details: input.details ? (redactObject(input.details) as Record<string, unknown>) : null,
    created_at: new Date().toISOString()
  }
  try {
    db.prepare(
      `INSERT INTO network_events (id, instance_id, proxy_id, event_type, severity, message, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.id,
      row.instance_id,
      row.proxy_id,
      row.event_type,
      row.severity,
      row.message,
      row.details ? JSON.stringify(row.details) : null,
      row.created_at
    )
  } catch (error) {
    state.logger.warn({ module: 'monitor', event: 'network_event_write_failed', error: String(error) })
    return null
  }
  try {
    state.emitEvent(
      'monitor:warning',
      { event_id: row.id, event_type: row.event_type, severity: row.severity, message: row.message },
      row.instance_id ?? undefined
    )
  } catch {
    // 广播失败不影响落库结果
  }
  return row
}

export interface EventHistoryFilter {
  severity?: string | null
  eventType?: string | null
  instanceId?: string | null
  proxyId?: string | null
}

function rowToEvent(row: Record<string, unknown>): NetworkEventRow {
  let details: Record<string, unknown> | null = null
  const rawDetails = row.details_json
  if (typeof rawDetails === 'string' && rawDetails.length > 0) {
    try {
      details = JSON.parse(rawDetails) as Record<string, unknown>
    } catch {
      details = null
    }
  }
  return {
    id: String(row.id),
    instance_id: (row.instance_id as string | null) ?? null,
    proxy_id: (row.proxy_id as string | null) ?? null,
    event_type: String(row.event_type),
    severity: String(row.severity),
    message: String(row.message),
    details,
    created_at: String(row.created_at)
  }
}

/** 批量把 DB 行转换为事件行（解析 details_json）。 */
export function rowsToNetworkEvents(rows: unknown[]): NetworkEventRow[] {
  return (rows as Record<string, unknown>[]).map(rowToEvent)
}

/** 分页查询网络事件（按时间倒序）。 */
export function queryNetworkEvents(
  db: DatabaseSync,
  filter: EventHistoryFilter,
  pagination: { page?: number; pageSize?: number }
): { rows: NetworkEventRow[]; total: number; page: number; pageSize: number } {
  const page = Math.max(1, Number(pagination.page ?? 1) || 1)
  const pageSize = Math.min(200, Math.max(1, Number(pagination.pageSize ?? 50) || 50))
  const where: string[] = []
  const params: string[] = []
  if (filter.severity && VALID_SEVERITIES.has(filter.severity)) {
    where.push('severity = ?')
    params.push(filter.severity)
  }
  if (filter.eventType) {
    where.push('event_type = ?')
    params.push(filter.eventType)
  }
  if (filter.instanceId) {
    where.push('instance_id = ?')
    params.push(filter.instanceId)
  }
  if (filter.proxyId) {
    where.push('proxy_id = ?')
    params.push(filter.proxyId)
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM network_events ${whereSql}`).get(...params) as { n: number }
  ).n
  const rows = db
    .prepare(
      `SELECT * FROM network_events ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize) as unknown as Record<string, unknown>[]
  return { rows: rows.map(rowToEvent), total, page, pageSize }
}
