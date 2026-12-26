/**
 * TASK 09 测试：监控中心。
 *
 * - monitor_overview / latency / exit_ip / traffic：真实 SQLite 聚合 + 数据真实性空态。
 * - monitor_dns_check：注入 Fake resolver。
 * - monitor_webrtc_check：无浏览器路径 + ICE 候选解析。
 * - network_events：recordNetworkEvent 落库 + 脱敏 + 分页筛选。
 * - 事件钩子：proxy_test 检测后自动落事件。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Logger } from '../electron/logging/setup'
import { AppState } from '../electron/app/state'
import { CommandRegistry } from '../electron/ipc/registry'
import { registerBaseCommands } from '../electron/ipc/commands/settings'
import { registerProxyCommands } from '../electron/ipc/commands/proxies'
import { registerProxyTestCommands, setProxyCheckConnectFactoryForTest } from '../electron/ipc/commands/proxytest'
import { registerMonitorCommands, setDnsResolverForTest } from '../electron/ipc/commands/monitor'
import { initializeDatabase } from '../electron/database/migrations'
import { InMemoryCredentialStore } from '../electron/security/credentials'
import { recordNetworkEvent, queryNetworkEvents } from '../electron/monitor/events'
import { runDnsCheck, type DnsResolverLike } from '../electron/monitor/dnscheck'
import { runWebRtcCheck, parseCandidate, pickChromiumExecutable } from '../electron/monitor/webrtccheck'
import type { DatabaseSync } from 'node:sqlite'

const SILENT = new Logger({ sink: { write: () => {} } })

function buildContext() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pm-monitor-test-'))
  const handle = initializeDatabase({ dbPath: ':memory:' })
  const state = new AppState({
    userDataDir: dataDir,
    dbPath: handle.path,
    schemaVersion: handle.version,
    logger: SILENT
  })
  state.setDatabase(handle.db)
  state.setCredentialStore(new InMemoryCredentialStore())
  const registry = new CommandRegistry(state)
  registerBaseCommands(registry)
  registerProxyCommands(registry)
  registerProxyTestCommands(registry)
  registerMonitorCommands(registry)
  return { state, registry, db: handle.db, dataDir }
}

async function dispatch<T>(registry: CommandRegistry, command: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await registry.dispatch(command, args)
  if (!result.ok) {
    const error = new Error(`${result.error.code}: ${result.error.message}`)
    error.name = result.error.code
    throw error
  }
  return result.data as T
}

function seedProxy(
  db: DatabaseSync,
  overrides: Partial<{ name: string; status: string; latency_ms: number | null; exit_ip: string | null }> = {}
): string {
  const id = randomUUID()
  db.prepare(
    `INSERT INTO proxies (id, name, protocol, host, port, status, latency_ms, exit_ip, last_checked_at, created_at, updated_at)
     VALUES (?, ?, 'http', '198.51.100.1', 3128, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    overrides.name ?? '测试代理',
    overrides.status ?? 'unchecked',
    overrides.latency_ms ?? null,
    overrides.exit_ip ?? null,
    new Date().toISOString(),
    new Date().toISOString(),
    new Date().toISOString()
  )
  return id
}

function seedCheckHistory(
  db: DatabaseSync,
  proxyId: string,
  rows: Array<{ check_type: string; status: string; latency_ms: number | null; exit_ip?: string | null; endpoint?: string | null; checked_at: string }>
): void {
  const insert = db.prepare(
    `INSERT INTO proxy_check_history (id, proxy_id, check_type, status, latency_ms, exit_ip, error_code, error_message, checked_at, exit_ip_endpoint)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`
  )
  for (const row of rows) {
    insert.run(randomUUID(), proxyId, row.check_type, row.status, row.latency_ms, row.exit_ip ?? null, row.checked_at, row.endpoint ?? null)
  }
}

let ctx: ReturnType<typeof buildContext>
let proxyA: string
let proxyB: string

beforeAll(() => {
  ctx = buildContext()
  proxyA = seedProxy(ctx.db, { name: 'A 可用', status: 'alive', latency_ms: 150, exit_ip: '203.0.113.9' })
  proxyB = seedProxy(ctx.db, { name: 'B 死亡', status: 'dead' })
  seedProxy(ctx.db, { name: 'C 未检', status: 'unchecked' })
  seedCheckHistory(ctx.db, proxyA, [
    { check_type: 'protocol', status: 'alive', latency_ms: 120, checked_at: new Date(Date.now() - 3600_000).toISOString() },
    { check_type: 'latency', status: 'alive', latency_ms: 120, checked_at: new Date(Date.now() - 3600_000).toISOString() },
    { check_type: 'exit_ip', status: 'alive', latency_ms: 300, exit_ip: '203.0.113.9', endpoint: 'http://api.ipify.org/', checked_at: new Date(Date.now() - 3600_000).toISOString() },
    { check_type: 'protocol', status: 'alive', latency_ms: 180, checked_at: new Date().toISOString() },
    { check_type: 'latency', status: 'alive', latency_ms: 180, checked_at: new Date().toISOString() },
    { check_type: 'exit_ip', status: 'alive', latency_ms: 250, exit_ip: '203.0.113.10', endpoint: 'http://api.ipify.org/', checked_at: new Date().toISOString() }
  ])
})

afterAll(() => {
  setDnsResolverForTest(null)
  setProxyCheckConnectFactoryForTest(null)
  ctx.state.close()
})

describe('monitor_overview', () => {
  it('聚合代理/浏览器/延迟统计，流量空态并带真实数据说明', async () => {
    const overview = await dispatch<{
      proxies: { total: number; alive: number; dead: number; unchecked: number }
      browsers: { total: number; running: number }
      traffic: { has_data: boolean; note: string }
      latency: { avg_ms: number | null; last_ms: number | null; sample_count: number; basis: string }
      active_sessions: number
      checked_at: string
    }>(ctx.registry, 'monitor_overview')
    expect(overview.proxies).toEqual({ total: 3, alive: 1, dead: 1, unchecked: 1 })
    expect(overview.browsers).toEqual({ total: 0, running: 0, running_ids: [] })
    expect(overview.traffic.has_data).toBe(false)
    // TASK 04 接入后：空态仍如实说明，但口径为"启动本地代理后产生真实数据"
    expect(overview.traffic.note).toContain('本地代理')
    expect(overview.active_sessions).toBe(0)
    // 样本 = 4 条（proxyA 的 protocol + latency 各两条；proxyB 无 alive 记录）
    expect(overview.latency.sample_count).toBe(4)
    expect(overview.latency.avg_ms).toBe(150)
    expect(overview.latency.last_ms).toBe(180)
    expect(overview.latency.basis).toContain('TCP 建连')
    expect(overview.checked_at).toBeTruthy()
  })

  it('系统代理路由状态来自 proxy_routes（system 实例）', async () => {
    ctx.db
      .prepare(
        `INSERT INTO proxy_routes (id, instance_id, proxy_id, mode, generation, enabled, updated_at)
         VALUES (?, 'system', ?, 'manual', 3, 1, ?)`
      )
      .run(randomUUID(), proxyA, new Date().toISOString())
    const overview = await dispatch<{ system_proxy: { enabled: boolean; upstream: string | null; generation: number | null } }>(
      ctx.registry,
      'monitor_overview'
    )
    expect(overview.system_proxy.enabled).toBe(false) // system_proxy_settings.enabled=0
    expect(overview.system_proxy.upstream).toBe('http://198.51.100.1:3128')
    expect(overview.system_proxy.generation).toBe(3)
  })
})

describe('monitor_latency / monitor_exit_ip', () => {
  it('延迟序列只含 alive 记录并给出汇总', async () => {
    const result = await dispatch<{
      rows: Array<{ checked_at: string; latency_ms: number; check_type: string }>
      summary: { sample_count: number; avg_ms: number | null; min_ms: number | null; max_ms: number | null }
      basis: string
    }>(ctx.registry, 'monitor_latency', { proxy_id: proxyA, range: '24h' })
    expect(result.rows).toHaveLength(4)
    expect(result.summary.avg_ms).toBe(150)
    expect(result.summary.min_ms).toBe(120)
    expect(result.summary.max_ms).toBe(180)
    expect(result.basis).toContain('代理握手')
  })

  it('出口 IP 历史带检测端点与时间（最新在前）', async () => {
    const result = await dispatch<{
      rows: Array<{ exit_ip: string | null; exit_ip_endpoint: string | null; checked_at: string }>
    }>(ctx.registry, 'monitor_exit_ip', { proxy_id: proxyA })
    expect(result.rows).toHaveLength(2)
    expect(result.rows[0].exit_ip).toBe('203.0.113.10')
    expect(result.rows[0].exit_ip_endpoint).toBe('http://api.ipify.org/')
    expect(result.rows[1].exit_ip).toBe('203.0.113.9')
  })

  it('代理不存在 → PROXY_NOT_FOUND；range 非法 → INVALID_ARGUMENT', async () => {
    await expect(dispatch(ctx.registry, 'monitor_latency', { proxy_id: randomUUID() })).rejects.toMatchObject({
      name: 'PROXY_NOT_FOUND'
    })
    await expect(
      dispatch(ctx.registry, 'monitor_latency', { proxy_id: proxyA, range: '99x' })
    ).rejects.toMatchObject({ name: 'INVALID_ARGUMENT' })
  })
})

describe('monitor_traffic / proxy_stats / browser_stats（TASK 04 前空态）', () => {
  it('traffic 空集 + note 说明真实来源', async () => {
    const result = await dispatch<{ rows: unknown[]; note: string }>(ctx.registry, 'monitor_traffic', {
      range: '24h',
      group_by: 'instance'
    })
    expect(result.rows).toEqual([])
    expect(result.note).toContain('本地代理')
  })

  it('proxy_stats / browser_stats 存在性校验', async () => {
    const proxyStats = await dispatch<{ rows: unknown[]; proxy_name: string }>(ctx.registry, 'monitor_proxy_stats', {
      proxy_id: proxyA,
      range: '24h'
    })
    expect(proxyStats.rows).toEqual([])
    expect(proxyStats.proxy_name).toBe('A 可用')
    await expect(
      dispatch(ctx.registry, 'monitor_proxy_stats', { proxy_id: randomUUID() })
    ).rejects.toMatchObject({ name: 'PROXY_NOT_FOUND' })
    await expect(
      dispatch(ctx.registry, 'monitor_browser_stats', { instance_id: randomUUID() })
    ).rejects.toMatchObject({ name: 'INSTANCE_NOT_FOUND' })
  })
})

describe('monitor_dns_check（Fake resolver）', () => {
  const fakeResolver: DnsResolverLike = {
    resolve4: async (host) => (host === 'a.test' ? ['192.0.2.10', '192.0.2.11'] : []),
    resolve6: async () => [],
    resolveCname: async (host) => (host === 'a.test' ? ['origin.test'] : [])
  }

  it('解析成功与失败都如实返回', async () => {
    setDnsResolverForTest(fakeResolver)
    const result = await dispatch<{
      items: Array<{ host: string; ok: boolean; ipv4: string[]; cnames: string[]; latency_ms: number }>
      checked_at: string
    }>(ctx.registry, 'monitor_dns_check', { hosts: ['a.test', 'b.test'] })
    expect(result.items).toHaveLength(2)
    expect(result.items[0]).toMatchObject({ host: 'a.test', ok: true, ipv4: ['192.0.2.10', '192.0.2.11'] })
    expect(result.items[1]).toMatchObject({ host: 'b.test', ok: false, error_code: 'DNS_NO_RECORD' })
    expect(result.checked_at).toBeTruthy()
    // 事件已落库
    const history = queryNetworkEvents(ctx.db, { eventType: 'dns_check' }, {})
    expect(history.total).toBe(1)
    expect(history.rows[0].message).toContain('1/2')
  })

  it('runDnsCheck 空目标使用默认列表；resolver 超时归为失败', async () => {
    const slowResolver: DnsResolverLike = {
      resolve4: () => new Promise(() => undefined),
      resolve6: async () => [],
      resolveCname: async () => []
    }
    const items = await runDnsCheck([], { resolver: slowResolver, timeoutMs: 1000 })
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((i) => !i.ok)).toBe(true)
    // 全部超时被按"无记录"如实归类（不伪造成功）
    expect(items[0].error_code).toBe('DNS_NO_RECORD')
  })
})

describe('monitor_webrtc_check', () => {
  it('无可用浏览器 → BROWSER_NOT_FOUND（不伪造结果）', async () => {
    expect(pickChromiumExecutable(ctx.db)).toBeNull()
    const result = await dispatch<{ ok: boolean; error_code: string | null }>(ctx.registry, 'monitor_webrtc_check', {})
    expect(result.ok).toBe(false)
    expect(result.error_code).toBe('BROWSER_NOT_FOUND')
    // 失败也落事件（severity=error）
    const history = queryNetworkEvents(ctx.db, { eventType: 'webrtc_check' }, {})
    expect(history.total).toBe(1)
    expect(history.rows[0].severity).toBe('error')
  })

  it('有可用实例时返回可执行路径', () => {
    // 使用真实存在的文件路径（existsSync 守卫会过滤掉虚构路径）
    ctx.db
      .prepare(
        `INSERT INTO browser_instances (id, name, browser_type, executable_path, profile_path, local_port, proxy_mode, require_proxy, enabled, created_at, updated_at)
         VALUES (?, '测试 Chrome', 'chrome', ?, 'C:/fake/profile', 19001, 'manual', 0, 1, ?, ?)`
      )
      .run(randomUUID(), process.execPath, new Date().toISOString(), new Date().toISOString())
    expect(pickChromiumExecutable(ctx.db)).toBe(process.execPath)
  })

  it('ICE 候选解析：srflx 公网 IP / host mDNS / host 真实 IP', () => {
    const srflx = parseCandidate(
      'candidate:1 1 udp 2130706431 198.51.100.77 45678 typ srflx raddr 10.0.0.1 rport 5000 generation 0'
    )
    expect(srflx?.typ).toBe('srflx')
    expect(srflx?.address).toBe('198.51.100.77')
    const mdns = parseCandidate('candidate:2 1 udp 2122219263 6f7c2e13.local 52344 typ host generation 0')
    expect(mdns?.typ).toBe('host')
    expect(mdns?.address).toBe('6f7c2e13.local')
    const host = parseCandidate('candidate:3 1 udp 2122252543 192.168.1.5 52345 typ host generation 0')
    expect(host?.typ).toBe('host')
    expect(host?.address).toBe('192.168.1.5')
    expect(parseCandidate('garbage')).toBeNull()
  })

  it('注入不存在路径的可执行文件 → 检测失败且错误如实', { timeout: 15000 }, async () => {
    const result = await runWebRtcCheck(ctx.db, { executablePath: 'Z:/no/such/browser.exe' })
    expect(result.ok).toBe(false)
    expect(result.error_code).toBe('WEBRTC_CHECK_FAILED')
  })
})

describe('network_events：落库 / 脱敏 / 筛选分页', () => {
  it('写入脱敏消息与详情，密码不出现在任何字段', () => {
    const row = recordNetworkEvent(ctx.state, {
      eventType: 'test_redact',
      severity: 'warning',
      message: '认证失败 basic dXNlcjpwYXNzMTIz 与 https://user:secret@host/path',
      proxyId: proxyA,
      details: { password: 'super-secret', url: 'https://api.test/x?token=abc123' }
    })
    expect(row).not.toBeNull()
    expect(row!.message).not.toContain('dXNlcjpwYXNzMTIz')
    expect(row!.message).toContain('[REDACTED]')
    expect(JSON.stringify(row!.details)).not.toContain('super-secret')
    expect(JSON.stringify(row!.details)).not.toContain('abc123')
  })

  it('severity / event_type / proxy_id 过滤与分页', () => {
    recordNetworkEvent(ctx.state, { eventType: 'filter_a', severity: 'info', message: 'info 事件' })
    recordNetworkEvent(ctx.state, { eventType: 'filter_a', severity: 'error', message: 'error 事件' })
    recordNetworkEvent(ctx.state, {
      eventType: 'filter_b',
      severity: 'info',
      message: 'b 事件',
      proxyId: proxyB
    })
    const bySeverity = queryNetworkEvents(ctx.db, { severity: 'error' }, {})
    expect(bySeverity.total).toBeGreaterThanOrEqual(1)
    expect(bySeverity.rows.every((r) => r.severity === 'error')).toBe(true)
    const byProxy = queryNetworkEvents(ctx.db, { proxyId: proxyB }, {})
    expect(byProxy.total).toBe(1)
    const paged = queryNetworkEvents(ctx.db, {}, { page: 1, pageSize: 2 })
    expect(paged.rows).toHaveLength(2)
    expect(paged.total).toBeGreaterThan(2)
    // 时间倒序
    const times = paged.rows.map((r) => r.created_at)
    expect([...times].sort().reverse()).toEqual(times)
  })

  it('非法 severity 归一为 info；无数据库时返回 null', () => {
    const row = recordNetworkEvent(ctx.state, { eventType: 'x', severity: 'bogus' as never, message: 'm' })
    expect(row!.severity).toBe('info')
    const emptyState = new AppState({
      userDataDir: mkdtempSync(join(tmpdir(), 'pm-monitor-empty-')),
      dbPath: ':memory:',
      schemaVersion: 1,
      logger: SILENT
    })
    expect(recordNetworkEvent(emptyState, { eventType: 'x', message: 'm' })).toBeNull()
    emptyState.close()
  })
})

describe('事件钩子：proxy_test 检测后自动落事件', () => {
  it('alive 与 dead 各落一条对应事件', async () => {
    // 注入固定 socket 工厂：按请求逐步回包（CONNECT → 200，GET → 响应 + end），
    // 不能一次性 push 所有数据——readFullResponse 在响应写入后才挂 data 监听，提前推会丢失。
    setProxyCheckConnectFactoryForTest(async () => {
      const { Duplex } = await import('node:stream')
      const socket = new Duplex({
        read() {
          // 数据由 write 侧按需 push
        },
        write(chunk: Buffer, _enc: string, cb: () => void) {
          const text = Buffer.from(chunk).toString('latin1')
          if (text.startsWith('CONNECT')) {
            setImmediate(() => socket.push(Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n')))
          } else {
            setImmediate(() => {
              socket.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n192.0.2.99\n'))
              socket.push(null) // 结束流 → 'end' → readFullResponse 收尾
            })
          }
          cb()
        }
      })
      return socket as unknown as import('node:net').Socket
    })
    const aliveProxy = seedProxy(ctx.db, { name: '钩子 alive', status: 'unchecked' })
    const deadProxy = seedProxy(ctx.db, { name: '钩子 dead', status: 'unchecked' })
    ctx.db.prepare('UPDATE proxies SET protocol = ? WHERE id = ?').run('http', aliveProxy)
    ctx.db.prepare('UPDATE proxies SET protocol = ? WHERE id = ?').run('http', deadProxy)

    const result = await dispatch<{ result: { status: string } }>(ctx.registry, 'proxy_test', {
      proxy_id: aliveProxy
    })
    expect(result.result.status).toBe('alive')

    // dead：工厂抛错（模拟拒连）
    setProxyCheckConnectFactoryForTest(async () => {
      throw new Error('connect ECONNREFUSED 198.51.100.1:3128')
    })
    const dead = await dispatch<{ result: { status: string } }>(ctx.registry, 'proxy_test', { proxy_id: deadProxy })
    expect(dead.result.status).toBe('dead')

    const events = queryNetworkEvents(ctx.db, {}, { page: 1, pageSize: 50 })
    const aliveEvent = events.rows.find((r) => r.event_type === 'proxy_check_alive' && r.proxy_id === aliveProxy)
    const deadEvent = events.rows.find((r) => r.event_type === 'proxy_check_failed' && r.proxy_id === deadProxy)
    expect(aliveEvent).toBeTruthy()
    expect(aliveEvent!.severity).toBe('info')
    expect(deadEvent).toBeTruthy()
    expect(deadEvent!.severity).toBe('warning')
    expect(deadEvent!.details).toMatchObject({ error_code: 'UPSTREAM_UNREACHABLE' })
  })
})

describe('monitor_history 命令', () => {
  it('分页与筛选通过命令层可用', async () => {
    const result = await dispatch<{ rows: unknown[]; total: number; page: number; pageSize: number }>(
      ctx.registry,
      'monitor_history',
      { filter: { severity: 'info' }, pagination: { page: 1, pageSize: 5 } }
    )
    expect(result.page).toBe(1)
    expect(result.pageSize).toBe(5)
    expect(result.total).toBeGreaterThanOrEqual(1)
  })
})
