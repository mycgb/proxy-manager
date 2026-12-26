/**
 * 本地代理命令（TASK 04，规格 §9.2）+ 路由热切换/故障转移配置（TASK 05，规格 §5）。
 * 命令：local_proxy_start / stop / restart / list / status / switch / set_mode / get_binding。
 */
import { AppError, ErrorCode } from '../../shared/errors'
import type { AppState } from '../../app/state'
import { EventName } from '../../shared/events'
import type { CommandRegistry } from '../registry'
import {
  getLocalProxyManager
} from '../../localproxy/server'
import {
  getInstanceRecord,
  getRouteRecord,
  proxyExists,
  writeRoute,
  currentGeneration
} from '../../localproxy/routes'
import { requireDb } from '../../proxies/endpoint'
import type { LimitOverrides, LocalProxyStatusData } from '../../localproxy/types'

const VALID_MODES = ['direct', 'manual', 'auto'] as const

function parseLimitOverrides(raw: unknown): LimitOverrides | null {
  if (raw === undefined || raw === null) return null
  const value = (raw ?? {}) as Record<string, unknown>
  const pick = (key: string): number | undefined => {
    const v = value[key]
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined
  }
  const overrides: LimitOverrides = {}
  for (const key of [
    'maxConnectionsPerInstance',
    'maxConnectionsGlobal',
    'headerMaxBytes',
    'connectTimeoutMs',
    'idleTimeoutMs'
  ] as const) {
    const v = pick(key)
    if (v !== undefined) overrides[key] = v
  }
  return overrides
}

function parseCandidatesInput(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'failover_candidates 必须是字符串数组')
  }
  const candidates = [...new Set(raw as string[])].filter((id) => id.length > 0)
  // 特殊值仅允许 'direct'（用户明确允许直连兜底）
  const invalid = candidates.filter((id) => id !== 'direct' && !/^[0-9a-fA-F-]{8,}$/.test(id))
  if (invalid.length > 0) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, `候选代理 ID 非法：${invalid.join(', ')}`)
  }
  return candidates
}

function bindingPayload(state: AppState, instanceId: string): Record<string, unknown> {
  const db = requireDb(state)
  const instance = getInstanceRecord(db, instanceId)
  const route = getRouteRecord(db, instanceId)
  const manager = getLocalProxyManager()
  const proxy = route?.proxy_id
    ? (db
        .prepare('SELECT id, name, protocol, host, port FROM proxies WHERE id = ?')
        .get(route.proxy_id) as unknown as
        | { id: string; name: string; protocol: string; host: string; port: number }
        | undefined)
    : undefined
  return {
    instance_id: instance.id,
    instance_name: instance.name,
    require_proxy: instance.require_proxy,
    route: route
      ? {
          mode: route.mode,
          proxy_id: route.proxy_id,
          generation: route.generation,
          auto_failover: route.auto_failover,
          failover_candidates: route.failover_candidates,
          enabled: route.enabled,
          updated_at: route.updated_at
        }
      : null,
    proxy: proxy ?? null,
    listener: manager.status(instanceId)
  }
}

