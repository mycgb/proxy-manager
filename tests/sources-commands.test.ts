/** TASK 08 测试：采集命令层集成（真实 SQLite + 本地 mock HTTP 服务器）。 */
import { createServer, type Server } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Logger } from '../electron/logging/setup'
import { AppState } from '../electron/app/state'
import { CommandRegistry } from '../electron/ipc/registry'
import { registerBaseCommands } from '../electron/ipc/commands/settings'
import { registerProxyCommands } from '../electron/ipc/commands/proxies'
import { registerSourceCommands, type SourceRecord, type SourceRunSummary } from '../electron/ipc/commands/sources'
import { initializeDatabase } from '../electron/database/migrations'
import { InMemoryCredentialStore } from '../electron/security/credentials'
import type { FetchHistoryRecord } from '../electron/ipc/commands/sources'

const SILENT = new Logger({ sink: { write: () => {} } })

function buildContext() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pm-src-test-'))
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
  const runtime = registerSourceCommands(registry, state)
  return { state, registry, runtime, db: handle.db }
}

async function dispatch<T>(registry: CommandRegistry, command: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await registry.dispatch(command, args)
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`)
  }
  return result.data as T
}

let server: Server
let serverUrl: string
let lastRequestUrl = ''

beforeAll(async () => {
  server = createServer((request, response) => {
    lastRequestUrl = request.url ?? ''
    response.setHeader('content-type', 'text/plain')
    if ((request.url ?? '').includes('dedup=1')) {
      response.end('1.2.3.4:8080\nsocks5://1.2.3.4:8080\n5.6.7.8:1080\nbad-line')
    } else {
      response.end('1.2.3.4:8080\n5.6.7.8:1080 socks5\nbad-line\n2.2.2.2:3128')
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  serverUrl = `http://127.0.0.1:${port}/proxies.txt`
  // 测试钩子：允许本地 mock 服务器
  process.env.PROXY_MANAGER_SOURCE_ALLOW_PRIVATE = '1'
})

