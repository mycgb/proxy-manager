/** TASK 10 测试：自动化任务（定时检测执行 + 失效节点按实例故障转移）。 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as net from 'node:net'
import { duplexPair } from 'node:stream'
import { beforeEach, describe, expect, it } from 'vitest'
import { Logger } from '../electron/logging/setup'
import { AppState } from '../electron/app/state'
import { CommandRegistry } from '../electron/ipc/registry'
import { registerBaseCommands } from '../electron/ipc/commands/settings'
import { registerProxyCommands } from '../electron/ipc/commands/proxies'
import { registerBrowserCommands } from '../electron/ipc/commands/browsers'
import { registerAutomationCommands, getAutomationScheduler } from '../electron/ipc/commands/automation'
import { disposeAutomationScheduler } from '../electron/ipc/commands/automation'
import {
  runPeriodicCheck,
  parseAutomationConfig,
  type AutomationRunSummary
} from '../electron/automation/scheduler'
import type { AutomationTaskRecord as AutomationTask } from '../electron/automation/scheduler'
import { setProxyCheckConnectFactoryForTest } from '../electron/ipc/commands/proxytest'
import { initializeDatabase } from '../electron/database/migrations'
import { InMemoryCredentialStore } from '../electron/security/credentials'
import type { ProxyRecord } from '../src/services/ipc'

const SILENT = new Logger({ sink: { write: () => {} } })

function buildContext() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pm-auto-test-'))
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
  registerAutomationCommands(registry)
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
beforeEach(() => {
  ctx = buildContext()
})

/* ------------------------------------------------------------------ */
/* mock 上游（内存流；本机 vitest 真实 loopback 被 RST）                 */
/* ------------------------------------------------------------------ */

function createLoopbackPair(): { client: net.Socket; server: net.Socket } {
  const [client, server] = duplexPair()
  return { client: client as unknown as net.Socket, server: server as unknown as net.Socket }
}

function makeStreamReader(stream: net.Socket) {
  let buffer = Buffer.alloc(0)
  const waiters: Array<{ need: Buffer; resolve: (v: Buffer) => void }> = []
  const tryDrain = (): void => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const idx = buffer.indexOf(waiters[i].need)
      if (idx !== -1) {
        const out = buffer.subarray(0, idx + waiters[i].need.length)
        buffer = buffer.subarray(idx + waiters[i].need.length)
        const waiter = waiters.splice(i, 1)[0]
        waiter.resolve(out)
      }
    }
  }
  stream.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    tryDrain()
  })
  return {
    readUntil(marker: string): Promise<Buffer> {
      const needle = Buffer.from(marker, 'latin1')
      const idx = buffer.indexOf(needle)
      if (idx !== -1) {
        const out = buffer.subarray(0, idx + needle.length)
        buffer = buffer.subarray(idx + needle.length)
        return Promise.resolve(out)
      }
      return new Promise((resolve) => {
        waiters.push({ need: needle, resolve })
        tryDrain()
      })
    }
  }
}

const OK_HOST = 'alive.test'
const DEAD_HOST = 'dead.test'

/** 按上游代理 host 区分存活/拒连（CONNECT 200 即存活，detect_exit_ip=false 不做 GET）。 */
function factoryByHost(): (host: string, port: number) => Promise<net.Socket> {
  return async (host: string) => {
    const { client, server } = createLoopbackPair()
    void (async (up: net.Socket) => {
      const r = makeStreamReader(up)
      await r.readUntil('\r\n\r\n')
      if (host === DEAD_HOST) {
        up.write('HTTP/1.1 502 Refused\r\n\r\n')
        return
      }
      up.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    })(server).catch(() => {})
    return client
  }
}

async function insertProxy(name: string, host: string, port: number): Promise<ProxyRecord> {
  return dispatch<ProxyRecord>(ctx.registry, 'proxy_create', {
    input: { name, protocol: 'http', host, port }
  })
}

/* ------------------------------------------------------------------ */
/* 配置校验                                                            */
/* ------------------------------------------------------------------ */

