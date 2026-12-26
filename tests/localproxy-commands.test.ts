/** TASK 04/05 测试：local_proxy_* 命令层（真实 SQLite，端口绑定与释放）。 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { Logger } from '../electron/logging/setup'
import { AppState } from '../electron/app/state'
import { CommandRegistry } from '../electron/ipc/registry'
import { registerBaseCommands } from '../electron/ipc/commands/settings'
import { registerProxyCommands } from '../electron/ipc/commands/proxies'
import { registerBrowserCommands } from '../electron/ipc/commands/browsers'
import { registerLocalProxyCommands, disposeLocalProxyListeners } from '../electron/ipc/commands/localproxy'
import { resetLocalProxyManagerForTest } from '../electron/localproxy/server'
import { initializeDatabase } from '../electron/database/migrations'
import { InMemoryCredentialStore } from '../electron/security/credentials'
import type { LocalProxyStatus, RouteBinding } from '../src/services/ipc'
import type { ProxyRecord } from '../src/services/ipc'

const SILENT = new Logger({ sink: { write: () => {} } })

function buildContext() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pm-lpcmd-test-'))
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
  registerLocalProxyCommands(registry)
  return { state, registry, db: handle.db }
}

async function dispatch<T>(
  registry: CommandRegistry,
  command: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  const result = await registry.dispatch(command, args)
  if (!result.ok) {
    throw Object.assign(new Error(`${result.error.code}: ${result.error.message}`), {
      code: result.error.code
    })
  }
  return result.data as T
}

let ctx: ReturnType<typeof buildContext>
let instanceId: string
let proxyA: string
let proxyB: string

beforeEach(async () => {
  // 先停掉上一个用例遗留的 listener（避免端口泄漏），再重置单例
  await disposeLocalProxyListeners()
  resetLocalProxyManagerForTest()
  ctx = buildContext()
  instanceId = (await dispatch<{ id: string }>(ctx.registry, 'browser_add', {
    name: '测试实例',
    browser_type: 'chrome',
    executable_path: 'C:/Windows/notepad.exe',
    local_port: 21601
  })).id
  const a = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', {
    input: { name: 'A', protocol: 'http', host: '10.0.0.1', port: 8080 }
  })
  const b = await dispatch<ProxyRecord>(ctx.registry, 'proxy_create', {
    input: { name: 'B', protocol: 'socks5', host: '10.0.0.2', port: 1080 }
  })
  proxyA = a.id
  proxyB = b.id
})

afterAll(async () => {
  await disposeLocalProxyListeners()
})

describe('local_proxy_start / stop / status / list', () => {
  it('启动 → 状态 running → 停止', async () => {
    const started = await dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_start', {
      instance_id: instanceId
    })
    expect(started.running).toBe(true)
    expect(started.host).toBe('127.0.0.1')
    expect(started.port).toBe(21601)
    expect(started.started_at).toBeTruthy()

    const status = await dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_status', {
      instance_id: instanceId
    })
    expect(status.running).toBe(true)

    const list = await dispatch<LocalProxyStatus[]>(ctx.registry, 'local_proxy_list')
    expect(list).toHaveLength(1)
    expect(list[0].running).toBe(true)

    const stopped = await dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_stop', {
      instance_id: instanceId
    })
    expect(stopped.running).toBe(false)
    const after = await dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_status', {
      instance_id: instanceId
    })
    expect(after.running).toBe(false)
  }, 10000)

  it('重复启动报错；未运行停止报错', async () => {
    await dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_start', { instance_id: instanceId })
    await expect(
      dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_start', { instance_id: instanceId })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(
      dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_stop', { instance_id: instanceId })
    ).resolves.toBeTruthy()
    await expect(
      dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_stop', { instance_id: instanceId })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  }, 10000)

  it('实例不存在 → INSTANCE_NOT_FOUND', async () => {
    await expect(
      dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_start', { instance_id: 'no-such' })
    ).rejects.toMatchObject({ code: 'INSTANCE_NOT_FOUND' })
  })

  it('端口被外部进程占用 → PORT_IN_USE', async () => {
    // browser_instances.local_port 有 UNIQUE 约束，端口冲突只能来自外部占用
    const { createServer } = await import('node:net')
    const holder = createServer()
    await new Promise<void>((resolve) => holder.listen(21601, '127.0.0.1', resolve))
    try {
      await expect(
        dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_start', { instance_id: instanceId })
      ).rejects.toMatchObject({ code: 'PORT_IN_USE' })
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()))
    }
  }, 10000)

  it('restart 循环', async () => {
    await dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_start', { instance_id: instanceId })
    const restarted = await dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_restart', {
      instance_id: instanceId
    })
    expect(restarted.running).toBe(true)
    await dispatch<LocalProxyStatus>(ctx.registry, 'local_proxy_stop', { instance_id: instanceId })
  }, 10000)
})

describe('local_proxy_switch / set_mode / get_binding', () => {
  it('switch 绑定代理 → generation 递增 → binding 返回代理信息', async () => {
    const binding1 = await dispatch<RouteBinding>(ctx.registry, 'local_proxy_switch', {
      instance_id: instanceId,
      proxy_id: proxyA,
      expected_generation: 0
    })
    expect(binding1.route?.generation).toBe(1)
    expect(binding1.route?.proxy_id).toBe(proxyA)
    expect(binding1.route?.mode).toBe('manual')
    expect(binding1.proxy?.id).toBe(proxyA)

    // 版本冲突
    await expect(
      dispatch<RouteBinding>(ctx.registry, 'local_proxy_switch', {
        instance_id: instanceId,
        proxy_id: proxyB,
        expected_generation: 0
      })
    ).rejects.toMatchObject({ code: 'ROUTE_VERSION_CONFLICT' })

    // 正确版本热切换到 B
    const binding2 = await dispatch<RouteBinding>(ctx.registry, 'local_proxy_switch', {
      instance_id: instanceId,
      proxy_id: proxyB,
      expected_generation: 1
    })
    expect(binding2.route?.generation).toBe(2)
    expect(binding2.proxy?.id).toBe(proxyB)
  })

  it('switch 不存在的代理 → PROXY_NOT_FOUND', async () => {
    await expect(
      dispatch<RouteBinding>(ctx.registry, 'local_proxy_switch', {
        instance_id: instanceId,
        proxy_id: 'ghost',
        expected_generation: 0
      })
    ).rejects.toMatchObject({ code: 'PROXY_NOT_FOUND' })
  })

  it('set_mode：manual 无绑定报错；direct 清空绑定；auto 开启故障转移', async () => {
    await expect(
      dispatch<RouteBinding>(ctx.registry, 'local_proxy_set_mode', {
        instance_id: instanceId,
        mode: 'manual',
        expected_generation: 0
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    await dispatch<RouteBinding>(ctx.registry, 'local_proxy_switch', {
      instance_id: instanceId,
      proxy_id: proxyA,
      expected_generation: 0
    })

    const auto = await dispatch<RouteBinding>(ctx.registry, 'local_proxy_set_mode', {
      instance_id: instanceId,
      mode: 'auto',
      auto_failover: true,
      failover_candidates: [proxyB],
      expected_generation: 1
    })
    expect(auto.route?.mode).toBe('auto')
    expect(auto.route?.auto_failover).toBe(true)
    expect(auto.route?.failover_candidates).toEqual([proxyB])

    const direct = await dispatch<RouteBinding>(ctx.registry, 'local_proxy_set_mode', {
      instance_id: instanceId,
      mode: 'direct',
      expected_generation: 2
    })
    expect(direct.route?.mode).toBe('direct')
    expect(direct.route?.proxy_id).toBeNull()
    // 故障转移配置保留
    expect(direct.route?.failover_candidates).toEqual([proxyB])
  })

  it('set_mode 非法候选 → INVALID_ARGUMENT', async () => {
    await expect(
      dispatch<RouteBinding>(ctx.registry, 'local_proxy_set_mode', {
        instance_id: instanceId,
        mode: 'direct',
        failover_candidates: [123 as unknown as string],
        expected_generation: 0
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  })

  it('connections 命令：未运行返回空数组', async () => {
    const result = await dispatch<{ connections: unknown[] }>(ctx.registry, 'local_proxy_connections', {
      instance_id: instanceId
    })
    expect(result.connections).toEqual([])
  })
})