afterAll(async () => {
  delete process.env.PROXY_MANAGER_SOURCE_ALLOW_PRIVATE
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

let ctx: ReturnType<typeof buildContext>
beforeEach(() => {
  ctx = buildContext()
})

describe('source CRUD', () => {
  it('创建 → 列表 → 更新 → 删除', async () => {
    const created = await dispatch<SourceRecord>(ctx.registry, 'source_create', {
      name: '测试来源',
      source_type: 'website',
      url: 'https://example.com/proxies.txt',
      parser_config: { mode: 'auto' },
      schedule: { type: 'interval', interval_minutes: 30 }
    })
    expect(created.id).toBeTruthy()
    expect(created.enabled).toBe(false)
    expect(created.schedule?.intervalMinutes).toBe(30)

    const list = await dispatch<SourceRecord[]>(ctx.registry, 'source_list')
    expect(list).toHaveLength(1)

    const updated = await dispatch<SourceRecord>(ctx.registry, 'source_update', {
      id: created.id,
      name: '改名',
      enabled: true,
      schedule: null
    })
    expect(updated.name).toBe('改名')
    expect(updated.enabled).toBe(true)
    expect(updated.schedule).toBeNull()

    await dispatch(ctx.registry, 'source_delete', { id: created.id })
    const after = await dispatch<SourceRecord[]>(ctx.registry, 'source_list')
    expect(after).toHaveLength(0)
  })

  it('website 类型缺 URL 拒绝', async () => {
    await expect(
      dispatch(ctx.registry, 'source_create', { name: 'x', source_type: 'website' })
    ).rejects.toThrow('必须提供 URL')
  })

  it('创建时拦截私网 URL 与内部域名', async () => {
    // 该用例验证真实拦截路径，需要临时移除测试钩子
    delete process.env.PROXY_MANAGER_SOURCE_ALLOW_PRIVATE
    try {
      await expect(
        dispatch(ctx.registry, 'source_create', { name: 'x', source_type: 'api', url: 'http://192.168.1.1/admin' })
      ).rejects.toThrow('SSRF_BLOCKED')
      await expect(
        dispatch(ctx.registry, 'source_create', { name: 'x', source_type: 'api', url: 'http://localhost:9000/api' })
      ).rejects.toThrow('SSRF_BLOCKED')
    } finally {
      process.env.PROXY_MANAGER_SOURCE_ALLOW_PRIVATE = '1'
    }
  })

  it('不存在的来源返回 SOURCE_NOT_FOUND', async () => {
    await expect(dispatch(ctx.registry, 'source_run', { id: 'nope' })).rejects.toThrow('SOURCE_NOT_FOUND')
  })
})

describe('采集执行与历史', () => {
  it('对本地私网目标执行 → blocked 且历史可追踪（真实运行路径的 SSRF 拦截）', async () => {
    // 用 SQL 注入受控行模拟既有配置（创建接口在钩子开启时会放行私网）
    const db = ctx.db
    const id = 'blocked-src'
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO proxy_sources (id, name, source_type, url, method, parser_config_json, enabled, created_at, updated_at)
       VALUES (?, ?, 'api', 'http://169.254.169.254/latest/meta-data/', 'GET', '{}', 1, ?, ?)`
    ).run(id, '元数据源', now, now)

    // 移除测试钩子 → runSource 走完整 SSRF 校验（IP 字面量直接拦截，不触网）
    delete process.env.PROXY_MANAGER_SOURCE_ALLOW_PRIVATE
    try {
      const summary = await dispatch<SourceRunSummary>(ctx.registry, 'source_run', { id })
      expect(summary.status).toBe('blocked')
      expect(summary.error_code).toBe('SSRF_BLOCKED')
    } finally {
      process.env.PROXY_MANAGER_SOURCE_ALLOW_PRIVATE = '1'
    }

    const history = await dispatch<{ total: number; items: FetchHistoryRecord[] }>(ctx.registry, 'source_history', { id })
    expect(history.total).toBe(1)
    expect(history.items[0].status).toBe('blocked')
    expect(history.items[0].error_code).toBe('SSRF_BLOCKED')
  })

  it('正常采集 → 入库 → 重复采集去重 → 历史计数准确', async () => {
    const created = await dispatch<SourceRecord>(ctx.registry, 'source_create', {
      name: '本地列表',
      source_type: 'website',
      url: serverUrl
    })

    const first = await dispatch<SourceRunSummary>(ctx.registry, 'source_run', { id: created.id })
    // 服务器内容：2 条可解析 + '5.6.7.8:1080 socks5' 与 'bad-line' 不可解析（记入 issues）
    expect(first.status).toBe('partial')
    expect(first.items_found).toBe(2)
    expect(first.items_imported).toBe(2)
    expect(first.items_invalid).toBe(0)
    expect(first.issues).toBe(2)
    expect(first.http_status).toBe(200)

    const second = await dispatch<SourceRunSummary>(ctx.registry, 'source_run', { id: created.id })
    expect(second.items_imported).toBe(0)
    expect(second.items_duplicate).toBe(2)

    // 入库的代理都带 source_id
    const list = await dispatch<{ items: Array<{ source_id: string | null }> }>(ctx.registry, 'proxy_list', {})
    expect(list.items).toHaveLength(2)
    expect(list.items.every((item) => item.source_id === created.id)).toBe(true)

    const history = await dispatch<{ total: number; items: FetchHistoryRecord[] }>(ctx.registry, 'source_history', { id: created.id })
    expect(history.total).toBe(2)
    expect(history.items[0].items_duplicate).toBe(2)
  })

  it('source_test 只解析不入库', async () => {
    const created = await dispatch<SourceRecord>(ctx.registry, 'source_create', {
      name: '测试源',
      source_type: 'website',
      url: serverUrl
    })
    const summary = await dispatch<SourceRunSummary>(ctx.registry, 'source_test', { id: created.id })
    expect(summary.items_found).toBe(2)
    expect(summary.items_imported).toBe(0)

    const list = await dispatch<{ total: number }>(ctx.registry, 'proxy_list', {})
    expect(list.total).toBe(0)
  })

  it('重复运行互斥（SOURCE_ALREADY_RUNNING）', async () => {
    // 慢响应服务器
    const slow = createServer((_req, res) => {
      const timer = setTimeout(() => {
        res.end('1.1.1.1:80')
      }, 3000)
      res.on('close', () => clearTimeout(timer))
    })
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve))
    const port = (slow.address() as { port: number }).port

    const created = await dispatch<SourceRecord>(ctx.registry, 'source_create', {
      name: '慢源',
      source_type: 'website',
      url: `http://127.0.0.1:${port}/slow`
    })
    try {
      const running = ctx.runtime.runSource(created.id, 'manual')
      // 等待运行真正开始
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(ctx.runtime.running).toContain(created.id)
      await expect(dispatch(ctx.registry, 'source_run', { id: created.id })).rejects.toThrow('SOURCE_ALREADY_RUNNING')

      // 停止 → 运行快速结束并落 failed/取消历史
      ctx.runtime.stop(created.id)
      await running
      expect(ctx.runtime.running).not.toContain(created.id)
    } finally {
      await new Promise<void>((resolve) => slow.close(() => resolve()))
    }
  })
})

