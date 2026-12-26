/**
 * TASK 04/05 测试：本地代理引擎 + 路由（generation / 热切换 / 故障转移）。
 *
 * 本机安全策略会 RST vitest worker 内的真实 loopback socket，因此单测全部用
 * duplexPair 内存管道对：浏览器侧 / 上游代理侧均为注入流，字节级走真实转发代码。
 * 真实 socket 端到端在 scripts/e2e-t04.mjs（node 直跑 + CDP）。
 */
import * as net from 'node:net'
import { duplexPair } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Logger } from '../electron/logging/setup'
import { AppState } from '../electron/app/state'
import { initializeDatabase } from '../electron/database/migrations'
import { InMemoryCredentialStore } from '../electron/security/credentials'
import {
  LocalProxyServer,
  parseAbsoluteUri,
  parseHostPort,
  parseRequestHead,
  rewriteHttpHead
} from '../electron/localproxy/server'
import { writeRoute, currentGeneration, parseCandidates } from '../electron/localproxy/routes'
import { resetLocalProxyManagerForTest } from '../electron/localproxy/server'
import { AppError } from '../electron/shared/errors'

const SILENT = new Logger({ sink: { write: () => {} } })

/* ------------------------------------------------------------------ */
/* 基础设施                                                            */
/* ------------------------------------------------------------------ */

function createLoopbackPair(): { client: net.Socket; server: net.Socket } {
  const [client, server] = duplexPair()
  return { client: client as unknown as net.Socket, server: server as unknown as net.Socket }
}

function makeStreamReader(stream: net.Socket) {
  let buffer = Buffer.alloc(0)
  const waiters: Array<{
    kind: 'exact' | 'until'
    need: number | Buffer
    resolve: (value: Buffer) => void
  }> = []
  const tryDrain = (): void => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i]
      if (waiter.kind === 'exact') {
        if (buffer.length >= (waiter.need as number)) {
          const out = buffer.subarray(0, waiter.need as number)
          buffer = buffer.subarray(waiter.need as number)
          waiters.splice(i, 1)
          waiter.resolve(out)
        }
      } else {
        const idx = buffer.indexOf(waiter.need as Buffer)
        if (idx !== -1) {
          const out = buffer.subarray(0, idx + (waiter.need as Buffer).length)
          buffer = buffer.subarray(idx + (waiter.need as Buffer).length)
          waiters.splice(i, 1)
          waiter.resolve(out)
        }
      }
    }
  }
  stream.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    tryDrain()
  })
  return {
    readExact(n: number): Promise<Buffer> {
      if (buffer.length >= n) {
        const out = buffer.subarray(0, n)
        buffer = buffer.subarray(n)
        return Promise.resolve(out)
      }
      return new Promise((resolve) => {
        waiters.push({ kind: 'exact', need: n, resolve })
        tryDrain()
      })
    },
    readUntil(marker: string): Promise<Buffer> {
      const needle = Buffer.from(marker, 'latin1')
      const idx = buffer.indexOf(needle)
      if (idx !== -1) {
        const out = buffer.subarray(0, idx + needle.length)
        buffer = buffer.subarray(idx + needle.length)
        return Promise.resolve(out)
      }
      return new Promise((resolve) => {
        waiters.push({ kind: 'until', need: needle, resolve })
        tryDrain()
      })
    }
  }
}

function buildState() {
  const handle = initializeDatabase({ dbPath: ':memory:' })
  const state = new AppState({
    userDataDir: mkdtempSync(join(tmpdir(), 'pm-lp-test-')),
    dbPath: handle.path,
    schemaVersion: handle.version,
    logger: SILENT
  })
  state.setDatabase(handle.db)
  state.setCredentialStore(new InMemoryCredentialStore())
  return { state, db: handle.db }
}

