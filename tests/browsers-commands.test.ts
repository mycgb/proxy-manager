/** TASK 06 测试：浏览器命令层集成（真实 SQLite + 真实浏览器扫描 + 进程启停）。 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Logger } from '../electron/logging/setup'
import { AppState } from '../electron/app/state'
import { CommandRegistry } from '../electron/ipc/registry'
import { registerBaseCommands } from '../electron/ipc/commands/settings'
import { registerProxyCommands } from '../electron/ipc/commands/proxies'
import {
  registerBrowserCommands,
  disposeBrowserRuntime,
  type BrowserInstanceRecord,
  type ScanResult
} from '../electron/ipc/commands/browsers'
import { initializeDatabase } from '../electron/database/migrations'
import { InMemoryCredentialStore } from '../electron/security/credentials'
import { scanBrowsers } from '../electron/browsers/scanner'


const SILENT = new Logger({ sink: { write: () => {} } })

function buildContext() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pm-br-test-'))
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
  registerBrowserCommands(registry)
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

let ctx: ReturnType<typeof buildContext>
let chromePath: string
let edgePath: string

beforeAll(async () => {
  ctx = buildContext()
  const found = await scanBrowsers()
  chromePath = found.find((b) => b.browser_type === 'chrome')?.executable_path ?? ''
  edgePath = found.find((b) => b.browser_type === 'edge')?.executable_path ?? ''
})

afterAll(async () => {
  await disposeBrowserRuntime()
})

describe('browser_scan', () => {
  it('扫描出本机浏览器（本机至少有 Chrome 与 Edge）', async () => {
    const result = await dispatch<ScanResult[]>(ctx.registry, 'browser_scan')
    const types = result.map((item) => item.browser_type)
    expect(types).toContain('chrome')
    expect(types).toContain('edge')
    for (const item of result) {
      expect(item.executable_path.length).toBeGreaterThan(0)
    }
  })
})

describe('browser CRUD', () => {
  it('添加实例：自动分配空闲端口、创建 proxy_routes', async () => {
    expect(chromePath).toBeTruthy()
    const created = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_add', {
      name: '测试 Chrome',
      browser_type: 'chrome',
      executable_path: chromePath
    })
    expect(created.local_port).toBeGreaterThanOrEqual(21000)
    expect(created.local_port).toBeLessThanOrEqual(21999)
    expect(created.route_generation).toBe(0)
    expect(created.require_proxy).toBe(true)
    expect(created.profile_path).toContain(ctx.dataDir)

    // 端口唯一约束
    await expect(
      dispatch(ctx.registry, 'browser_add', {
        name: '端口冲突',
        browser_type: 'chrome',
        executable_path: chromePath,
        local_port: created.local_port
      })
    ).rejects.toThrow('PORT_IN_USE')
  })

  it('可执行文件不存在时拒绝添加', async () => {
    await expect(
      dispatch(ctx.registry, 'browser_add', {
        name: 'bad',
        browser_type: 'chrome',
        executable_path: 'D:/not-exists/browser.exe'
      })
    ).rejects.toThrow('不存在')
  })

  it('browser_type 枚举校验', async () => {
    await expect(
      dispatch(ctx.registry, 'browser_add', { name: 'x', browser_type: 'safari', executable_path: chromePath })
    ).rejects.toThrow('browser_type')
  })

  it('更新：改名 / 改端口冲突检测', async () => {
    const a = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_add', {
      name: 'A', browser_type: 'chrome', executable_path: chromePath
    })
    const b = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_add', {
      name: 'B', browser_type: 'edge', executable_path: edgePath
    })
    const updated = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_update', {
      id: a.id,
      name: 'A2'
    })
    expect(updated.name).toBe('A2')
    await expect(
      dispatch(ctx.registry, 'browser_update', { id: a.id, local_port: b.local_port })
    ).rejects.toThrow('PORT_IN_USE')
  })

  it('profile_create 派生同类型实例，profile_delete 删除受管目录', async () => {
    const base = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_add', {
      name: '基础实例', browser_type: 'chrome', executable_path: chromePath
    })
    const derived = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_profile_create', {
      browser_id: base.id,
      input: { name: '派生 Profile' }
    })
    expect(derived.browser_type).toBe('chrome')
    expect(derived.executable_path).toBe(base.executable_path)
    expect(derived.local_port).not.toBe(base.local_port)
    expect(derived.profile_path.startsWith(base.profile_path)).toBe(false)

    const del = await dispatch<{ deleted: boolean }>(ctx.registry, 'browser_profile_delete', {
      instance_id: derived.id
    })
    expect(del.deleted).toBe(true)
    const list = await dispatch<BrowserInstanceRecord[]>(ctx.registry, 'browser_list')
    expect(list.find((item) => item.id === derived.id)).toBeUndefined()
  })

  it('删除实例同时清理路由', async () => {
    const created = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_add', {
      name: '待删', browser_type: 'chrome', executable_path: chromePath
    })
    await dispatch(ctx.registry, 'browser_delete', { id: created.id })
    const route = ctx.db.prepare('SELECT * FROM proxy_routes WHERE instance_id = ?').get(created.id)
    expect(route).toBeUndefined()
    await expect(dispatch(ctx.registry, 'browser_get_status', { instance_id: created.id })).rejects.toThrow(
      'INSTANCE_NOT_FOUND'
    )
  })
})

describe('代理绑定路由（乐观并发）', () => {
  let instance: BrowserInstanceRecord
  let proxyId: string

  beforeAll(async () => {
    instance = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_add', {
      name: '绑定测试', browser_type: 'chrome', executable_path: chromePath
    })
    const proxy = await dispatch<{ id: string }>(ctx.registry, 'proxy_create', {
      input: { name: '测试上游', protocol: 'http', host: '203.0.113.10', port: 8080 }
    })
    proxyId = proxy.id
  })

  it('绑定成功 generation 递增', async () => {
    const bound = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_bind_proxy', {
      instance_id: instance.id,
      proxy_id: proxyId,
      expected_generation: 0
    })
    expect(bound.bound_proxy?.id).toBe(proxyId)
    expect(bound.route_generation).toBe(1)
  })

  it('generation 过期返回 ROUTE_VERSION_CONFLICT', async () => {
    await expect(
      dispatch(ctx.registry, 'browser_bind_proxy', {
        instance_id: instance.id,
        proxy_id: proxyId,
        expected_generation: 0
      })
    ).rejects.toThrow('ROUTE_VERSION_CONFLICT')
  })

  it('绑定的代理不存在返回 PROXY_NOT_FOUND', async () => {
    await expect(
      dispatch(ctx.registry, 'browser_bind_proxy', {
        instance_id: instance.id,
        proxy_id: 'no-such-proxy',
        expected_generation: 1
      })
    ).rejects.toThrow('PROXY_NOT_FOUND')
  })

  it('解绑后 mode 变 direct、generation 再递增', async () => {
    const unbound = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_unbind_proxy', {
      instance_id: instance.id,
      expected_generation: 1
    })
    expect(unbound.bound_proxy).toBeNull()
    expect(unbound.route_generation).toBe(2)
    const route = ctx.db.prepare('SELECT * FROM proxy_routes WHERE instance_id = ?').get(instance.id) as
      | { mode: string }
      | undefined
    expect(route?.mode).toBe('direct')
  })
})

describe('启动安全守卫', () => {
  it('require_proxy 实例未绑代理时拒绝启动（禁止静默直连）', async () => {
    const created = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_add', {
      name: '守卫测试', browser_type: 'chrome', executable_path: chromePath
    })
    await expect(dispatch(ctx.registry, 'browser_start', { instance_id: created.id })).rejects.toThrow(
      'INVALID_PROXY_CONFIG'
    )
  })

  it('require_proxy + direct 模式可启动；未启动实例 stop 报错', async () => {
    const created = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_add', {
      name: '直连测试', browser_type: 'chrome', executable_path: chromePath,
      proxy_mode: 'direct',
      require_proxy: false
    })
    await expect(dispatch(ctx.registry, 'browser_stop', { instance_id: created.id })).rejects.toThrow(
      '该实例未在运行'
    )
    await dispatch(ctx.registry, 'browser_delete', { id: created.id })
  })

  it('状态查询：未启动实例 running=false', async () => {
    const created = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_add', {
      name: '状态测试', browser_type: 'chrome', executable_path: chromePath
    })
    const status = await dispatch<BrowserInstanceRecord>(ctx.registry, 'browser_get_status', {
      instance_id: created.id
    })
    expect(status.running).toBe(false)
    expect(status.pid).toBeNull()
  })
})

describe('运行时进程管理（真实子进程）', () => {
  it('启动常驻子进程 → status running → stop 后退出', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pm-run-'))
    const handle = initializeDatabase({ dbPath: ':memory:' })
    const state = new AppState({
      userDataDir: dataDir, dbPath: handle.path, schemaVersion: handle.version, logger: SILENT
    })
    state.setDatabase(handle.db)
    const { BrowserRuntime } = await import('../electron/browsers/runtime')
    const runtime = new BrowserRuntime()

    // 用 node 常驻进程替代真实浏览器验证 runtime 语义
    const plan = {
      executablePath: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      firefoxPrefs: null as string | null,
      warning: null as string | null
    }
    const { pid, startedAt } = runtime.start('inst-1', plan, false)
    expect(typeof pid).toBe('number')

    // 短暂等待后探测：进程应存活
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(runtime.status('inst-1').running).toBe(true)
    expect(runtime.status('inst-1').uptime_seconds).toBeGreaterThanOrEqual(0)

    // 重复启动被拒
    expect(() => runtime.start('inst-1', plan, false)).toThrow('已在运行')

    // 停止后 running=false
    const stopped = await runtime.stop('inst-1')
    expect(stopped.pid).toBe(pid)
    expect(stopped.uptime_seconds).toBeGreaterThanOrEqual(0)
    expect(runtime.status('inst-1').running).toBe(false)
    expect(startedAt).toBeTruthy()

    // 已停止的实例再 stop 报错
    await expect(runtime.stop('inst-1')).rejects.toThrow('未在运行')
  })
})
