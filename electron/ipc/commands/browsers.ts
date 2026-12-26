/** 浏览器管理命令（TASK 06，规格 §9.3）。 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AppError, ErrorCode } from '../../shared/errors'
import type { AppState } from '../../app/state'
import { EventName } from '../../shared/events'
import { scanBrowsers, type BrowserType } from '../../browsers/scanner'
import { toEndpoint, buildLaunchPlan, CHROMIUM_SANDBOX_CRASH_CODE } from '../../browsers/launcher'
import { BrowserRuntime, type RunningStatus } from '../../browsers/runtime'
import { recordNetworkEvent } from '../../monitor/events'
import { getLocalProxyManager } from '../../localproxy/server'

const BROWSER_TYPES = ['chrome', 'edge', 'firefox', 'brave'] as const
const INSTANCE_SELECT = 'SELECT * FROM browser_instances'

interface InstanceRow {
  id: string
  name: string
  browser_type: string
  executable_path: string
  profile_path: string
  local_host: string
  local_port: number
  proxy_mode: string
  require_proxy: number
  enabled: number
  created_at: string
  updated_at: string
}

interface RouteRow {
  id: string
  instance_id: string
  proxy_id: string | null
  mode: string
  generation: number
  auto_failover: number
  enabled: number
  updated_at: string
}

export interface BrowserInstanceRecord {
  id: string
  name: string
  browser_type: BrowserType
  executable_path: string
  profile_path: string
  local_host: string
  local_port: number
  proxy_mode: string
  require_proxy: boolean
  enabled: boolean
  created_at: string
  updated_at: string
  /** 绑定的代理（bind 之后的运行态信息）。 */
  bound_proxy: { id: string; name: string; protocol: string; host: string; port: number } | null
  route_generation: number
  running: boolean
  pid: number | null
  started_at: string | null
  uptime_seconds: number | null
}

export interface ScanResult {
  browser_type: BrowserType
  name: string
  executable_path: string
}

function requireDb(state: AppState): DatabaseSync {
  const db = state.database
  if (!db) throw new AppError(ErrorCode.DB_ERROR, 'database is not initialized')
  return db
}

function rowToInstance(row: InstanceRow, db: DatabaseSync, runtime: BrowserRuntime): BrowserInstanceRecord {
  const route = db.prepare('SELECT * FROM proxy_routes WHERE instance_id = ?').get(row.id) as
    | RouteRow
    | undefined
  const bound = route?.proxy_id
    ? (db.prepare('SELECT id, name, protocol, host, port FROM proxies WHERE id = ?').get(route.proxy_id) as
        | { id: string; name: string; protocol: string; host: string; port: number }
        | undefined)
    : undefined
  const status: RunningStatus = runtime.status(row.id)
  return {
    id: row.id,
    name: row.name,
    browser_type: (BROWSER_TYPES as readonly string[]).includes(row.browser_type)
      ? (row.browser_type as BrowserType)
      : 'chrome',
    executable_path: row.executable_path,
    profile_path: row.profile_path,
    local_host: row.local_host,
    local_port: row.local_port,
    proxy_mode: row.proxy_mode,
    require_proxy: row.require_proxy === 1,
    enabled: row.enabled === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
    bound_proxy: bound ?? null,
    route_generation: route?.generation ?? 0,
    running: status.running,
    pid: status.pid,
    started_at: status.started_at,
    uptime_seconds: status.uptime_seconds
  }
}

function getInstanceRow(db: DatabaseSync, id: string): InstanceRow {
  const row = db.prepare(`${INSTANCE_SELECT} WHERE id = ?`).get(id) as unknown as InstanceRow | undefined
  if (!row) throw new AppError(ErrorCode.INSTANCE_NOT_FOUND, `browser instance not found: ${id}`, { id })
  return row
}

function getRouteRow(db: DatabaseSync, instanceId: string): RouteRow | undefined {
  return db.prepare('SELECT * FROM proxy_routes WHERE instance_id = ?').get(instanceId) as
    | RouteRow
    | undefined
}

function normalizeType(value: unknown): BrowserType {
  const raw = String(value ?? '').toLowerCase()
  if (!(BROWSER_TYPES as readonly string[]).includes(raw)) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, `browser_type 必须是 ${BROWSER_TYPES.join('/')}`)
  }
  return raw as BrowserType
}