let seq = 0
function insertInstance(
  db: import('node:sqlite').DatabaseSync,
  opts: { requireProxy?: boolean } = {}
): string {
  seq += 1
  const id = `inst-${seq}`
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO browser_instances
       (id, name, browser_type, executable_path, profile_path, local_host, local_port, proxy_mode, require_proxy, enabled, created_at, updated_at)
     VALUES (?, ?, 'chrome', 'C:/fake/browser.exe', 'C:/profile', '127.0.0.1', ?, 'manual', ?, 1, ?, ?)`
  ).run(id, `实例${seq}`, 21000 + seq, opts.requireProxy === false ? 0 : 1, now, now)
  db.prepare(
    `INSERT INTO proxy_routes (id, instance_id, proxy_id, mode, generation, auto_failover, enabled, failover_candidates_json, updated_at)
     VALUES (?, ?, NULL, 'manual', 0, 0, 1, NULL, ?)`
  ).run(`route-${seq}`, id, now)
  return id
}

function insertProxy(
  db: import('node:sqlite').DatabaseSync,
  host: string,
  port: number,
  status = 'alive'
): string {
  seq += 1
  const id = `proxy-${seq}`
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO proxies (id, name, protocol, host, port, status, created_at, updated_at)
     VALUES (?, ?, 'http', ?, ?, ?, ?, ?)`
  ).run(id, `代理${seq}`, host, port, status, now, now)
  return id
}

function bindRoute(
  db: import('node:sqlite').DatabaseSync,
  instanceId: string,
  proxyId: string | null,
  extra: { autoFailover?: boolean; candidates?: string[] } = {}
): void {
  db.prepare(
    `UPDATE proxy_routes
     SET proxy_id = ?, mode = ?, generation = generation + 1, auto_failover = ?, failover_candidates_json = ?
     WHERE instance_id = ?`
  ).run(
    proxyId,
    proxyId ? 'manual' : 'direct',
    extra.autoFailover ? 1 : 0,
    extra.candidates ? JSON.stringify(extra.candidates) : null,
    instanceId
  )
}

interface ServerHooks {
  dialDirect?: (host: string, port: number) => Promise<net.Socket>
  upstreamTcpConnect?: (host: string, port: number) => Promise<net.Socket>
  limits?: Record<string, number>
}

function createServer(state: AppState, instanceId: string, hooks?: ServerHooks): LocalProxyServer {
  const server = new LocalProxyServer(
    {
      state,
      instanceId,
      host: '127.0.0.1',
      port: 21001,
      ...(hooks?.limits ? { limits: hooks.limits } : {}),
      ...(hooks?.dialDirect ? { dialDirect: hooks.dialDirect } : {}),
      ...(hooks?.upstreamTcpConnect ? { upstreamTcpConnect: hooks.upstreamTcpConnect } : {})
    },
    { value: 0, max: 256 }
  )
  server.startForTest()
  return server
}

/** fake 上游：CONNECT 200 后原样回显后续字节（可加前缀区分上游）。 */
function echoTunnel(marker: string): (server: net.Socket) => Promise<void> {
  return async (server) => {
    const r = makeStreamReader(server)
    await r.readUntil('\r\n\r\n')
    server.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    server.on('data', (d: Buffer) => {
      server.write(Buffer.concat([Buffer.from(marker), d]))
    })
  }
}