describe('source_import_file', () => {
  it('txt 文件导入并去重', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-file-'))
    const path = join(dir, 'proxies.txt')
    writeFileSync(path, '3.3.3.3:8080\n4.4.4.4:1080\n3.3.3.3:8080\n', 'utf8')

    const first = await dispatch<{ imported: number; duplicate: number }>(ctx.registry, 'source_import_file', {
      path,
      format: 'txt'
    })
    expect(first.imported).toBe(2)
    expect(first.duplicate).toBe(1)

    const second = await dispatch<{ imported: number; duplicate: number }>(ctx.registry, 'source_import_file', {
      path,
      format: 'txt'
    })
    expect(second.imported).toBe(0)
    // 第二次：文件内去重 1 条（第 3 行重复第 1 行）+ 库内去重 2 条
    expect(second.duplicate).toBe(3)

    const list = await dispatch<{ items: Array<{ source_id: string | null }> }>(ctx.registry, 'proxy_list', {})
    expect(list.items.every((item) => item.source_id === null)).toBe(true)
  })

  it('文件过大拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-file-'))
    const path = join(dir, 'big.txt')
    writeFileSync(path, 'x'.repeat(2 * 1024 * 1024 + 1), 'utf8')
    await expect(dispatch(ctx.registry, 'source_import_file', { path, format: 'txt' })).rejects.toThrow('2MB')
  })
})

describe('调度器', () => {
  it('启用 + interval 的来源会建立 timer，停用后清除', async () => {
    const created = await dispatch<SourceRecord>(ctx.registry, 'source_create', {
      name: '定时源',
      source_type: 'website',
      url: serverUrl,
      schedule: { type: 'interval', interval_minutes: 60 },
      enabled: true
    })
    expect(created.enabled).toBe(true)
    expect(created.next_run_at).toBeTruthy()
    expect(ctx.runtime.scheduler.size).toBe(1)

    await dispatch(ctx.registry, 'source_update', { id: created.id, enabled: false })
    expect(ctx.runtime.scheduler.size).toBe(0)
  })
})

describe('cache_bust 绕过 CDN 缓存', () => {
  it('cache_bust=true 仅本次请求追加 _cb 参数，不修改数据库里的来源 URL', async () => {
    const created = await dispatch<SourceRecord>(ctx.registry, 'source_create', {
      name: '缓存测试',
      source_type: 'website',
      url: serverUrl
    })

    const busted = await dispatch<SourceRunSummary>(ctx.registry, 'source_run', {
      id: created.id,
      cache_bust: true
    })
    expect(busted.status).toBe('partial')
    expect(lastRequestUrl).toContain('_cb=')

    const stored = ctx.db.prepare('SELECT url FROM proxy_sources WHERE id = ?').get(created.id) as { url: string }
    expect(stored.url).toBe(serverUrl)

    await dispatch<SourceRunSummary>(ctx.registry, 'source_run', { id: created.id })
    expect(lastRequestUrl).not.toContain('_cb=')
  })
})