/** 校验输入并生成 patch 字段（更新时 merge 现值）。 */
function buildInstancePatch(db: DatabaseSync, input: Record<string, unknown>, existing?: InstanceRow): Partial<InstanceRow> {
  const patch: Partial<InstanceRow> = {}
  if (input.name !== undefined || !existing) {
    const name = String(input.name ?? '').trim()
    if (name.length < 1 || name.length > 60) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '名称长度需在 1-60 之间')
    }
    patch.name = name
  }
  if (input.browser_type !== undefined || !existing) {
    patch.browser_type = normalizeType(input.browser_type ?? existing?.browser_type ?? 'chrome')
  }
  if (input.executable_path !== undefined || !existing) {
    const path = String(input.executable_path ?? '').trim()
    if (!path) throw new AppError(ErrorCode.INVALID_ARGUMENT, '可执行文件路径不能为空')
    if (!existsSync(path)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, `可执行文件不存在：${path}`)
    }
    patch.executable_path = path
  }
  if (input.profile_path !== undefined) {
    const path = String(input.profile_path ?? '').trim()
    if (path && !existsSync(path)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, `Profile 目录不存在：${path}`)
    }
    patch.profile_path = path
  }
  if (input.local_port !== undefined) {
    const port = Number(input.local_port)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new AppError(ErrorCode.PORT_IN_USE, '端口需在 1024-65535 之间')
    }
    const clash = db
      .prepare('SELECT id FROM browser_instances WHERE local_port = ? AND id != ?')
      .get(port, existing?.id ?? '') as unknown as { id: string } | undefined
    if (clash) throw new AppError(ErrorCode.PORT_IN_USE, `端口 ${port} 已被其他实例占用`)
    patch.local_port = port
  }
  if (input.proxy_mode !== undefined) {
    const mode = String(input.proxy_mode)
    if (!['direct', 'manual', 'auto'].includes(mode)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'proxy_mode 必须是 direct/manual/auto')
    }
    patch.proxy_mode = mode
  }
  if (input.require_proxy !== undefined) {
    patch.require_proxy = input.require_proxy === true || input.require_proxy === 1 ? 1 : 0
  }
  if (input.enabled !== undefined) {
    patch.enabled = input.enabled === true || input.enabled === 1 ? 1 : 0
  }
  return patch
}

let sharedRuntime: BrowserRuntime | null = null

export function getBrowserRuntime(): BrowserRuntime {
  if (!sharedRuntime) sharedRuntime = new BrowserRuntime()
  return sharedRuntime
}

/** 应用退出时停止所有由本应用启动的浏览器实例。 */
export async function disposeBrowserRuntime(): Promise<void> {
  await getBrowserRuntime().stopAllOwned()
  sharedRuntime = null
}

