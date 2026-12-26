/**
 * 系统代理命令（规格 §9.6 / TASK 07）。
 *
 * 覆盖：system_proxy_get / enable / disable / switch / backup / restore。
 * 安全与恢复约束（规格 §7.3）：
 * - 启用前强制读取平台快照存入 backup_json（修改前必须备份）。
 * - 恢复时只写回快照记录的字段；若检测到用户在运行期间手动改过系统设置，
 *   先返回 needs_confirm 等前端确认（force=true 才覆盖）。
 * - 启用记录 enable_session_id；应用重启后若仍为启用态（异常退出/崩溃残留），
 *   system_proxy_get 返回 recovery_required=true，由前端弹恢复提示。
 * - 正常退出时 main.ts 在关闭数据库前调用 restoreSystemProxyOnExit 自动恢复。
 * - 系统代理实例通过 proxy_routes(instance_id='system') 统一实例标识，
 *   与浏览器实例逻辑解耦（同一套 generation 乐观并发）。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { CommandRegistry } from '../registry'
import { AppError, ErrorCode } from '../../shared/errors'
import type { AppState } from '../../app/state'
import { EventName } from '../../shared/events'
import {
  DEFAULT_BYPASS,
  getSystemProxyPlatform,
  PlatformWriteError,
  type SystemProxySnapshot,
  type SystemProxyTarget,
  type SystemProxyProtocol
} from '../../systemproxy/platform'
import { isValidHost, isValidPort } from '../../proxies/model'
import { recordNetworkEvent } from '../../monitor/events'

const SYSTEM_INSTANCE_ID = 'system'
const PROTOCOLS = ['http', 'https', 'socks4', 'socks4a', 'socks5'] as const

interface SystemProxyRow {
  id: string
  enabled: number
  local_port: number
  backup_json: string | null
  platform_service_id: string | null
  updated_at: string
  written_json: string | null
  enable_session_id: string | null
}

interface BackupEnvelope {
  snapshot: SystemProxySnapshot
  taken_at: string
}

interface WrittenEnvelope {
  raw: Record<string, string | null>
  target: SystemProxyTarget
  written_at: string
}

export interface SystemProxyRecord {
  enabled: boolean
  generation: number
  upstream: { id: string; name: string; protocol: string; host: string; port: number } | null
  has_backup: boolean
  backup_taken_at: string | null
  local_port: number
  updated_at: string
}

export interface SystemProxyStatus {
  platform: 'windows' | 'macos' | 'linux'
  supported: boolean
  unsupported_reason: string | null
  capabilities: string
  current: SystemProxySnapshot | null
  record: SystemProxyRecord
  recovery_required: boolean
  recovery_message: string | null
  /** true=用户手动改动过（启用期间与写入值不一致）；null=无法判定（如无写入记录）。 */
  drift: boolean | null
}

/** 本会话标识：启用时写入 enable_session_id，重启后比对用于异常退出恢复检测。 */
const currentSessionId = randomUUID()

function requireDb(state: AppState): DatabaseSync {
  const db = state.database
  if (!db) throw new AppError(ErrorCode.DB_ERROR, 'database is not initialized')
  return db
}

function getRow(db: DatabaseSync): SystemProxyRow {
  const row = db
    .prepare('SELECT * FROM system_proxy_settings WHERE id = ?')
    .get(SYSTEM_INSTANCE_ID) as unknown as SystemProxyRow | undefined
  if (!row) throw new AppError(ErrorCode.DB_ERROR, 'system_proxy_settings 种子行缺失')
  return row
}

function parseSnapshot(row: SystemProxyRow): SystemProxySnapshot | null {
  if (!row.backup_json) return null
  try {
    const envelope = JSON.parse(row.backup_json) as BackupEnvelope
    return envelope.snapshot ?? null
  } catch {
    return null
  }
}

function getRouteGeneration(db: DatabaseSync): { generation: number; proxy_id: string | null } {
  const route = db
    .prepare('SELECT generation, proxy_id FROM proxy_routes WHERE instance_id = ?')
    .get(SYSTEM_INSTANCE_ID) as unknown as
    | { generation: number; proxy_id: string | null }
    | undefined
  return route ?? { generation: 0, proxy_id: null }
}