export function registerLocalProxyCommands(registry: CommandRegistry): void {
  registry.register('local_proxy_start', async (args, state) => {
    const db = requireDb(state)
    const instanceId = String(args.instance_id ?? '')
    const instance = getInstanceRecord(db, instanceId)
    if (!instance.enabled) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '实例已停用，无法启动本地代理')
    }
    const manager = getLocalProxyManager()
    const overrides = parseLimitOverrides(args.limits)
    if (overrides?.maxConnectionsGlobal !== undefined) {
      manager.setGlobalLimit(overrides.maxConnectionsGlobal)
    }
    const status = await manager.start(state, instanceId, instance.local_host, instance.local_port, overrides)
    state.logger.info({
      module: 'localproxy',
      event: 'local_proxy_started',
      instance_id: instanceId,
      port: instance.local_port
    })
    return status
  })

  registry.register('local_proxy_stop', async (args, state) => {
    const instanceId = String(args.instance_id ?? '')
    getInstanceRecord(state.database!, instanceId)
    const status = await getLocalProxyManager().stop(instanceId)
    return status
  })

  registry.register('local_proxy_restart', async (args, state) => {
    const db = requireDb(state)
    const instanceId = String(args.instance_id ?? '')
    const instance = getInstanceRecord(db, instanceId)
    const overrides = parseLimitOverrides(args.limits)
    const status = await getLocalProxyManager().restart(
      state,
      instanceId,
      instance.local_host,
      instance.local_port,
      overrides
    )
    return status
  })

  registry.register('local_proxy_list', (_args, state) => {
    const db = requireDb(state)
    const manager = getLocalProxyManager()
    const rows = db
      .prepare('SELECT id FROM browser_instances ORDER BY created_at')
      .all() as unknown as Array<{ id: string }>
    return rows.map((row) => {
      const listener = manager.status(row.id)
      if (listener) return listener
      const instance = getInstanceRecord(db, row.id)
      const status: LocalProxyStatusData = {
        instance_id: row.id,
        host: instance.local_host,
        port: instance.local_port,
        running: false,
        connections: 0,
        total_connections: 0,
        bytes_up: 0,
        bytes_down: 0,
        started_at: null,
        last_error: null
      }
      return status
    })
  })

  registry.register('local_proxy_status', (args, state) => {
    const db = requireDb(state)
    const instanceId = String(args.instance_id ?? '')
    getInstanceRecord(db, instanceId)
    const manager = getLocalProxyManager()
    const listener = manager.status(instanceId)
    if (listener) return listener
    const instance = getInstanceRecord(db, instanceId)
    const status: LocalProxyStatusData = {
      instance_id: instanceId,
      host: instance.local_host,
      port: instance.local_port,
      running: false,
      connections: 0,
      total_connections: 0,
      bytes_up: 0,
      bytes_down: 0,
      started_at: null,
      last_error: null
    }
    return status
  })

  registry.register('local_proxy_switch', (args, state) => {
    const db = requireDb(state)
    const instanceId = String(args.instance_id ?? '')
    getInstanceRecord(db, instanceId)
    const proxyId = String(args.proxy_id ?? '')
    if (!proxyId) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'proxy_id 必须是非空字符串（切换到直连请用 set_mode direct）')
    }
    if (!proxyExists(db, proxyId)) {
      throw new AppError(ErrorCode.PROXY_NOT_FOUND, `代理不存在：${proxyId}`, { id: proxyId })
    }
    const expectedGeneration = Number(args.expected_generation ?? -1)
    const { generation } = writeRoute(state, instanceId, proxyId, expectedGeneration)
    state.emitEvent(EventName.PROXY_SWITCHED, { instance_id: instanceId, proxy_id: proxyId, generation }, instanceId)
    state.emitEvent(EventName.ROUTE_CHANGED, { instance_id: instanceId, proxy_id: proxyId, generation }, instanceId)
    return bindingPayload(state, instanceId)
  })

  registry.register('local_proxy_set_mode', (args, state) => {
    const db = requireDb(state)
    const instanceId = String(args.instance_id ?? '')
    getInstanceRecord(db, instanceId)
    const mode = String(args.mode ?? '')
    if (!(VALID_MODES as readonly string[]).includes(mode)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, `mode 必须是 ${VALID_MODES.join('/')}`)
    }
    const existing = getRouteRecord(db, instanceId)
    if (mode === 'manual' && !existing?.proxy_id) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '切换到 manual 前请先绑定代理（local_proxy_switch）')
    }
    const autoFailover =
      args.auto_failover !== undefined ? args.auto_failover === true : existing?.auto_failover ?? false
    let candidates: string[] | undefined
    if (args.failover_candidates !== undefined) {
      candidates = parseCandidatesInput(args.failover_candidates)
    }
    const proxyId = mode === 'direct' ? null : existing?.proxy_id ?? null
    const expectedGeneration = Number(args.expected_generation ?? -1)
    const { generation } = writeRoute(state, instanceId, proxyId, expectedGeneration, {
      mode: mode as 'direct' | 'manual' | 'auto',
      autoFailover,
      ...(candidates !== undefined ? { failoverCandidates: candidates } : {})
    })
    state.emitEvent(EventName.ROUTE_CHANGED, { instance_id: instanceId, mode, generation }, instanceId)
    return bindingPayload(state, instanceId)
  })

  registry.register('local_proxy_get_binding', (args, state) => {
    const instanceId = String(args.instance_id ?? '')
    return bindingPayload(state, instanceId)
  })

  registry.register('local_proxy_connections', (args, state) => {
    const db = requireDb(state)
    const instanceId = String(args.instance_id ?? '')
    getInstanceRecord(db, instanceId)
    return { connections: getLocalProxyManager().connections(instanceId) }
  })
}

/** 应用退出时停止全部本地代理 listener（规格 §6.4）。 */
export async function disposeLocalProxyListeners(): Promise<void> {
  await getLocalProxyManager().stopAll()
}

/** 路由 generation 快照（browsers.ts 集成用）。 */
export { currentGeneration }