describe('sync_mode=dedup_replace 过滤重复与清理过期', () => {
  it('按 host:port 去重（优先 socks5）、清理过期节点、保护用户数据与在用路由', async () => {
    const created = await dispatch<SourceRecord>(ctx.registry, 'source_create', {
      name: '去重同步',
      source_type: 'website',
      url: `${serverUrl}?dedup=1`
    })
    const now = new Date().toISOString()
    const insert = (id: string, host: string, port: number, extra = '') => {
      ctx.db.prepare(
        `INSERT INTO proxies (id, name, protocol, host, port, credential_ref, group_id, remark,
          status, source_id, created_at, updated_at)
         VALUES (?, ?, 'http', ?, ?, NULL, NULL, NULL, 'unknown', ?, ?, ?)`
      ).run(id, `旧-${host}`, host, port, created.id, now, now)
      void extra
    }
    insert('stale-1', '9.9.9.9', 9999)
    insert('user-group', '8.8.8.8', 8888)
    insert('in-route', '7.7.7.7', 7777)
    ctx.db.prepare('UPDATE proxies SET group_id = ? WHERE id = ?').run('grp-1', 'user-group')
    ctx.db.prepare(
      `INSERT INTO proxy_routes (id, instance_id, proxy_id, mode, generation, updated_at)
       VALUES ('route-1', 'inst-1', 'in-route', 'manual', 1, ?)`
    ).run(now)

    const summary = await dispatch<SourceRunSummary>(ctx.registry, 'source_run', {
      id: created.id,
      sync_mode: 'dedup_replace'
    })
    expect(summary.status).toBe('partial') // 含 bad-line → issues
    expect(summary.items_found).toBe(3) // 解析出 3 条有效条目，bad-line 记入 issues
    expect(summary.items_imported).toBe(2)
    expect(summary.items_duplicate).toBe(1) // 同 host:port 去重
    expect(summary.items_invalid).toBe(0)
    expect(summary.items_removed).toBe(1) // 仅清理过期节点

    const rows = ctx.db.prepare('SELECT protocol, host, port FROM proxies ORDER BY host').all() as Array<{
      protocol: string; host: string; port: number
    }>
    expect(rows.filter((r) => r.host === '1.2.3.4')).toEqual([
      { protocol: 'socks5', host: '1.2.3.4', port: 8080 }
    ])
    const ids = (ctx.db.prepare('SELECT id FROM proxies').all() as Array<{ id: string }>).map((r) => r.id)
    expect(ids).not.toContain('stale-1')
    expect(ids).toContain('user-group')
    expect(ids).toContain('in-route')
  })

  it('合并库内同 host:port 的历史多协议重复（含双 alive），保留高优先级协议', async () => {
    const created = await dispatch<SourceRecord>(ctx.registry, 'source_create', {
      name: '合并重复',
      source_type: 'website',
      url: `${serverUrl}?dedup=1`
    })
    const now = new Date().toISOString()
    for (const [id, protocol] of [['dup-s4', 'socks4'], ['dup-s5', 'socks5']]) {
      ctx.db.prepare(
        `INSERT INTO proxies (id, name, protocol, host, port, status, source_id, created_at, updated_at)
         VALUES (?, ?, ?, '1.2.3.4', 8080, 'alive', ?, ?, ?)`
      ).run(id, `旧-${protocol}`, protocol, created.id, now, now)
    }

    const summary = await dispatch<SourceRunSummary>(ctx.registry, 'source_run', {
      id: created.id,
      sync_mode: 'dedup_replace'
    })
    expect(summary.items_removed).toBe(1)
    const rows = ctx.db.prepare(
      "SELECT id, protocol FROM proxies WHERE host = '1.2.3.4' AND port = 8080"
    ).all() as Array<{ id: string; protocol: string }>
    expect(rows).toEqual([{ id: 'dup-s5', protocol: 'socks5' }])
  })
})