/** proxy_routes 写入（与浏览器命令同一套乐观并发语义）。 */
function bindRoute(
  db: DatabaseSync,
  state: AppState,
  proxyId: string | null,
  expectedGeneration: number
): void {
  const route = getRouteGeneration(db)
  if (route.generation > 0 || proxyId !== null) {
    if (expectedGeneration >= 0 && route.generation !== expectedGeneration) {
      throw new AppError(
        ErrorCode.ROUTE_VERSION_CONFLICT,
        `路由版本冲突：当前 generation=${route.generation}，请求基于 ${expectedGeneration}`
      )
    }
  }
  const now = new Date().toISOString()
  const mode = proxyId ? 'manual' : 'direct'
  const existing = db
    .prepare('SELECT id FROM proxy_routes WHERE instance_id = ?')
    .get(SYSTEM_INSTANCE_ID) as unknown as { id: string } | undefined
  if (existing) {
    db.prepare(
      'UPDATE proxy_routes SET proxy_id = ?, mode = ?, generation = generation + 1, updated_at = ? WHERE instance_id = ?'
    ).run(proxyId, mode, now, SYSTEM_INSTANCE_ID)
  } else {
    db.prepare(
      'INSERT INTO proxy_routes (id, instance_id, proxy_id, mode, generation, auto_failover, enabled, updated_at) VALUES (?, ?, ?, ?, ?, 0, 1, ?)'
    ).run(randomUUID(), SYSTEM_INSTANCE_ID, proxyId, mode, Math.max(1, route.generation + 1), now)
  }
  state.logger.info({
    module: 'systemproxy',
    event: 'route_changed',
    instance_id: SYSTEM_INSTANCE_ID,
    proxy_id: proxyId ?? undefined,
    mode
  })
}

/** 校验并返回上游代理（系统代理层无法认证、无法与 https 上游做 TLS 握手）。 */
function requireUpstreamProxy(
  db: DatabaseSync,
  proxyId: string
): { id: string; name: string; protocol: SystemProxyProtocol; host: string; port: number } {
  const proxy = db
    .prepare('SELECT id, name, protocol, host, port, credential_ref FROM proxies WHERE id = ?')
    .get(proxyId) as
    | { id: string; name: string; protocol: string; host: string; port: number; credential_ref: string | null }
    | undefined
  if (!proxy) throw new AppError(ErrorCode.PROXY_NOT_FOUND, `proxy not found: ${proxyId}`)
  if (!(PROTOCOLS as readonly string[]).includes(proxy.protocol)) {
    throw new AppError(ErrorCode.INVALID_PROXY_CONFIG, `代理协议无效：${proxy.protocol}`)
  }
  if (!isValidHost(proxy.host) || !isValidPort(proxy.port)) {
    throw new AppError(ErrorCode.INVALID_PROXY_CONFIG, '代理地址无效，请先修正代理配置')
  }
  if (proxy.credential_ref !== null) {
    throw new AppError(
      ErrorCode.INVALID_PROXY_CONFIG,
      '该代理需要认证，系统代理层无法传递凭据；请使用浏览器实例代理或等待本地入口（TASK 04）可用'
    )
  }
  if (proxy.protocol === 'https') {
    throw new AppError(
      ErrorCode.INVALID_PROXY_CONFIG,
      'https 上游需要 TLS 握手，系统代理层无法直连；请使用 http/socks 代理或等待本地入口（TASK 04）可用'
    )
  }
  return proxy as { id: string; name: string; protocol: SystemProxyProtocol; host: string; port: number }
}

function normalizeBypass(input: unknown): string[] {
  if (input === undefined || input === null) return [...DEFAULT_BYPASS]
  if (!Array.isArray(input)) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'bypass 必须是字符串数组')
  }
  const items = input.map((item) => String(item).trim()).filter((item) => item.length > 0)
  return items.length > 0 ? items : [...DEFAULT_BYPASS]
}

function mapPlatformWriteError(error: unknown): never {
  if (error instanceof PlatformWriteError) {
    throw new AppError(
      error.permissionDenied
        ? ErrorCode.SYSTEM_PROXY_PERMISSION_DENIED
        : ErrorCode.INTERNAL_ERROR,
      error.message
    )
  }
  throw error
}