export function registerBrowserCommands(registry: import('../registry').CommandRegistry): void {
  registry.register('browser_scan', async () => {
    const candidates = await scanBrowsers()
    const result: ScanResult[] = candidates.map((item) => ({
      browser_type: item.browser_type,
      name: item.name,
      executable_path: item.executable_path
    }))
    return result
  })

  registry.register('browser_add', async (args, state) => {
    const db = requireDb(state)
    const patch = buildInstancePatch(db, args)
    if (patch.name === undefined || patch.executable_path === undefined) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'name 与 executable_path 为必填')
    }
    const id = randomUUID()
    const now = new Date().toISOString()
    // 默认 Profile：受管目录 userData/profiles/<id>
    const profilePath =
      (patch.profile_path as string | undefined) ?? join(state.info.userDataDir, 'profiles', id)
    const port = (patch.local_port as number | undefined) ?? (await allocateFreePort(db))
    db.prepare(
      `INSERT INTO browser_instances
       (id, name, browser_type, executable_path, profile_path, local_host, local_port, proxy_mode, require_proxy, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '127.0.0.1', ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      patch.name,
      patch.browser_type ?? 'chrome',
      patch.executable_path,
      profilePath,
      port,
      (patch.proxy_mode as string | undefined) ?? 'manual',
      (patch.require_proxy as number | undefined) ?? 1,
      (patch.enabled as number | undefined) ?? 1,
      now,
      now
    )
    db.prepare(
      `INSERT INTO proxy_routes (id, instance_id, proxy_id, mode, generation, auto_failover, enabled, updated_at)
       VALUES (?, ?, NULL, ?, 0, 0, 1, ?)`
    ).run(randomUUID(), id, (patch.proxy_mode as string | undefined) ?? 'manual', now)
    return rowToInstance(getInstanceRow(db, id), db, getBrowserRuntime())
  })

  registry.register('browser_update', (args, state) => {
    const db = requireDb(state)
    const id = String(args.id ?? '')
    const existing = getInstanceRow(db, id)
    if (getBrowserRuntime().isRunning(id)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '实例运行中，请先停止再修改')
    }
    const patch = buildInstancePatch(db, args as Record<string, unknown>, existing)
    const keys = Object.keys(patch)
    if (keys.length > 0) {
      const sets = keys.map((key) => `${key} = ?`).join(', ')
      db.prepare(`UPDATE browser_instances SET ${sets}, updated_at = ? WHERE id = ?`).run(
        ...(keys.map((key) => (patch as Record<string, unknown>)[key]) as never[]),
        new Date().toISOString(),
        id
      )
    }
    return rowToInstance(getInstanceRow(db, id), db, getBrowserRuntime())
  })

  registry.register('browser_delete', (args, state) => {
    const db = requireDb(state)
    const id = String(args.id ?? '')
    const existing = getInstanceRow(db, id)
    if (getBrowserRuntime().isRunning(id)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '实例运行中，无法删除')
    }
    db.prepare('DELETE FROM proxy_routes WHERE instance_id = ?').run(id)
    db.prepare('DELETE FROM browser_instances WHERE id = ?').run(id)
    // 受管 profile 目录一并清理；用户自选目录不动
    const managedRoot = join(state.info.userDataDir, 'profiles')
    if (existing.profile_path.startsWith(managedRoot)) {
      try {
        rmSync(existing.profile_path, { recursive: true, force: true })
      } catch (error) {
        state.logger.warn?.({
          module: 'browsers',
          event: 'profile_cleanup_failed',
          path: existing.profile_path,
          reason: String(error)
        })
      }
    }
    return { id, deleted: true }
  })

  registry.register('browser_list', (_args, state) => {
    const db = requireDb(state)
    const rows = db.prepare(`${INSTANCE_SELECT} ORDER BY created_at`).all() as unknown as InstanceRow[]
    return rows.map((row) => rowToInstance(row, db, getBrowserRuntime()))
  })

  registry.register('browser_profile_create', async (args, state) => {
    const db = requireDb(state)
    const browserId = String(args.browser_id ?? '')
    const base = getInstanceRow(db, browserId)
    const input = (args.input ?? args) as Record<string, unknown>
    const id = randomUUID()
    const now = new Date().toISOString()
    const name = String(input.name ?? `${base.name} - 新 Profile`).trim().slice(0, 60) || `${base.name} Profile`
    const profilePath = join(state.info.userDataDir, 'profiles', id)
    const port = await allocateFreePort(db)
    db.prepare(
      `INSERT INTO browser_instances
       (id, name, browser_type, executable_path, profile_path, local_host, local_port, proxy_mode, require_proxy, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '127.0.0.1', ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      name,
      base.browser_type,
      base.executable_path,
      profilePath,
      port,
      base.proxy_mode,
      base.require_proxy,
      base.enabled,
      now,
      now
    )
    db.prepare(
      `INSERT INTO proxy_routes (id, instance_id, proxy_id, mode, generation, auto_failover, enabled, updated_at)
       VALUES (?, ?, NULL, ?, 0, 0, 1, ?)`
    ).run(randomUUID(), id, base.proxy_mode, now)
    return rowToInstance(getInstanceRow(db, id), db, getBrowserRuntime())
  })

  registry.register('browser_profile_delete', (args, state) => {
    // 本数据模型下每个实例即一个 Profile，语义等同 browser_delete
    const db = requireDb(state)
    const id = String(args.instance_id ?? String(args.id ?? ''))
    const existing = getInstanceRow(db, id)
    if (getBrowserRuntime().isRunning(id)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '实例运行中，无法删除')
    }
    db.prepare('DELETE FROM proxy_routes WHERE instance_id = ?').run(id)
    db.prepare('DELETE FROM browser_instances WHERE id = ?').run(id)
    const managedRoot = join(state.info.userDataDir, 'profiles')
    if (existing.profile_path.startsWith(managedRoot)) {
      try {
        rmSync(existing.profile_path, { recursive: true, force: true })
      } catch {
        state.logger.warn?.({ module: 'browsers', event: 'profile_cleanup_failed', path: existing.profile_path })
      }
    }
    return { id, deleted: true }
  })

  registry.register('browser_start', async (args, state) => {
    const db = requireDb(state)
    const id = String(args.instance_id ?? String(args.id ?? ''))
    const instance = getInstanceRow(db, id)
    if (!instance.enabled) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '实例已停用，无法启动')
    }
    const runtime = getBrowserRuntime()
    if (runtime.isRunning(id)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '该实例已在运行中')
    }
    const route = getRouteRow(db, id)
    const mode = route?.mode ?? instance.proxy_mode
    const wantsProxy = mode !== 'direct'
    // TASK 04/05：本地代理 listener 已就绪时，浏览器只指向本地入口；
    // 上游代理由 listener 按最新路由热切换，凭据不出主进程，require_proxy 由转发层强制。
    const localListenerRunning = getLocalProxyManager().isRunning(id)
    // 安全原则：require_proxy 开启时禁止无代理直连启动
    // （本地 listener 运行中可放行：转发层会在连接时按路由强制，无代理即阻断）
    if (instance.require_proxy === 1 && wantsProxy && !route?.proxy_id && !localListenerRunning) {
      throw new AppError(
        ErrorCode.INVALID_PROXY_CONFIG,
        '该实例要求强制代理，请先绑定代理或把模式改为 direct'
      )
    }
    let proxyEndpoint = null
    if (wantsProxy && localListenerRunning) {
      proxyEndpoint = { protocol: 'http', host: '127.0.0.1', port: instance.local_port, hasCredentials: false }
    } else if (wantsProxy && route?.proxy_id) {
      const proxy = db
        .prepare('SELECT protocol, host, port, credential_ref FROM proxies WHERE id = ?')
        .get(route.proxy_id) as
        | { protocol: string; host: string; port: number; credential_ref: string | null }
        | undefined
      if (!proxy) {
        throw new AppError(ErrorCode.PROXY_NOT_FOUND, '绑定的代理不存在，请重新绑定')
      }
      proxyEndpoint = toEndpoint({ ...proxy, has_credentials: proxy.credential_ref !== null })
    }
    const startUrl = typeof args.url === 'string' && args.url.length > 0 ? args.url : undefined
    const browserType = normalizeType(instance.browser_type)
    const planInput = {
      browserType,
      executablePath: instance.executable_path,
      profilePath: instance.profile_path,
      proxy: proxyEndpoint,
      startUrl
    }
    // 首次尝试：保留浏览器自身沙箱
    let plan = buildLaunchPlan(planInput)
    let started = runtime.start(id, plan, true)
    const firstStable = await runtime.waitForStable(id, 3000)
    let degraded = false
    if (!firstStable.stable && firstStable.exitCode === CHROMIUM_SANDBOX_CRASH_CODE) {
      // Chromium 沙箱与宿主环境不兼容（常见于管理员运行）：自动降级 --no-sandbox 重启
      runtime.discard(id)
      plan = buildLaunchPlan({ ...planInput, noSandbox: true })
      started = runtime.start(id, plan, true)
      const secondStable = await runtime.waitForStable(id, 2500)
      if (!secondStable.stable) {
        throw new AppError(
          ErrorCode.INVALID_ARGUMENT,
          `浏览器启动失败（退出码 ${secondStable.exitCode ?? '未知'}）`
        )
      }
      degraded = true
    } else if (!firstStable.stable) {
      throw new AppError(
        ErrorCode.INVALID_ARGUMENT,
        `浏览器启动失败（退出码 ${firstStable.exitCode ?? '未知'}）`
      )
    }
    const { pid, startedAt } = started
    const warning = degraded
      ? '已自动禁用浏览器沙箱（检测到沙箱与当前运行环境不兼容）。建议不要以管理员身份运行本应用以保持完整沙箱。'
      : plan.warning
    state.logger.info({
      module: 'browsers',
      event: 'browser_started',
      instance_id: id,
      browser_type: instance.browser_type,
      pid,
      degraded,
      proxy: proxyEndpoint ? `${proxyEndpoint.protocol}://${proxyEndpoint.host}:${proxyEndpoint.port}` : 'direct'
    })
    state.emitEvent(
      EventName.BROWSER_STARTED,
      { instance_id: id, pid, started_at: startedAt, proxy: proxyEndpoint !== null },
      id
    )
    recordNetworkEvent(state, {
      eventType: degraded ? 'browser_started_degraded' : 'browser_started',
      severity: degraded ? 'warning' : 'info',
      message: degraded
        ? `浏览器已启动（沙箱降级）：${instance.name}（PID ${pid}）`
        : `浏览器已启动：${instance.name}（PID ${pid}）`,
      instanceId: id,
      details: { pid, proxy_used: proxyEndpoint !== null, browser_type: instance.browser_type }
    })
    return {
      instance_id: id,
      pid,
      started_at: startedAt,
      proxy_used: proxyEndpoint !== null,
      degraded,
      warning
    }
  })

  registry.register('browser_stop', async (args, state) => {
    const id = String(args.instance_id ?? String(args.id ?? ''))
    const runtime = getBrowserRuntime()
    const { pid, uptime_seconds } = await runtime.stop(id)
    state.logger.info({ module: 'browsers', event: 'browser_stopped', instance_id: id, pid })
    state.emitEvent(EventName.BROWSER_STOPPED, { instance_id: id, pid, uptime_seconds }, id)
    recordNetworkEvent(state, {
      eventType: 'browser_stopped',
      severity: 'info',
      message: `浏览器已停止：PID ${pid}（运行 ${uptime_seconds}s）`,
      instanceId: id,
      details: { pid, uptime_seconds }
    })
    return { instance_id: id, stopped: true, uptime_seconds }
  })

  registry.register('browser_bind_proxy', (args, state) => {
    const db = requireDb(state)
    const id = String(args.instance_id ?? '')
    getInstanceRow(db, id)
    const proxyId = String(args.proxy_id ?? '')
    const proxy = db
      .prepare('SELECT id, name, protocol, host, port FROM proxies WHERE id = ?')
      .get(proxyId) as { id: string; name: string; protocol: string; host: string; port: number } | undefined
    if (!proxy) throw new AppError(ErrorCode.PROXY_NOT_FOUND, `proxy not found: ${proxyId}`)
    bindRoute(db, state, id, proxyId, Number(args.expected_generation ?? -1))
    state.emitEvent(EventName.ROUTE_CHANGED, { instance_id: id, proxy_id: proxyId }, id)
    return rowToInstance(getInstanceRow(db, id), db, getBrowserRuntime())
  })

  registry.register('browser_unbind_proxy', (args, state) => {
    const db = requireDb(state)
    const id = String(args.instance_id ?? '')
    getInstanceRow(db, id)
    bindRoute(db, state, id, null, Number(args.expected_generation ?? -1))
    state.emitEvent(EventName.ROUTE_CHANGED, { instance_id: id, proxy_id: null }, id)
    return rowToInstance(getInstanceRow(db, id), db, getBrowserRuntime())
  })

  registry.register('browser_get_status', (_args, state) => {
    const db = requireDb(state)
    const id = String(_args.instance_id ?? String(_args.id ?? ''))
    const instance = getInstanceRow(db, id)
    return rowToInstance(instance, db, getBrowserRuntime())
  })
}

