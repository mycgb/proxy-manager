/** TASK 02 测试：代理命令层集成（真实 SQLite + 内存凭据库）。 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { Logger } from '../electron/logging/setup'
import { AppState } from '../electron/app/state'
import { CommandRegistry } from '../electron/ipc/registry'
import { registerBaseCommands } from '../electron/ipc/commands/settings'
import { registerProxyCommands } from '../electron/ipc/commands/proxies'
import { initializeDatabase } from '../electron/database/migrations'
import { InMemoryCredentialStore } from '../electron/security/credentials'
import type { ProxyRecord } from '../electron/proxies/model'

const SILENT = new Logger({ sink: { write: () => {} } })

function createTestContext() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pm-test-'))
  const handle = initializeDatabase({ dbPath: ':memory:' })
  const state = new AppState({
    userDataDir: dataDir,
    dbPath: handle.path,
    schemaVersion: handle.version,
    logger: SILENT
  })
  state.setDatabase(handle.db)
  const credentials = new InMemoryCredentialStore()
  state.setCredentialStore(credentials)
  const registry = new CommandRegistry(state)
  registerBaseCommands(registry)
  registerProxyCommands(registry)
  return { state, registry, credentials, db: handle.db }
}

async function dispatch<T>(registry: CommandRegistry, command: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await registry.dispatch(command, args)
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`)
  }
  return result.data as T
}

const VALID_INPUT = {
  name: '节点A',
  protocol: 'socks5',
  host: '1.2.3.4',
  port: 1080,
  username: 'alice',
  password: 'super-secret-password'
}

let ctx: ReturnType<typeof createTestContext>
beforeEach(() => {
  ctx = createTestContext()
})

describe('proxy CRUD', () => {
  it('创建 → 查询 → 列表', async () => {
    const created = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    expect(created.id).toBeTruthy()
    expect(created.name).toBe('节点A')
    expect(created.has_credentials).toBe(true)
    expect(JSON.stringify(created)).not.toContain('super-secret-password')

    const got = await dispatch<ProxyRecord>(ctx.registry, 'proxy_get', { id: created.id })
    expect(got.host).toBe('1.2.3.4')

    const list = await dispatch<{ items: ProxyRecord[]; total: number }>(ctx.registry, 'proxy_list', {})
    expect(list.total).toBe(1)
    expect(list.items[0].id).toBe(created.id)
  })

  it('缺省名称自动生成 protocol://host:port', async () => {
    const created = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', {
      input: { protocol: 'http', host: '5.6.7.8', port: 3128 }
    })
    expect(created.name).toBe('http://5.6.7.8:3128')
    expect(created.credential_ref).toBeNull()
  })

  it('非法输入返回 INVALID_PROXY_CONFIG', async () => {
    await expect(
      dispatch(ctx.registry, 'proxy_create', { input: { protocol: 'ftp', host: 'x', port: 0 } })
    ).rejects.toThrow('INVALID_PROXY_CONFIG')
  })

  it('相同 protocol+host+port 拒绝重复', async () => {
    await dispatch(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    await expect(
      dispatch(ctx.registry, 'proxy_create', { input: { ...VALID_INPUT, name: 'B' } })
    ).rejects.toThrow('INVALID_PROXY_CONFIG')
  })

  it('更新部分字段（合并旧值）', async () => {
    const created = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    const updated = await dispatch<ProxyRecord>(ctx.registry, 'proxy_update', {
      id: created.id,
      input: { remark: '新备注' }
    })
    expect(updated.remark).toBe('新备注')
    expect(updated.protocol).toBe('socks5')
    expect(updated.port).toBe(1080)
  })

  it('删除后列表为空', async () => {
    const created = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    const del = await dispatch<{ deleted: string }>(ctx.registry, 'proxy_delete', { id: created.id })
    expect(del.deleted).toBe(created.id)
    const list = await dispatch<{ total: number }>(ctx.registry, 'proxy_list', {})
    expect(list.total).toBe(0)
  })

  it('删除不存在的代理返回 PROXY_NOT_FOUND', async () => {
    await expect(
      dispatch(ctx.registry, 'proxy_delete', { id: 'no-such-id' })
    ).rejects.toThrow('PROXY_NOT_FOUND')
  })

  it('批量删除返回逐条结果', async () => {
    const a = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    const b = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', {
      input: { protocol: 'http', host: '5.6.7.8', port: 3128 }
    })
    const result = await dispatch<{ deleted: number; skipped: unknown[] }>(ctx.registry, 'proxy_batch_delete', {
      ids: [a.id, b.id, 'ghost']
    })
    expect(result.deleted).toBe(2)
    expect(result.skipped).toHaveLength(1)
  })
})

describe('凭据隔离（验收硬指标）', () => {
  it('SQLite 不出现明文密码，凭据只存 credential_ref', async () => {
    const created = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    // 直接读原始表，全文检索密码
    const rows = ctx.db.prepare('SELECT * FROM proxies').all() as unknown as Array<Record<string, unknown>>
    expect(JSON.stringify(rows)).not.toContain('super-secret-password')
    expect(rows[0].credential_ref).toBe(created.credential_ref)
    expect(String(rows[0].credential_ref)).toMatch(/^cred:[0-9a-f-]{36}$/)

    // 密钥库中有，且能解出
    expect(ctx.credentials.has(created.credential_ref as string)).toBe(true)
    expect(ctx.credentials.get(created.credential_ref as string)).toEqual({
      username: 'alice',
      password: 'super-secret-password'
    })
  })

  it('更新密码复用同一 credential_ref 并同步密钥库', async () => {
    const created = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    const ref = created.credential_ref
    await dispatch(ctx.registry, 'proxy_update', {
      id: created.id,
      input: { password: 'new-password-456' }
    })
    expect(ctx.credentials.get(ref as string)).toMatchObject({ password: 'new-password-456' })
    const rows = ctx.db.prepare('SELECT credential_ref FROM proxies').all() as unknown as Array<{ credential_ref: string }>
    expect(rows[0].credential_ref).toBe(ref)
    expect(JSON.stringify(rows)).not.toContain('new-password-456')
  })

  it('password 置空清除凭据与密钥库条目', async () => {
    const created = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    const ref = created.credential_ref as string
    const updated = await dispatch<ProxyRecord>(ctx.registry, 'proxy_update', {
      id: created.id,
      input: { password: '' }
    })
    expect(updated.credential_ref).toBeNull()
    expect(ctx.credentials.has(ref)).toBe(false)
  })

  it('删除代理时同步删除密钥库条目', async () => {
    const created = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    const ref = created.credential_ref as string
    await dispatch(ctx.registry, 'proxy_delete', { id: created.id })
    expect(ctx.credentials.has(ref)).toBe(false)
  })
})

describe('引用保护（规格 §8.2）', () => {
  it('被路由引用的代理拒绝删除', async () => {
    const created = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    ctx.db
      .prepare(`INSERT INTO proxy_routes (id, instance_id, proxy_id, mode, generation, auto_failover, enabled, updated_at)
                VALUES ('r1', 'inst1', ?, 'manual', 0, 0, 1, '2026-01-01')`)
      .run(created.id)
    await expect(
      dispatch(ctx.registry, 'proxy_delete', { id: created.id })
    ).rejects.toThrow('PROXY_IN_USE')

    // 解绑后可删除
    ctx.db.prepare('UPDATE proxy_routes SET proxy_id = NULL WHERE id = ?').run('r1')
    await dispatch(ctx.registry, 'proxy_delete', { id: created.id })
    const list = await dispatch<{ total: number }>(ctx.registry, 'proxy_list', {})
    expect(list.total).toBe(0)
  })

  it('有活跃会话的代理拒绝删除', async () => {
    const created = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    ctx.db
      .prepare(`INSERT INTO proxy_sessions (id, instance_id, proxy_id, started_at, status)
                VALUES ('s1', 'inst1', ?, '2026-01-01', 'active')`)
      .run(created.id)
    await expect(
      dispatch(ctx.registry, 'proxy_delete', { id: created.id })
    ).rejects.toThrow('PROXY_IN_USE')
  })
})

describe('筛选与分页', () => {
  beforeEach(async () => {
    await dispatch(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    await dispatch(ctx.registry, 'proxy_create', {
      input: { protocol: 'http', host: '5.6.7.8', port: 3128, name: '美国节点' }
    })
    await dispatch(ctx.registry, 'proxy_create', {
      input: { protocol: 'https', host: '9.9.9.9', port: 8443, name: '备用线路' }
    })
    // 把第一条标记为 alive，便于状态筛选
    ctx.db.prepare(`UPDATE proxies SET status = 'alive', latency_ms = 100 WHERE host = '1.2.3.4'`).run()
  })

  it('按协议筛选', async () => {
    const list = await dispatch<{ total: number }>(ctx.registry, 'proxy_list', {
      filter: { protocol: 'http' }
    })
    expect(list.total).toBe(1)
  })

  it('按状态筛选', async () => {
    const list = await dispatch<{ total: number; items: ProxyRecord[] }>(ctx.registry, 'proxy_list', {
      filter: { status: 'alive' }
    })
    expect(list.total).toBe(1)
    expect(list.items[0].latency_ms).toBe(100)
  })

  it('关键词命中名称/主机/备注', async () => {
    const byName = await dispatch<{ total: number }>(ctx.registry, 'proxy_list', {
      filter: { keyword: '美国' }
    })
    expect(byName.total).toBe(1)
    const byHost = await dispatch<{ total: number }>(ctx.registry, 'proxy_list', {
      filter: { keyword: '9.9.9.9' }
    })
    expect(byHost.total).toBe(1)
  })

  it('分页返回 PageResult 结构', async () => {
    const page1 = await dispatch<{ items: unknown[]; total: number; page: number; pageSize: number }>(
      ctx.registry, 'proxy_list', { pagination: { page: 1, pageSize: 2 } }
    )
    expect(page1.total).toBe(3)
    expect(page1.items).toHaveLength(2)
    expect(page1.page).toBe(1)
    const page2 = await dispatch<{ items: unknown[] }>(ctx.registry, 'proxy_list', {
      pagination: { page: 2, pageSize: 2 }
    })
    expect(page2.items).toHaveLength(1)
  })
})

describe('分组管理', () => {
  it('创建 → 列表 → 更新 → 删除（显式解绑）', async () => {
    const group = await dispatch<{ id: string; proxy_count: number }>(ctx.registry, 'proxy_group_create', {
      name: '机房A', color: '#336699'
    })
    expect(group.proxy_count).toBe(0)

    await dispatch(ctx.registry, 'proxy_create', {
      input: { protocol: 'http', host: '1.1.1.1', port: 80, group_id: group.id }
    })
    await dispatch(ctx.registry, 'proxy_create', {
      input: { protocol: 'http', host: '2.2.2.2', port: 80, group_id: group.id }
    })

    const list = await dispatch<Array<{ id: string; proxy_count: number }>>(ctx.registry, 'proxy_group_list', {})
    expect(list.find((g) => g.id === group.id)?.proxy_count).toBe(2)

    const renamed = await dispatch<{ name: string }>(ctx.registry, 'proxy_group_update', {
      id: group.id, name: '机房B'
    })
    expect(renamed.name).toBe('机房B')

    const del = await dispatch<{ unbound_proxies: number }>(ctx.registry, 'proxy_group_delete', {
      id: group.id
    })
    expect(del.unbound_proxies).toBe(2)
    // 代理仍在，只是解绑
    const proxies = await dispatch<{ total: number }>(ctx.registry, 'proxy_list', {})
    expect(proxies.total).toBe(2)
    const items = await dispatch<{ items: Array<{ group_id: string | null }> }>(ctx.registry, 'proxy_list', {})
    expect(items.items.every((p) => p.group_id === null)).toBe(true)
  })

  it('重名分组拒绝创建', async () => {
    await dispatch(ctx.registry, 'proxy_group_create', { name: '唯一组' })
    await expect(
      dispatch(ctx.registry, 'proxy_group_create', { name: '唯一组' })
    ).rejects.toThrow('INVALID_ARGUMENT')
  })

  it('创建代理时引用不存在的分组报 PROXY_GROUP_NOT_FOUND', async () => {
    await expect(
      dispatch(ctx.registry, 'proxy_create', {
        input: { protocol: 'http', host: '1.1.1.1', port: 80, group_id: 'ghost' }
      })
    ).rejects.toThrow('PROXY_GROUP_NOT_FOUND')
  })
})

describe('导入', () => {
  it('TXT 导入：计数、去重、凭据入密钥库', async () => {
    const content = [
      '# 机场导出',
      'socks5://alice:pw1@1.2.3.4:1080',
      '5.6.7.8:3128',
      '5.6.7.8:3128', // 文件内重复
      'bad-line'
    ].join('\n')
    const result = await dispatch<{ total: number; created: number; skipped: number; issues: unknown[] }>(
      ctx.registry, 'proxy_import', { format: 'txt', content }
    )
    expect(result.total).toBe(3)
    expect(result.created).toBe(2)
    expect(result.skipped).toBe(1)
    expect(result.issues).toHaveLength(1)

    const rows = ctx.db.prepare('SELECT * FROM proxies').all() as unknown as Array<Record<string, unknown>>
    expect(JSON.stringify(rows)).not.toContain('pw1')
    const credRefs = rows.map((r) => r.credential_ref).filter(Boolean)
    expect(credRefs).toHaveLength(1)
  })

  it('重复导入同一批内容跳过已存在代理', async () => {
    const content = '1.2.3.4:1080\n5.6.7.8:3128'
    const first = await dispatch<{ created: number }>(ctx.registry, 'proxy_import', { format: 'txt', content })
    expect(first.created).toBe(2)
    const second = await dispatch<{ created: number; skipped: number }>(ctx.registry, 'proxy_import', {
      format: 'txt', content
    })
    expect(second.created).toBe(0)
    expect(second.skipped).toBe(2)
  })

  it('CSV / JSON 导入', async () => {
    const csv = 'protocol,host,port,username,password\nsocks5,1.2.3.4,1080,a,p1\nhttp,5.6.7.8,3128,,'
    const csvResult = await dispatch<{ created: number }>(ctx.registry, 'proxy_import', { format: 'csv', content: csv })
    expect(csvResult.created).toBe(2)

    const json = JSON.stringify([{ host: '9.9.9.9', port: 8443, password: 'p2' }])
    const jsonResult = await dispatch<{ created: number }>(ctx.registry, 'proxy_import', { format: 'json', content: json })
    expect(jsonResult.created).toBe(1)

    const rows = ctx.db.prepare('SELECT * FROM proxies').all() as unknown as Array<Record<string, unknown>>
    expect(JSON.stringify(rows)).not.toContain('p1')
    expect(JSON.stringify(rows)).not.toContain('p2')
  })

  it('导入到指定分组', async () => {
    const group = await dispatch<{ id: string }>(ctx.registry, 'proxy_group_create', { name: '导入组' })
    const result = await dispatch<{ created: number }>(ctx.registry, 'proxy_import', {
      format: 'txt', content: '1.2.3.4:1080', group_id: group.id
    })
    expect(result.created).toBe(1)
    const list = await dispatch<{ items: Array<{ group_id: string | null }> }>(ctx.registry, 'proxy_list', {})
    expect(list.items[0].group_id).toBe(group.id)
  })

  it('非法 format 拒绝', async () => {
    await expect(
      dispatch(ctx.registry, 'proxy_import', { format: 'xml', content: 'x' })
    ).rejects.toThrow('INVALID_ARGUMENT')
  })
})

describe('导出', () => {
  beforeEach(async () => {
    await dispatch(ctx.registry, 'proxy_import', {
      format: 'txt', content: 'socks5://alice:pw1@1.2.3.4:1080\n5.6.7.8:3128'
    })
  })

  it('TXT 导出默认无凭据', async () => {
    const result = await dispatch<{ content: string; count: number; filename: string; mime: string }>(
      ctx.registry, 'proxy_export', { format: 'txt' }
    )
    expect(result.count).toBe(2)
    expect(result.content).toContain('socks5://1.2.3.4:1080')
    expect(result.content).not.toContain('alice')
    expect(result.content).not.toContain('pw1')
    expect(result.filename.endsWith('.txt')).toBe(true)
  })

  it('JSON 导出不含 credential_ref 与密码', async () => {
    const result = await dispatch<{ content: string }>(ctx.registry, 'proxy_export', { format: 'json' })
    expect(result.content).not.toContain('credential_ref')
    expect(result.content).not.toContain('pw1')
  })

  it('include_credentials=true 仅含用户名', async () => {
    const result = await dispatch<{ content: string }>(ctx.registry, 'proxy_export', {
      format: 'csv', include_credentials: true
    })
    expect(result.content).toContain('alice')
    expect(result.content).not.toContain('pw1')
  })

  it('按 ids 导出子集', async () => {
    const one = await dispatch<{ items: Array<{ id: string }> }>(ctx.registry, 'proxy_list', {
      filter: { keyword: '5.6.7.8' }
    })
    const result = await dispatch<{ content: string; count: number }>(ctx.registry, 'proxy_export', {
      format: 'txt', ids: one.items.map((p) => p.id)
    })
    expect(result.count).toBe(1)
    expect(result.content).toBe('http://5.6.7.8:3128')
  })
})

describe('proxy_list 排序', () => {
  it('按名称升序/降序全库排序（跨页生效）', async () => {
    await dispatch(ctx.registry, 'proxy_import', {
      format: 'txt', content: '1.1.1.1:80\n2.2.2.2:80\n3.3.3.3:80'
    })
    const names = await dispatch<{ items: Array<{ name: string }> }>(ctx.registry, 'proxy_list', {
      pagination: { page: 1, pageSize: 2 }, sort: { field: 'name', direction: 'asc' }
    })
    const names2 = await dispatch<{ items: Array<{ name: string }> }>(ctx.registry, 'proxy_list', {
      pagination: { page: 2, pageSize: 2 }, sort: { field: 'name', direction: 'asc' }
    })
    const asc = [...names.items, ...names2.items].map((p) => p.name)
    expect(asc).toEqual([...asc].sort((a, b) => a.localeCompare(b)))
    const desc = await dispatch<{ items: Array<{ name: string }> }>(ctx.registry, 'proxy_list', {
      sort: { field: 'name', direction: 'desc' }
    })
    expect(desc.items.map((p) => p.name)).toEqual([...asc].reverse())
  })

  it('端口按数值排序而非字典序', async () => {
    await dispatch(ctx.registry, 'proxy_import', {
      format: 'txt', content: '1.1.1.1:3128\n2.2.2.2:80\n3.3.3.3:1080'
    })
    const res = await dispatch<{ items: Array<{ port: number }> }>(ctx.registry, 'proxy_list', {
      sort: { field: 'port', direction: 'asc' }
    })
    expect(res.items.map((p) => p.port)).toEqual([80, 1080, 3128])
  })

  it('可空列延迟的空值排在末尾，升降序一致', async () => {
    const a = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', {
      input: { name: '有延迟', protocol: 'http', host: '1.1.1.1', port: 80 }
    })
    await dispatch(ctx.registry, 'proxy_create', {
      input: { name: '无延迟', protocol: 'http', host: '2.2.2.2', port: 80 }
    })
    ctx.db.prepare('UPDATE proxies SET latency_ms = ? WHERE id = ?').run(250, a.id)
    for (const direction of ['asc', 'desc']) {
      const res = await dispatch<{ items: Array<{ latency_ms: number | null }> }>(ctx.registry, 'proxy_list', {
        sort: { field: 'latency_ms', direction }
      })
      expect(res.items[0].latency_ms).toBe(250)
      expect(res.items[res.items.length - 1].latency_ms).toBeNull()
    }
  })

  it('凭据字段可排序', async () => {
    await dispatch(ctx.registry, 'proxy_create', { input: VALID_INPUT })
    await dispatch(ctx.registry, 'proxy_create', {
      input: { name: '无凭据', protocol: 'http', host: '2.2.2.2', port: 80 }
    })
    const res = await dispatch<{ items: Array<{ has_credentials: boolean }> }>(ctx.registry, 'proxy_list', {
      sort: { field: 'has_credentials', direction: 'desc' }
    })
    expect(res.items.map((p) => p.has_credentials)).toEqual([true, false])
  })

  it('非法排序字段/方向被拒绝（防 SQL 注入）', async () => {
    const badField = await ctx.registry.dispatch('proxy_list', {
      sort: { field: 'name; DROP TABLE proxies', direction: 'asc' }
    })
    expect(badField.ok).toBe(false)
    if (!badField.ok) expect(badField.error.code).toBe('INVALID_ARGUMENT')

    const badDir = await ctx.registry.dispatch('proxy_list', {
      sort: { field: 'name', direction: 'sideways' }
    })
    expect(badDir.ok).toBe(false)
    if (!badDir.ok) expect(badDir.error.code).toBe('INVALID_ARGUMENT')
  })
})