function snapshotFromRaw(
  platform: ReturnType<typeof getSystemProxyPlatform>,
  raw: Record<string, string | null>,
  serviceId: string
): SystemProxySnapshot {
  return {
    platform: platform.platform,
    service_id: serviceId,
    raw,
    summary: platform.describeRaw
      ? platform.describeRaw(raw)
      : Object.entries(raw)
          .map(([key, value]) => `${key}=${value ?? '-'}`)
          .join('，')
  }
}

function applyPlatformWrite(
  platform: ReturnType<typeof getSystemProxyPlatform>,
  target: SystemProxyTarget
): WrittenEnvelope {
  let raw: Record<string, string | null>
  try {
    // 单进程写+回读，避免写完后再起一个 read 子进程
    raw = platform.writeAndRead
      ? platform.writeAndRead(target)
      : (platform.write(target), platform.read().raw)
  } catch (error) {
    mapPlatformWriteError(error)
  }
  // 记录写入后的真实平台状态，用于运行期间用户改动检测
  return { raw, target, written_at: new Date().toISOString() }
}

/** 统一构建完整状态；currentOverride 来自写/恢复命令的同进程回读结果。 */
function buildStatus(
  db: DatabaseSync,
  row: SystemProxyRow,
  platform: ReturnType<typeof getSystemProxyPlatform>,
  currentOverride?: SystemProxySnapshot | null
): SystemProxyStatus {
  const supported = platform.isSupported()
  const current = currentOverride !== undefined ? currentOverride : supported ? platform.read() : null

  let drift: boolean | null = null
  if (row.enabled === 1 && row.written_json) {
    try {
      const written = JSON.parse(row.written_json) as WrittenEnvelope
      drift = current !== null && diffRawKeys(current.raw, written.raw).length > 0
    } catch {
      drift = null
    }
  }

  let recoveryRequired = false
  let recoveryMessage: string | null = null
  if (row.enabled === 1 && row.enable_session_id !== currentSessionId) {
    recoveryRequired = true
    recoveryMessage =
      '检测到上次应用退出（或异常退出）时系统代理仍处于启用状态。' +
      '如需恢复原有网络配置，请点击"恢复原始配置"。'
  }

  return {
    platform: platform.platform,
    supported,
    unsupported_reason: platform.unsupportedReason(),
    capabilities: platform.capabilities,
    current,
    record: recordToStatusRecord(db, row),
    recovery_required: recoveryRequired,
    recovery_message: recoveryMessage,
    drift
  } satisfies SystemProxyStatus
}

function recordToStatusRecord(db: DatabaseSync, row: SystemProxyRow): SystemProxyRecord {
  const route = getRouteGeneration(db)
  const upstream = route.proxy_id
    ? (db
        .prepare('SELECT id, name, protocol, host, port FROM proxies WHERE id = ?')
        .get(route.proxy_id) as
        | { id: string; name: string; protocol: string; host: string; port: number }
        | undefined)
    : undefined
  let backupTakenAt: string | null = null
  if (row.backup_json) {
    try {
      backupTakenAt = (JSON.parse(row.backup_json) as BackupEnvelope).taken_at ?? null
    } catch {
      backupTakenAt = null
    }
  }
  return {
    enabled: row.enabled === 1,
    generation: route.generation,
    upstream: upstream ?? null,
    has_backup: row.backup_json !== null,
    backup_taken_at: backupTakenAt,
    local_port: row.local_port,
    updated_at: row.updated_at
  }
}

function diffRawKeys(
  current: Record<string, string | null>,
  written: Record<string, string | null>
): string[] {
  const keys = new Set([...Object.keys(current), ...Object.keys(written)])
  const drift: string[] = []
  for (const key of keys) {
    if ((current[key] ?? null) !== (written[key] ?? null)) drift.push(key)
  }
  return drift.sort()
}

