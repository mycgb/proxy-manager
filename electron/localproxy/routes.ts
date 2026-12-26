/**
 * 路由解析器（TASK 04/05，规格 §5）。
 * 每条新连接实时读库解析路由（热切换语义：新连接用新路由，已建立连接不受影响）。
 * 故障转移候选由用户按实例显式指定（failover_candidates_json），不允许跨实例借用。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { AppError, ErrorCode } from '../shared/errors'
import type { AppState } from '../app/state'
import type { UpstreamEndpoint } from '../proxies/checker/handshake'
import { buildUpstreamEndpoint, requireDb } from '../proxies/endpoint'
import { recordNetworkEvent } from '../monitor/events'

export interface RouteRecord {
  id: string
  instance_id: string
  proxy_id: string | null
  mode: 'direct' | 'manual' | 'auto'
  generation: number
  auto_failover: boolean
  enabled: boolean
  failover_candidates: string[]
  updated_at: string
}

export interface InstanceRecord {
  id: string
  name: string
  local_host: string
  local_port: number
  proxy_mode: string
  require_proxy: boolean
  enabled: boolean
}

export interface ResolvedRoute {
  instance: InstanceRecord
  route: RouteRecord | null
  /** 当前生效的上游端点（manual/auto 且绑定代理时存在）。 */
  endpoint: UpstreamEndpoint | null
  /** 当前绑定代理 ID。 */
  proxyId: string | null
  /** 故障转移候选（仅 auto_failover 开启时有意义）。 */
  failoverCandidates: string[]
}

interface RouteRow {
  id: string
  instance_id: string
  proxy_id: string | null
  mode: string
  generation: number
  auto_failover: number
  enabled: number
  failover_candidates_json: string | null
  updated_at: string
}

interface InstanceRow {
  id: string
  name: string
  local_host: string
  local_port: number
  proxy_mode: string
  require_proxy: number
  enabled: number
}

export function parseCandidates(json: string | null | undefined): string[] {
  if (!json) return []
  try {
    const value = JSON.parse(json) as unknown
    if (!Array.isArray(value)) return []
    const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    return [...new Set(items)]
  } catch {
    return []
  }
}

function rowToRoute(row: RouteRow): RouteRecord {
  return {
    id: row.id,
    instance_id: row.instance_id,
    proxy_id: row.proxy_id,
    mode: (['direct', 'manual', 'auto'] as const).includes(row.mode as 'direct')
      ? (row.mode as RouteRecord['mode'])
      : 'manual',
    generation: row.generation,
    auto_failover: row.auto_failover === 1,
    enabled: row.enabled === 1,
    failover_candidates: parseCandidates(row.failover_candidates_json),
    updated_at: row.updated_at
  }
}

export function getInstanceRecord(db: DatabaseSync, instanceId: string): InstanceRecord {
  const row = db
    .prepare('SELECT * FROM browser_instances WHERE id = ?')
    .get(instanceId) as unknown as InstanceRow | undefined
  if (!row) {
    throw new AppError(ErrorCode.INSTANCE_NOT_FOUND, `浏览器实例不存在：${instanceId}`, { id: instanceId })
  }
  return {
    id: row.id,
    name: row.name,
    local_host: row.local_host,
    local_port: row.local_port,
    proxy_mode: row.proxy_mode,
    require_proxy: row.require_proxy === 1,
    enabled: row.enabled === 1
  }
}

export function getRouteRecord(db: DatabaseSync, instanceId: string): RouteRecord | null {
  const row = db
    .prepare('SELECT * FROM proxy_routes WHERE instance_id = ?')
    .get(instanceId) as unknown as RouteRow | undefined
  return row ? rowToRoute(row) : null
}

/** 代理是否存在（轻量查询）。 */
export function proxyExists(db: DatabaseSync, proxyId: string): boolean {
  return db.prepare('SELECT id FROM proxies WHERE id = ?').get(proxyId) !== undefined
}

/**
 * 解析实例当前生效路由。抛出 INSTANCE_NOT_FOUND；代理缺失时 endpoint=null（由上层决定阻断/降级）。
 * 每次连接都调用（读最新路由 → 热切换）。
 */