describe('automation 配置校验', () => {
  it('parseAutomationConfig：合法/非法', () => {
    expect(parseAutomationConfig(null)).toBeNull()
    expect(parseAutomationConfig('bad')).toBeNull()
    expect(
      parseAutomationConfig(JSON.stringify({ scope: 'all', interval_minutes: 30 }))
    ).toMatchObject({ scope: 'all', interval_minutes: 30, detect_exit_ip: false, failover_dead: true })
    expect(parseAutomationConfig(JSON.stringify({ scope: 'all', interval_minutes: 0 }))).toBeNull()
    expect(parseAutomationConfig(JSON.stringify({ scope: 'bogus', interval_minutes: 30 }))).toBeNull()
  })

  it('create：非法 scope / interval / 分组 / 代理被拦截', async () => {
    await expect(
      dispatch<AutomationTask>(ctx.registry, 'automation_task_create', {
        name: 't',
        config: { scope: 'bogus', interval_minutes: 30 }
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(
      dispatch<AutomationTask>(ctx.registry, 'automation_task_create', {
        name: 't',
        config: { scope: 'all', interval_minutes: 0 }
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(
      dispatch<AutomationTask>(ctx.registry, 'automation_task_create', {
        name: 't',
        config: { scope: 'group', group_id: 'ghost', interval_minutes: 30 }
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(
      dispatch<AutomationTask>(ctx.registry, 'automation_task_create', {
        name: 't',
        config: { scope: 'ids', proxy_ids: ['ghost'], interval_minutes: 30 }
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  })

  it('create → list → update（停用）→ delete', async () => {
    const task = await dispatch<AutomationTask>(ctx.registry, 'automation_task_create', {
      name: '每 30 分钟检测',
      config: { scope: 'all', interval_minutes: 30 }
    })
    expect(task.task_type).toBe('periodic_check')
    expect(task.enabled).toBe(true)
    expect(task.next_run_at).toBeTruthy()

    const list = await dispatch<AutomationTask[]>(ctx.registry, 'automation_task_list')
    expect(list).toHaveLength(1)

    const updated = await dispatch<AutomationTask>(ctx.registry, 'automation_task_update', {
      id: task.id,
      enabled: false
    })
    expect(updated.enabled).toBe(false)

    const deleted = await dispatch<{ deleted: boolean }>(ctx.registry, 'automation_task_delete', {
      id: task.id
    })
    expect(deleted.deleted).toBe(true)
    expect(await dispatch<AutomationTask[]>(ctx.registry, 'automation_task_list')).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ */
/* 定时检测执行 + 失效节点处理                                          */
/* ------------------------------------------------------------------ */

describe('periodic_check 执行与失效节点处理', () => {
  it('真实检测落库：存活/死亡统计正确', async () => {
    const alive = (await insertProxy('存活', OK_HOST, 3128)).id
    const dead = (await insertProxy('死亡', DEAD_HOST, 3128)).id
    setProxyCheckConnectFactoryForTest(factoryByHost())
    try {
      const summary = await runPeriodicCheck(ctx.state, 'task-1', {
        scope: 'all',
        interval_minutes: 30,
        detect_exit_ip: false,
        timeout_ms: 5000,
        failover_dead: true
      }, 'manual')
      expect(summary.checked).toBe(2)
      expect(summary.alive).toBe(1)
      expect(summary.dead).toBe(1)
      expect(summary.error_code).toBeNull()

      const row = ctx.db.prepare('SELECT status FROM proxies WHERE id = ?').get(dead) as { status: string }
      expect(row.status).toBe('dead')
      const aliveRow = ctx.db.prepare('SELECT status FROM proxies WHERE id = ?').get(alive) as { status: string }
      expect(aliveRow.status).toBe('alive')
    } finally {
      setProxyCheckConnectFactoryForTest(null)
    }
  }, 15000)

  it('失效节点处理：绑定实例 auto_failover → 自动切换到存活候选', async () => {
    const alive = (await insertProxy('存活', OK_HOST, 3128)).id
    const dead = (await insertProxy('死亡', DEAD_HOST, 3128)).id
    // 实例绑定死亡代理，开启故障转移，候选 = 存活代理
    const instanceId = (await dispatch<{ id: string }>(ctx.registry, 'browser_add', {
      name: '实例',
      browser_type: 'chrome',
      executable_path: 'C:/Windows/notepad.exe',
      local_port: 21701
    })).id
    await dispatch<unknown>(ctx.registry, 'browser_bind_proxy', {
      instance_id: instanceId,
      proxy_id: dead,
      expected_generation: 0
    })
    ctx.db
      .prepare('UPDATE proxy_routes SET auto_failover = 1, failover_candidates_json = ? WHERE instance_id = ?')
      .run(JSON.stringify([alive]), instanceId)

    setProxyCheckConnectFactoryForTest(factoryByHost())
    try {
      const summary = await runPeriodicCheck(ctx.state, 'task-1', {
        scope: 'all',
        interval_minutes: 30,
        detect_exit_ip: false,
        timeout_ms: 5000,
        failover_dead: true
      }, 'manual')
      expect(summary.failover_applied).toHaveLength(1)
      expect(summary.failover_applied[0]).toMatchObject({
        instance_id: instanceId,
        from_proxy: dead,
        to_proxy: alive
      })
      const route = ctx.db
        .prepare('SELECT proxy_id, generation, mode FROM proxy_routes WHERE instance_id = ?')
        .get(instanceId) as { proxy_id: string; generation: number; mode: string }
      expect(route.proxy_id).toBe(alive)
      expect(route.mode).toBe('manual')
    } finally {
      setProxyCheckConnectFactoryForTest(null)
    }
  }, 15000)

  it('未开启故障转移 → 记录 failover_blocked 且绑定不变', async () => {
    const dead = (await insertProxy('死亡', DEAD_HOST, 3128)).id
    const instanceId = (await dispatch<{ id: string }>(ctx.registry, 'browser_add', {
      name: '实例',
      browser_type: 'chrome',
      executable_path: 'C:/Windows/notepad.exe',
      local_port: 21702
    })).id
    await dispatch<unknown>(ctx.registry, 'browser_bind_proxy', {
      instance_id: instanceId,
      proxy_id: dead,
      expected_generation: 0
    })
    // auto_failover 默认 0

    setProxyCheckConnectFactoryForTest(factoryByHost())
    try {
      const summary = await runPeriodicCheck(ctx.state, 'task-1', {
        scope: 'all',
        interval_minutes: 30,
        detect_exit_ip: false,
        timeout_ms: 5000,
        failover_dead: true
      }, 'manual')
      expect(summary.failover_blocked.some((item) => item.instance_id === instanceId)).toBe(true)
      const route = ctx.db
        .prepare('SELECT proxy_id FROM proxy_routes WHERE instance_id = ?')
        .get(instanceId) as { proxy_id: string }
      expect(route.proxy_id).toBe(dead)
    } finally {
      setProxyCheckConnectFactoryForTest(null)
    }
  }, 15000)

  it('require_proxy=1 时候选 direct 被拒绝（不静默直连）', async () => {
    const dead = (await insertProxy('死亡', DEAD_HOST, 3128)).id
    const instanceId = (await dispatch<{ id: string }>(ctx.registry, 'browser_add', {
      name: '实例',
      browser_type: 'chrome',
      executable_path: 'C:/Windows/notepad.exe',
      local_port: 21703
    })).id
    await dispatch<unknown>(ctx.registry, 'browser_bind_proxy', {
      instance_id: instanceId,
      proxy_id: dead,
      expected_generation: 0
    })
    ctx.db
      .prepare(
        `UPDATE proxy_routes SET auto_failover = 1, failover_candidates_json = ? WHERE instance_id = ?`
      )
      .run(JSON.stringify(['direct']), instanceId)
    // browser_add 默认 require_proxy=1

    setProxyCheckConnectFactoryForTest(factoryByHost())
    try {
      const summary = await runPeriodicCheck(ctx.state, 'task-1', {
        scope: 'all',
        interval_minutes: 30,
        detect_exit_ip: false,
        timeout_ms: 5000,
        failover_dead: true
      }, 'manual')
      expect(summary.failover_applied).toHaveLength(0)
      const route = ctx.db
        .prepare('SELECT proxy_id FROM proxy_routes WHERE instance_id = ?')
        .get(instanceId) as { proxy_id: string }
      expect(route.proxy_id).toBe(dead)
    } finally {
      setProxyCheckConnectFactoryForTest(null)
    }
  }, 15000)

  it('require_proxy=0 且候选含 direct → 允许直连兜底', async () => {
    const dead = (await insertProxy('死亡', DEAD_HOST, 3128)).id
    const instanceId = (await dispatch<{ id: string }>(ctx.registry, 'browser_add', {
      name: '实例',
      browser_type: 'chrome',
      executable_path: 'C:/Windows/notepad.exe',
      local_port: 21704,
      require_proxy: false
    })).id
    await dispatch<unknown>(ctx.registry, 'browser_bind_proxy', {
      instance_id: instanceId,
      proxy_id: dead,
      expected_generation: 0
    })
    ctx.db
      .prepare(
        `UPDATE proxy_routes SET auto_failover = 1, failover_candidates_json = ? WHERE instance_id = ?`
      )
      .run(JSON.stringify(['direct']), instanceId)

    setProxyCheckConnectFactoryForTest(factoryByHost())
    try {
      const summary = await runPeriodicCheck(ctx.state, 'task-1', {
        scope: 'all',
        interval_minutes: 30,
        detect_exit_ip: false,
        timeout_ms: 5000,
        failover_dead: true
      }, 'manual')
      expect(summary.failover_applied).toHaveLength(1)
      expect(summary.failover_applied[0].to_proxy).toBeNull()
      const route = ctx.db
        .prepare('SELECT proxy_id, mode FROM proxy_routes WHERE instance_id = ?')
        .get(instanceId) as { proxy_id: string | null; mode: string }
      expect(route.proxy_id).toBeNull()
      expect(route.mode).toBe('direct')
    } finally {
      setProxyCheckConnectFactoryForTest(null)
    }
  }, 15000)

  it('scheduler 注册 + run_now + 退出清理', async () => {
    const task = await dispatch<AutomationTask>(ctx.registry, 'automation_task_create', {
      name: '任务',
      config: { scope: 'all', interval_minutes: 30 }
    })
    getAutomationScheduler(ctx.state)
    setProxyCheckConnectFactoryForTest(factoryByHost())
    try {
      const summary = await dispatch<AutomationRunSummary>(ctx.registry, 'automation_task_run_now', {
        id: task.id
      })
      expect(summary.trigger).toBe('manual')
      expect(summary.checked).toBe(0) // 无代理 → checked 0
      const after = await dispatch<AutomationTask[]>(ctx.registry, 'automation_task_list')
      expect(after[0].last_status).toBe('success')
      expect(after[0].last_run_at).toBeTruthy()
    } finally {
      setProxyCheckConnectFactoryForTest(null)
      disposeAutomationScheduler()
    }
  })
})