/** fake 上游：CONNECT 拒绝。 */
function refuseTunnel(code: number): (server: net.Socket) => Promise<void> {
  return async (server) => {
    const r = makeStreamReader(server)
    await r.readUntil('\r\n\r\n')
    server.write(`HTTP/1.1 ${code} Refused\r\n\r\n`)
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** 完整 CONNECT 隧道流程：返回浏览器读取器、浏览器 socket 与引擎侧 socket。 */
async function openTunnel(
  server: LocalProxyServer,
  target = 'target.test:80'
): Promise<{
  browser: ReturnType<typeof makeStreamReader>
  browserSocket: net.Socket
  engineSocket: net.Socket
}> {
  const { client, server: browserEnd } = createLoopbackPair()
  server.handleClient(client)
  const browser = makeStreamReader(browserEnd)
  browserEnd.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
  const response = await browser.readUntil('\r\n\r\n')
  expect(response.toString('latin1')).toContain('200 Connection established')
  return { browser, browserSocket: browserEnd, engineSocket: client }
}

/* ------------------------------------------------------------------ */
/* 纯函数                                                              */
/* ------------------------------------------------------------------ */

describe('请求解析纯函数', () => {
  it('parseHostPort 合法/非法', () => {
    expect(parseHostPort('example.com:443')).toEqual({ host: 'example.com', port: 443 })
    expect(parseHostPort('[::1]:8443')).toEqual({ host: '::1', port: 8443 })
    expect(parseHostPort('host:0')).toBeNull()
    expect(parseHostPort('host:99999')).toBeNull()
    expect(parseHostPort('no-port')).toBeNull()
    expect(parseHostPort(':8080')).toBeNull()
  })

  it('parseAbsoluteUri 提取目标与 origin-form path', () => {
    expect(parseAbsoluteUri('http://example.com/path?q=1')).toEqual({
      host: 'example.com',
      port: 80,
      path: '/path?q=1'
    })
    expect(parseAbsoluteUri('http://example.com:8080/')).toEqual({
      host: 'example.com',
      port: 8080,
      path: '/'
    })
    expect(parseAbsoluteUri('https://example.com/')).toBeNull()
    expect(parseAbsoluteUri('example.com/path')).toBeNull()
  })

  it('rewriteHttpHead 重写请求行并剥离 hop-by-hop 头', () => {
    const head =
      'GET http://example.com/a HTTP/1.1\r\nHost: example.com\r\nProxy-Connection: keep-alive\r\nKeep-Alive: timeout=5\r\nProxy-Authorization: Basic eDp5\r\nUser-Agent: test\r\n\r\n'
    const rewritten = rewriteHttpHead(head, '/a')
    expect(rewritten).toContain('GET /a HTTP/1.1')
    expect(rewritten).toContain('Host: example.com')
    expect(rewritten).toContain('User-Agent: test')
    expect(rewritten).not.toContain('Proxy-Connection')
    expect(rewritten).not.toContain('Keep-Alive')
    expect(rewritten).not.toContain('Proxy-Authorization')
    expect(rewritten!.endsWith('\r\n\r\n')).toBe(true)
  })

  it('parseRequestHead 识别 CONNECT / absolute-form / 垃圾', () => {
    const connect = parseRequestHead('CONNECT example.com:443 HTTP/1.1\r\nHost: x\r\n\r\n')
    expect(connect?.method).toBe('CONNECT')
    expect(connect?.targetHost).toBe('example.com')
    expect(connect?.targetPort).toBe(443)
    const http = parseRequestHead('GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n')
    expect(http?.method).toBe('GET')
    expect(http?.rewrittenHead).toContain('GET / HTTP/1.1')
    expect(parseRequestHead('GARBAGE\r\n\r\n')).toBeNull()
    expect(parseRequestHead('CONNECT bad-target HTTP/1.1\r\n\r\n')).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* 路由（TASK 05）                                                      */
/* ------------------------------------------------------------------ */

describe('路由 generation 与热切换', () => {
  it('writeRoute 乐观并发：版本冲突抛 ROUTE_VERSION_CONFLICT', () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const proxyA = insertProxy(db, 'proxyA.test', 3128)
    bindRoute(db, instanceId, proxyA)
    const gen1 = currentGeneration(db, instanceId)
    // 正确版本 → 通过并 +1
    const { generation } = writeRoute(state, instanceId, null, gen1)
    expect(generation).toBe(gen1 + 1)
    // 旧版本 → 冲突
    try {
      writeRoute(state, instanceId, proxyA, gen1)
      throw new Error('应当抛出 ROUTE_VERSION_CONFLICT')
    } catch (error) {
      expect(error).toBeInstanceOf(AppError)
      expect((error as AppError).code).toBe('ROUTE_VERSION_CONFLICT')
    }
  })

  it('热切换语义：新连接读最新路由，已建立连接保留原上游', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const proxyA = insertProxy(db, 'proxyA.test', 3128)
    const proxyB = insertProxy(db, 'proxyB.test', 3128)
    bindRoute(db, instanceId, proxyA)

    const dialed: string[] = []
    const handlers = new Map<string, (s: net.Socket) => Promise<void>>([
      ['proxyA.test', echoTunnel('A:')],
      ['proxyB.test', echoTunnel('B:')]
    ])
    const server = createServer(state, instanceId, {
      upstreamTcpConnect: async (host) => {
        dialed.push(host)
        const { client, server: upstreamEnd } = createLoopbackPair()
        void (handlers.get(host) ?? refuseTunnel(502))(upstreamEnd).catch(() => {})
        return client
      }
    })

    // 连接 1 走 proxyA
    const tunnel1 = await openTunnel(server)
    tunnel1.browserSocket.write('PING1')
    const echo1 = await tunnel1.browser.readUntil('PING1')
    expect(echo1.toString()).toBe('A:PING1')

    // 切换到 proxyB（热切换：不关闭已有连接）
    writeRoute(state, instanceId, proxyB, -1)

    // 已建立连接仍走 A
    tunnel1.browserSocket.write('STILL')
    const echoStill = await tunnel1.browser.readUntil('STILL')
    expect(echoStill.toString()).toBe('A:STILL')

    // 新连接走 B
    const tunnel2 = await openTunnel(server)
    tunnel2.browserSocket.write('PING2')
    const echo2 = await tunnel2.browser.readUntil('PING2')
    expect(echo2.toString()).toBe('B:PING2')

    expect(dialed).toEqual(['proxyA.test', 'proxyB.test'])
    // duplexPair destroy 不跨端传播：关闭须销毁引擎侧 socket
    tunnel1.engineSocket.destroy()
    tunnel2.engineSocket.destroy()
  }, 10000)

  it('parseCandidates 解析候选列表', () => {
    expect(parseCandidates(null)).toEqual([])
    expect(parseCandidates('not-json')).toEqual([])
    expect(parseCandidates('{"a":1}')).toEqual([])
    expect(parseCandidates('["a","b","a"]')).toEqual(['a', 'b'])
  })
})

/* ------------------------------------------------------------------ */
/* 引擎转发                                                            */
/* ------------------------------------------------------------------ */

describe('本地代理引擎（内存流）', () => {
  it('CONNECT 隧道经上游转发 + 流量计数 + 会话落库', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const proxyA = insertProxy(db, 'proxyA.test', 3128)
    bindRoute(db, instanceId, proxyA)
    const server = createServer(state, instanceId, {
      upstreamTcpConnect: async () => {
        const { client, server: upstreamEnd } = createLoopbackPair()
        void echoTunnel('')(upstreamEnd).catch(() => {})
        return client
      }
    })

    const { browser, browserSocket, engineSocket } = await openTunnel(server)
    browserSocket.write('HELLO')
    const echoed = await browser.readUntil('HELLO')
    expect(echoed.toString()).toBe('HELLO')
    // duplexPair destroy 不跨端传播：关闭须销毁引擎侧 socket
    engineSocket.destroy()

    await waitFor(() => server.status().total_connections === 1 && server.status().connections === 0)
    expect(server.status().bytes_up).toBeGreaterThanOrEqual(5)
    expect(server.status().bytes_down).toBeGreaterThanOrEqual(5)

    await waitFor(() => {
      const session = db
        .prepare('SELECT * FROM proxy_sessions WHERE instance_id = ?')
        .get(instanceId) as { status: string; bytes_up: number; bytes_down: number } | undefined
      return session !== undefined && session.status !== 'active' && session.bytes_up >= 5
    })
    const traffic = db
      .prepare('SELECT * FROM traffic_statistics WHERE instance_id = ?')
      .all(instanceId) as unknown as Array<{ bytes_up: number; bytes_down: number; connections: number }>
    expect(traffic.length).toBe(1)
    expect(traffic[0].connections).toBe(1)
  }, 10000)

  it('普通 HTTP absolute-form：重写为 origin-form 并剥离 hop-by-hop 头', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const proxyA = insertProxy(db, 'proxyA.test', 3128)
    bindRoute(db, instanceId, proxyA)

    let upstreamGot = ''
    const server = createServer(state, instanceId, {
      upstreamTcpConnect: async () => {
        const { client, server: upstreamEnd } = createLoopbackPair()
        void (async (up: net.Socket) => {
          const r = makeStreamReader(up)
          await r.readUntil('\r\n\r\n')
          up.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          up.on('data', (d: Buffer) => {
            upstreamGot += d.toString('latin1')
            up.write(d)
          })
        })(upstreamEnd).catch(() => {})
        return client
      }
    })

    const { client, server: browserEnd } = createLoopbackPair()
    server.handleClient(client)
    const browser = makeStreamReader(browserEnd)
    browserEnd.write(
      'GET http://target.test/path?q=1 HTTP/1.1\r\nHost: target.test\r\nProxy-Connection: keep-alive\r\nProxy-Authorization: Basic eDp5\r\nUser-Agent: test\r\n\r\n'
    )
    const response = await browser.readUntil('User-Agent: test')
    const text = response.toString('latin1')
    // 普通 HTTP 不经 CONNECT 回包，浏览器直接收到上游响应（此处为回显的重写请求）
    expect(text).toContain('GET /path?q=1 HTTP/1.1')
    // 上游收到的是 origin-form 重写请求
    expect(upstreamGot).toContain('GET /path?q=1 HTTP/1.1')
    expect(upstreamGot).toContain('Host: target.test')
    expect(upstreamGot).not.toContain('Proxy-Connection')
    expect(upstreamGot).not.toContain('http://target.test')
    void text
    browserEnd.destroy()
  }, 10000)

  it('require_proxy=true 且无可用代理 → 阻断并记录事件（不静默直连）', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db) // require_proxy=1
    bindRoute(db, instanceId, 'missing-proxy-id')
    const server = createServer(state, instanceId)

    const { client, server: browserEnd } = createLoopbackPair()
    server.handleClient(client)
    const browser = makeStreamReader(browserEnd)
    browserEnd.write('CONNECT target.test:80 HTTP/1.1\r\n\r\n')
    const response = await browser.readUntil('\r\n\r\n')
    expect(response.toString('latin1')).toContain('503')
    browserEnd.end()

    await waitFor(() => {
      const rows = db
        .prepare(`SELECT * FROM network_events WHERE event_type = 'connection_blocked'`)
        .all() as unknown as Array<{ message: string }>
      return rows.length === 1 && rows[0].message.includes('强制代理')
    })
  }, 10000)

  it('direct 模式（require_proxy=false）→ 注入的直连拨号器生效', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db, { requireProxy: false })
    bindRoute(db, instanceId, null) // mode direct
    const dialed: string[] = []
    const server = createServer(state, instanceId, {
      dialDirect: async (host, port) => {
        dialed.push(`${host}:${port}`)
        const { client, server: targetEnd } = createLoopbackPair()
        targetEnd.on('data', (d: Buffer) => targetEnd.write(d))
        return client
      }
    })

    const { browser, browserSocket, engineSocket } = await openTunnel(server)
    browserSocket.write('DIRECT-PING')
    const echoed = await browser.readUntil('DIRECT-PING')
    expect(echoed.toString()).toBe('DIRECT-PING')
    expect(dialed).toEqual(['target.test:80'])
    engineSocket.destroy()
  }, 10000)

  it('故障转移：主代理拒连 → 按实例候选切换到存活候选', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const proxyA = insertProxy(db, 'proxyA.test', 3128)
    const proxyB = insertProxy(db, 'proxyB.test', 3128)
    bindRoute(db, instanceId, proxyA, { autoFailover: true, candidates: [proxyB] })

    const handlers = new Map<string, (s: net.Socket) => Promise<void>>([
      ['proxyA.test', refuseTunnel(502)],
      ['proxyB.test', echoTunnel('B:')]
    ])
    const dialed: string[] = []
    const server = createServer(state, instanceId, {
      upstreamTcpConnect: async (host) => {
        dialed.push(host)
        const { client, server: upstreamEnd } = createLoopbackPair()
        void (handlers.get(host) ?? refuseTunnel(502))(upstreamEnd).catch(() => {})
        return client
      }
    })

    const { browser, browserSocket, engineSocket } = await openTunnel(server)
    browserSocket.write('FAILOVER')
    const echoed = await browser.readUntil('FAILOVER')
    expect(echoed.toString()).toBe('B:FAILOVER')
    expect(dialed).toEqual(['proxyA.test', 'proxyB.test'])

    await waitFor(() => {
      const rows = db
        .prepare(`SELECT * FROM network_events WHERE event_type = 'failover_applied'`)
        .all() as unknown as unknown[]
      return rows.length === 1
    })
    engineSocket.destroy()
  }, 10000)

  it('故障转移只循环可用代理：跳过失效/未检测候选', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const proxyA = insertProxy(db, 'proxyA.test', 3128)
    const dead = insertProxy(db, 'dead.test', 3128, 'dead')
    const unknown = insertProxy(db, 'unknown.test', 3128, 'unknown')
    const alive = insertProxy(db, 'alive.test', 3128, 'alive')
    bindRoute(db, instanceId, proxyA, {
      autoFailover: true,
      candidates: [dead, unknown, alive]
    })

    const handlers = new Map<string, (s: net.Socket) => Promise<void>>([
      ['proxyA.test', refuseTunnel(502)],
      ['alive.test', echoTunnel('ALIVE:')]
    ])
    const dialed: string[] = []
    const server = createServer(state, instanceId, {
      upstreamTcpConnect: async (host) => {
        dialed.push(host)
        const { client, server: upstreamEnd } = createLoopbackPair()
        void (handlers.get(host) ?? refuseTunnel(502))(upstreamEnd).catch(() => {})
        return client
      }
    })

    const { browser, browserSocket, engineSocket } = await openTunnel(server)
    browserSocket.write('PING')
    const echoed = await browser.readUntil('PING')
    expect(echoed.toString()).toBe('ALIVE:PING')
    expect(dialed).toEqual(['proxyA.test', 'alive.test'])
    engineSocket.destroy()
  }, 10000)

  it('故障转移候选全部失败 → 阻断（不回退直连）', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const proxyA = insertProxy(db, 'proxyA.test', 3128)
    bindRoute(db, instanceId, proxyA, { autoFailover: true, candidates: ['missing-candidate'] })
    const server = createServer(state, instanceId, {
      upstreamTcpConnect: async () => {
        const { client, server: upstreamEnd } = createLoopbackPair()
        void refuseTunnel(502)(upstreamEnd).catch(() => {})
        return client
      }
    })

    const { client, server: browserEnd } = createLoopbackPair()
    server.handleClient(client)
    const browser = makeStreamReader(browserEnd)
    browserEnd.write('CONNECT target.test:80 HTTP/1.1\r\n\r\n')
    const response = await browser.readUntil('\r\n\r\n')
    expect(response.toString('latin1')).toContain('502')
    browserEnd.end()
  }, 10000)

  it('每实例并发上限：超限连接收到 503', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const proxyA = insertProxy(db, 'proxyA.test', 3128)
    bindRoute(db, instanceId, proxyA)
    const server = createServer(state, instanceId, {
      limits: { maxConnectionsPerInstance: 1 },
      upstreamTcpConnect: async () => {
        const { client, server: upstreamEnd } = createLoopbackPair()
        void echoTunnel('')(upstreamEnd).catch(() => {})
        return client
      }
    })

    const first = await openTunnel(server)
    // 第二条连接被拒绝
    const { client, server: browserEnd } = createLoopbackPair()
    server.handleClient(client)
    const secondBrowser = makeStreamReader(browserEnd)
    browserEnd.write('CONNECT target.test:80 HTTP/1.1\r\n\r\n')
    const response = await secondBrowser.readUntil('\r\n\r\n')
    expect(response.toString('latin1')).toContain('503')
    browserEnd.end()

    expect(server.status().connections).toBe(1)
    first.engineSocket.destroy()
  }, 10000)

  it('请求头超限 → 431', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const server = createServer(state, instanceId, { limits: { headerMaxBytes: 1024 } })

    const { client, server: browserEnd } = createLoopbackPair()
    server.handleClient(client)
    const browser = makeStreamReader(browserEnd)
    browserEnd.write('X'.repeat(2048))
    const response = await browser.readUntil('\r\n\r\n')
    expect(response.toString('latin1')).toContain('431')
    browserEnd.end()
  }, 10000)

  it('垃圾请求 → 400', async () => {
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const server = createServer(state, instanceId)

    const { client, server: browserEnd } = createLoopbackPair()
    server.handleClient(client)
    const browser = makeStreamReader(browserEnd)
    browserEnd.write('NOT-HTTP\r\n\r\n')
    const response = await browser.readUntil('\r\n\r\n')
    expect(response.toString('latin1')).toContain('400')
    browserEnd.end()
  }, 10000)
})

describe('多实例管理器', () => {
  it('单例重置与状态', () => {
    resetLocalProxyManagerForTest()
    const { state, db } = buildState()
    const instanceId = insertInstance(db)
    const server = createServer(state, instanceId)
    expect(server.status().running).toBe(true)
    expect(server.status().instance_id).toBe(instanceId)
    expect(server.connections()).toEqual([])
  })
})