export function resolveRoute(state: AppState, instanceId: string): ResolvedRoute {
  const db = requireDb(state)
  const instance = getInstanceRecord(db, instanceId)
  const route = getRouteRecord(db, instanceId)
  const proxyId = route?.proxy_id ?? null
  let endpoint: UpstreamEndpoint | null = null
  if (proxyId && route?.mode !== 'direct') {
    const proxyRow = db
      .prepare('SELECT id, protocol, host, port, credential_ref FROM proxies WHERE id = ?')
      .get(proxyId) as unknown as
      | { id: string; protocol: string; host: string; port: number; credential_ref: string | null }
      | undefined
    if (proxyRow) {
      endpoint = buildUpstreamEndpoint(state, proxyRow)
    }
  }
  return {
    instance,
    route,
    endpoint,
    proxyId,
    failoverCandidates: route?.failover_candidates ?? []
  }
}

/** 取路由当前 generation（不存在时 0）。 */
export function currentGeneration(db: DatabaseSync, instanceId: string): number {
  const row = db
    .prepare('SELECT generation FROM proxy_routes WHERE instance_id = ?')
    .get(instanceId) as { generation: number } | undefined
  return row?.generation ?? 0
}

/**
 * 路由写入（乐观并发）：expected_generation >= 0 时不匹配抛 ROUTE_VERSION_CONFLICT。
 * proxyId=null 且未显式指定 mode 时 mode 落 direct；candidates 可选（默认保留现值）。
 */
export function writeRoute(
  state: AppState,
  instanceId: string,
  proxyId: string | null,
  expectedGeneration: number,
  options?: { mode?: RouteRecord['mode']; autoFailover?: boolean; failoverCandidates?: string[] }
): { generation: number } {
  const db = requireDb(state)
  const existing = getRouteRecord(db, instanceId)
  getInstanceRecord(db, instanceId)
  if (existing && expectedGeneration >= 0 && existing.generation !== expectedGeneration) {
    throw new AppError(
      ErrorCode.ROUTE_VERSION_CONFLICT,
      `路由版本冲突：当前 generation=${existing.generation}，请求基于 ${expectedGeneration}；请刷新后重试`,
      { current_generation: existing.generation }
    )
  }
  const now = new Date().toISOString()
  const mode: RouteRecord['mode'] = options?.mode ?? (proxyId ? 'manual' : 'direct')
  const candidates = options?.failoverCandidates
  const candidatesJson =
    candidates !== undefined
      ? candidates.length > 0
        ? JSON.stringify(candidates)
        : null
      : (existing?.failover_candidates.length ?? 0) > 0
        ? JSON.stringify(existing?.failover_candidates)
        : null
  const autoFailover = options?.autoFailover ?? existing?.auto_failover ?? false
  if (existing) {
    db.prepare(
      `UPDATE proxy_routes
       SET proxy_id = ?, mode = ?, generation = generation + 1, auto_failover = ?,
           failover_candidates_json = ?, enabled = 1, updated_at = ?
       WHERE instance_id = ?`
    ).run(proxyId, mode, autoFailover ? 1 : 0, candidatesJson, now, instanceId)
  } else {
    db.prepare(
      `INSERT INTO proxy_routes
         (id, instance_id, proxy_id, mode, generation, auto_failover, enabled, failover_candidates_json, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, 1, ?, ?)`
    ).run(randomUUID(), instanceId, proxyId, mode, autoFailover ? 1 : 0, candidatesJson, now)
  }
  const generation = currentGeneration(db, instanceId)
  state.logger.info({
    module: 'router',
    event: 'route_changed',
    instance_id: instanceId,
    proxy_id: proxyId ?? undefined,
    mode,
    generation,
    auto_failover: autoFailover
  })
  recordNetworkEvent(state, {
    eventType: 'route_changed',
    severity: 'info',
    message: `路由已切换（generation ${generation}）`,
    instanceId,
    proxyId,
    details: { mode, generation, auto_failover: autoFailover }
  })
  return { generation }
}