/** 注册系统代理命令（TASK 07，规格 §9.6）。 */
export function registerSystemProxyCommands(registry: CommandRegistry): void {
  registry.register('system_proxy_get', (_args, state) => {
    const db = requireDb(state)
    return buildStatus(db, getRow(db), getSystemProxyPlatform())
  })

  registry.register('system_proxy_enable', (args, state) => {
    const db = requireDb(state)
    const row = getRow(db)
    const platform = getSystemProxyPlatform()
    if (!platform.isSupported()) {
      throw new AppError(
        ErrorCode.SYSTEM_PROXY_PERMISSION_DENIED,
        `当前平台不支持系统代理管理：${platform.unsupportedReason() ?? '未知原因'}`
      )
    }
    if (row.enabled === 1) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '系统代理已启用，请先禁用或使用 system_proxy_switch')
    }
    const proxy = requireUpstreamProxy(db, String(args.proxy_id ?? ''))
    const bypass = normalizeBypass(args.bypass)
    const target: SystemProxyTarget = {
      protocol: proxy.protocol,
      host: proxy.host,
      port: proxy.port,
      bypass
    }

    // 1. 修改前强制备份
    let snapshot: SystemProxySnapshot
    try {
      snapshot = platform.read()
    } catch (error) {
      throw new AppError(ErrorCode.INTERNAL_ERROR, `读取系统代理配置失败：${String(error)}`)
    }
    // 2. 写入平台设置
    const written = applyPlatformWrite(platform, target)
    // 3. 路由绑定（统一实例标识 system）+ 状态落库
    bindRoute(db, state, proxy.id, Number(args.expected_generation ?? -1))
    const now = new Date().toISOString()
    db.prepare(
      `UPDATE system_proxy_settings
       SET enabled = 1, backup_json = ?, written_json = ?, enable_session_id = ?,
           platform_service_id = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      JSON.stringify({ snapshot, taken_at: now } satisfies BackupEnvelope),
      JSON.stringify(written),
      currentSessionId,
      snapshot.service_id,
      now,
      SYSTEM_INSTANCE_ID
    )
    state.logger.info({
      module: 'systemproxy',
      event: 'system_proxy_enabled',
      proxy_id: proxy.id,
      protocol: proxy.protocol,
      endpoint: `${proxy.host}:${proxy.port}`
    })
    state.emitEvent(EventName.SYSTEM_PROXY_CHANGED, { action: 'enabled', proxy_id: proxy.id }, SYSTEM_INSTANCE_ID)
    recordNetworkEvent(state, {
      eventType: 'system_proxy_enabled',
      severity: 'info',
      message: `系统代理已启用：${proxy.host}:${proxy.port}（原配置已备份）`,
      instanceId: SYSTEM_INSTANCE_ID,
      details: { proxy_id: proxy.id, protocol: proxy.protocol }
    })
    const updated = getRow(db)
    const current = snapshotFromRaw(platform, written.raw, updated.platform_service_id ?? snapshot.service_id)
    return {
      record: recordToStatusRecord(db, updated),
      backup_summary: snapshot.summary,
      status: buildStatus(db, updated, platform, current)
    }
  })

  registry.register('system_proxy_switch', (args, state) => {
    const db = requireDb(state)
    const row = getRow(db)
    if (row.enabled !== 1) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '系统代理未启用，请先启用')
    }
    const platform = getSystemProxyPlatform()
    const proxy = requireUpstreamProxy(db, String(args.proxy_id ?? ''))
    const bypass = normalizeBypass(args.bypass)
    const target: SystemProxyTarget = {
      protocol: proxy.protocol,
      host: proxy.host,
      port: proxy.port,
      bypass
    }
    const written = applyPlatformWrite(platform, target)
    bindRoute(db, state, proxy.id, Number(args.expected_generation ?? -1))
    db.prepare(
      'UPDATE system_proxy_settings SET written_json = ?, updated_at = ? WHERE id = ?'
    ).run(JSON.stringify(written), new Date().toISOString(), SYSTEM_INSTANCE_ID)
    state.logger.info({
      module: 'systemproxy',
      event: 'system_proxy_switched',
      proxy_id: proxy.id,
      endpoint: `${proxy.host}:${proxy.port}`
    })
    state.emitEvent(EventName.SYSTEM_PROXY_CHANGED, { action: 'switched', proxy_id: proxy.id }, SYSTEM_INSTANCE_ID)
    recordNetworkEvent(state, {
      eventType: 'system_proxy_switched',
      severity: 'info',
      message: `系统代理已切换上游：${proxy.host}:${proxy.port}`,
      instanceId: SYSTEM_INSTANCE_ID,
      details: { proxy_id: proxy.id, protocol: proxy.protocol }
    })
    const updated = getRow(db)
    const current = snapshotFromRaw(platform, written.raw, updated.platform_service_id ?? '')
    return {
      record: recordToStatusRecord(db, updated),
      status: buildStatus(db, updated, platform, current)
    }
  })

  registry.register('system_proxy_disable', (args, state) => {
    const db = requireDb(state)
    const row = getRow(db)
    if (row.enabled !== 1) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '系统代理未启用')
    }
    const snapshot = parseSnapshot(row)
    if (!snapshot) {
      throw new AppError(
        ErrorCode.SYSTEM_PROXY_BACKUP_MISSING,
        '找不到原始系统配置备份，无法安全恢复；请手动检查系统代理设置'
      )
    }
    const restoredRaw = restorePlatform(state, snapshot)
    bindRoute(db, state, null, Number(args.expected_generation ?? -1))
    db.prepare(
      `UPDATE system_proxy_settings
       SET enabled = 0, backup_json = NULL, written_json = NULL, enable_session_id = NULL, updated_at = ?
       WHERE id = ?`
    ).run(new Date().toISOString(), SYSTEM_INSTANCE_ID)
    state.logger.info({ module: 'systemproxy', event: 'system_proxy_disabled' })
    state.emitEvent(EventName.SYSTEM_PROXY_CHANGED, { action: 'disabled' }, SYSTEM_INSTANCE_ID)
    recordNetworkEvent(state, {
      eventType: 'system_proxy_disabled',
      severity: 'info',
      message: '系统代理已禁用，原配置已恢复',
      instanceId: SYSTEM_INSTANCE_ID
    })
    const updated = getRow(db)
    const current = snapshotFromRaw(
      getSystemProxyPlatform(),
      restoredRaw,
      updated.platform_service_id ?? snapshot.service_id
    )
    return {
      record: recordToStatusRecord(db, updated),
      restored_summary: snapshot.summary,
      status: buildStatus(db, updated, getSystemProxyPlatform(), current)
    }
  })

  registry.register('system_proxy_backup', (_args, state) => {
    const db = requireDb(state)
    const row = getRow(db)
    if (row.enabled === 1) {
      // 启用期间重新备份会把"经代理的状态"存成原始快照，丢失真正原配置。
      throw new AppError(
        ErrorCode.INVALID_ARGUMENT,
        '系统代理启用期间不能重新备份（会覆盖原始配置快照）；如需更新备份请先禁用'
      )
    }
    const platform = getSystemProxyPlatform()
    if (!platform.isSupported()) {
      throw new AppError(
        ErrorCode.SYSTEM_PROXY_PERMISSION_DENIED,
        `当前平台不支持系统代理管理：${platform.unsupportedReason() ?? '未知原因'}`
      )
    }
    const snapshot = platform.read()
    const takenAt = new Date().toISOString()
    db.prepare('UPDATE system_proxy_settings SET backup_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify({ snapshot, taken_at: takenAt } satisfies BackupEnvelope),
      takenAt,
      SYSTEM_INSTANCE_ID
    )
    state.logger.info({ module: 'systemproxy', event: 'system_proxy_backup_saved' })
    return { snapshot, taken_at: takenAt }
  })

  registry.register('system_proxy_restore', (args, state) => {
    const db = requireDb(state)
    const row = getRow(db)
    const snapshot = parseSnapshot(row)
    if (!snapshot) {
      throw new AppError(ErrorCode.SYSTEM_PROXY_BACKUP_MISSING, '找不到原始系统配置备份')
    }
    const platform = getSystemProxyPlatform()
    // 漂移检测：启用期间用户手动改过设置 → 先确认再覆盖
    let driftKeys: string[] = []
    if (row.enabled === 1 && row.written_json) {
      try {
        const written = JSON.parse(row.written_json) as WrittenEnvelope
        const current = platform.read()
        driftKeys = diffRawKeys(current.raw, written.raw)
      } catch {
        driftKeys = []
      }
    }
    if (driftKeys.length > 0 && args.force !== true) {
      return {
        needs_confirm: true,
        drift_fields: driftKeys,
        backup_summary: snapshot.summary,
        message:
          '检测到系统代理设置在本应用之外被修改过，恢复将覆盖这些改动。请确认是否继续。'
      }
    }
    const restoredRaw = restorePlatform(state, snapshot)
    const wasEnabled = row.enabled === 1
    if (wasEnabled) {
      bindRoute(db, state, null, Number(args.expected_generation ?? -1))
      db.prepare(
        `UPDATE system_proxy_settings
         SET enabled = 0, backup_json = NULL, written_json = NULL, enable_session_id = NULL, updated_at = ?
         WHERE id = ?`
      ).run(new Date().toISOString(), SYSTEM_INSTANCE_ID)
    } else {
      db.prepare('UPDATE system_proxy_settings SET backup_json = NULL, updated_at = ? WHERE id = ?').run(
        new Date().toISOString(),
        SYSTEM_INSTANCE_ID
      )
    }
    state.logger.info({
      module: 'systemproxy',
      event: 'system_proxy_restored',
      was_enabled: wasEnabled,
      forced: args.force === true,
      drift_fields: driftKeys.length
    })
    state.emitEvent(EventName.SYSTEM_PROXY_CHANGED, { action: 'restored', drift: driftKeys.length > 0 }, SYSTEM_INSTANCE_ID)
    recordNetworkEvent(state, {
      eventType: 'system_proxy_restored',
      severity: driftKeys.length > 0 ? 'warning' : 'info',
      message:
        driftKeys.length > 0
          ? `系统代理已强制恢复（检测到 ${driftKeys.length} 处用户手动改动）`
          : '系统代理已恢复原始配置',
      instanceId: SYSTEM_INSTANCE_ID,
      details: { drift_fields: driftKeys, forced: args.force === true }
    })
    const updated = getRow(db)
    const current = snapshotFromRaw(
      getSystemProxyPlatform(),
      restoredRaw,
      updated.platform_service_id ?? snapshot.service_id
    )
    return {
      restored: true,
      was_enabled: wasEnabled,
      drift: driftKeys.length > 0,
      drift_fields: driftKeys,
      backup_summary: snapshot.summary,
      status: buildStatus(db, updated, getSystemProxyPlatform(), current)
    }
  })
}

function restorePlatform(
  state: AppState,
  snapshot: SystemProxySnapshot
): Record<string, string | null> {
  const platform = getSystemProxyPlatform()
  let raw: Record<string, string | null>
  try {
    raw = platform.restoreAndRead
      ? platform.restoreAndRead(snapshot)
      : (platform.restore(snapshot), platform.read().raw)
  } catch (error) {
    mapPlatformWriteError(error)
  }
  state.logger.info({
    module: 'systemproxy',
    event: 'platform_restored',
    platform: snapshot.platform,
    service_id: snapshot.service_id
  })
  return raw
}

/**
 * 应用正常退出时自动恢复（规格 §11：退出时检查系统代理状态，避免设置残留）。
 * 必须在数据库关闭前同步调用（main.ts before-quit 早于 lifecycle 清理）。
 */
export function restoreSystemProxyOnExit(state: AppState): void {
  try {
    const db = state.database
    if (!db) return
    const row = db
      .prepare('SELECT * FROM system_proxy_settings WHERE id = ?')
      .get(SYSTEM_INSTANCE_ID) as unknown as SystemProxyRow | undefined
    if (!row || row.enabled !== 1) return
    const snapshot = parseSnapshot(row)
    if (!snapshot) {
      state.logger.warn?.({
        module: 'systemproxy',
        event: 'exit_restore_skipped',
        reason: 'SYSTEM_PROXY_BACKUP_MISSING'
      })
      return
    }
    restorePlatform(state, snapshot)
    db.prepare(
      `UPDATE system_proxy_settings
       SET enabled = 0, backup_json = NULL, written_json = NULL, enable_session_id = NULL, updated_at = ?
       WHERE id = ?`
    ).run(new Date().toISOString(), SYSTEM_INSTANCE_ID)
    state.logger.info({ module: 'systemproxy', event: 'exit_restore_done' })
  } catch (error) {
    // 退出钩子失败只记日志：下次启动靠 enable_session_id 检测并提示恢复
    state.logger.warn?.({
      module: 'systemproxy',
      event: 'exit_restore_failed',
      reason: String(error)
    })
  }
}