/** proxy_routes 写入：乐观并发（expected_generation 不匹配 → ROUTE_VERSION_CONFLICT）。 */
function bindRoute(
  db: DatabaseSync,
  state: AppState,
  instanceId: string,
  proxyId: string | null,
  expectedGeneration: number
): void {
  const route = getRouteRow(db, instanceId)
  if (route && expectedGeneration >= 0 && route.generation !== expectedGeneration) {
    throw new AppError(
      ErrorCode.ROUTE_VERSION_CONFLICT,
      `路由版本冲突：当前 generation=${route.generation}，请求基于 ${expectedGeneration}`
    )
  }
  const now = new Date().toISOString()
  const mode = proxyId ? 'manual' : 'direct'
  if (route) {
    db.prepare(
      'UPDATE proxy_routes SET proxy_id = ?, mode = ?, generation = generation + 1, updated_at = ? WHERE instance_id = ?'
    ).run(proxyId, mode, now, instanceId)
  } else {
    db.prepare(
      'INSERT INTO proxy_routes (id, instance_id, proxy_id, mode, generation, auto_failover, enabled, updated_at) VALUES (?, ?, ?, ?, 1, 0, 1, ?)'
    ).run(randomUUID(), instanceId, proxyId, mode, now)
  }
  state.logger.info({
    module: 'browsers',
    event: 'route_changed',
    instance_id: instanceId,
    proxy_id: proxyId ?? undefined,
    mode
  })
}

/** 分配空闲本地端口：TCP 探测 + 排除数据库中已被其他实例占用的端口。 */
async function allocateFreePort(db: DatabaseSync): Promise<number> {
  const used = new Set<number>()
  for (const row of db.prepare('SELECT local_port FROM browser_instances').all() as unknown as Array<{ local_port: number }>) {
    used.add(row.local_port)
  }
  for (let port = 21000; port <= 21999; port += 1) {
    if (used.has(port)) continue
    const free = await tcpProbe(port)
    if (free) return port
  }
  throw new AppError(ErrorCode.PORT_IN_USE, '21000-21999 范围内无空闲端口')
}

async function tcpProbe(port: number): Promise<boolean> {
  const { createServer } = await import('node:net')
  return new Promise<boolean>((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => {
      server.close(() => resolve(true))
    })
    server.listen(port, '127.0.0.1')
  })
}
