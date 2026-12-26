/**
 * TASK 03 测试：协议握手层 + 检测编排器 + proxy_test / proxy_batch_test 命令。
 *
 * 本机安全策略会 RST vitest worker 内的真实 loopback socket（独立 node 进程不受影响），
 * 因此单测全部使用内存 loopback 管道对（PassThrough pair）+ 可注入 tcpConnect：
 * 协议字节流逐字节走真实握手代码，不碰真实 socket。
 * 真实 socket 的端到端验证在 scripts/e2e-t03.mjs（node 直跑 + CDP）。
 */
import * as net from 'node:net'
import { duplexPair } from 'node:stream'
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
  registerProxyTestCommands,
  setProxyCheckConnectFactoryForTest
} from '../electron/ipc/commands/proxytest'
import { initializeDatabase } from '../electron/database/migrations'
import { InMemoryCredentialStore } from '../electron/security/credentials'
import { checkProxy } from '../electron/proxies/checker/checker'
import type { UpstreamEndpoint } from '../electron/proxies/checker/handshake'

const SILENT = new Logger({ sink: { write: () => {} } })
const FAKE_EXIT_IP = '198.51.100.9'
/** 端点用 IP 而非域名：SOCKS4 的 target 需要本地解析为 IPv4，用域名会做真实 DNS 查询 */
const ECHO_ENDPOINT = 'http://127.0.0.1/ip'

/* ------------------------------------------------------------------ */
/* 内存 loopback 基础设施                                               */
/* ------------------------------------------------------------------ */

/** 双向管道对：client 端给握手代码用，server 端给 fake 上游用。
 *  注意：不能用两个 PassThrough 互相 pipe —— 单条写入会在环里无限 ping-pong 打满事件循环。
 *  duplexPair（Node ≥22.6）写入一端、另一端可读，无回环。 */
function createLoopbackPair(): { client: net.Socket; server: net.Socket } {
  const [client, server] = duplexPair()
  return { client: client as unknown as net.Socket, server: server as unknown as net.Socket }
}

/** fake 上游侧的有缓冲读取器。 */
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

/** 目标请求统一回固定出口 IP（模拟回显端点）。 */
function respondExitIp(stream: net.Socket): void {
  stream.write(
    'HTTP/1.1 200 OK\r\n' +
      'Content-Type: text/plain\r\n' +
      `Content-Length: ${FAKE_EXIT_IP.length}\r\n` +
      'Connection: close\r\n' +
      '\r\n' +
      FAKE_EXIT_IP
  )
  stream.end()
}

interface FakeUpstreamOptions {
  requireAuth?: boolean | { username: string; password: string }
  refuse?: number // HTTP CONNECT 回这个状态码
  garbage?: boolean
  silent?: boolean
  /** 隧道建立后，对网站 GET 请求返回的原始 HTTP 响应（默认返回出口 IP）。 */
  websiteResponse?: string
  /** 隧道建立后不回网站响应（测网站请求超时）。 */
  websiteSilent?: boolean
  socks4Reply?: number
  socks5Rep?: number
  socks5BadVersion?: boolean
  socks5RejectMethods?: boolean
  socks5AuthAlwaysFail?: boolean
}

/** HTTP/HTTPS CONNECT fake。 */
function httpFake(options: FakeUpstreamOptions = {}): (server: net.Socket) => Promise<void> {
  return async (server) => {
    const r = makeStreamReader(server)
    const head = await r.readUntil('\r\n\r\n')
    if (options.silent) return // 永不回包（测超时）
    if (options.garbage) {
      server.write('NOT-HTTP 999 garbage\r\n\r\n')
      return
    }
    if (options.requireAuth && typeof options.requireAuth === 'object') {
      const expected = Buffer.from(
        `${options.requireAuth.username}:${options.requireAuth.password}`
      ).toString('base64')
      if (!head.includes(`Proxy-Authorization: Basic ${expected}`)) {
        server.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
        return
      }
    }
    if (options.refuse) {
      server.write(`HTTP/1.1 ${options.refuse} Refused\r\n\r\n`)
      return
    }
    server.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    await r.readUntil('\r\n\r\n') // 隧道内 GET
    if (options.websiteSilent) return
    if (options.websiteResponse !== undefined) {
      server.write(options.websiteResponse)
      server.end()
      return
    }
    respondExitIp(server)
  }
}

/** SOCKS4 / SOCKS4a fake。 */
function socks4Fake(options: FakeUpstreamOptions = {}): (server: net.Socket) => Promise<void> {
  return async (server) => {
    const r = makeStreamReader(server)
    const head = await r.readExact(8)
    await r.readUntil('\x00') // userid
    const isDomainExt = head[4] === 0 && head[5] === 0 && head[6] === 0 && head[7] === 1
    if (isDomainExt) await r.readUntil('\x00') // 4a 域名段
    const replyCode = options.socks4Reply ?? 0x90
    const reply = Buffer.alloc(8)
    reply[0] = 0x00
    reply[1] = replyCode
    reply[2] = head[2]
    reply[3] = head[3]
    reply[7] = 1
    server.write(reply)
    if (replyCode !== 0x90) return
    await r.readUntil('\r\n\r\n') // 出口 IP GET
    respondExitIp(server)
  }
}

/** SOCKS5 fake（方法协商 / RFC1929 / CONNECT / 隧道 GET）。 */
function socks5Fake(options: FakeUpstreamOptions = {}): (server: net.Socket) => Promise<void> {
  return async (server) => {
    const r = makeStreamReader(server)
    const greeting = await r.readExact(2)
    const methods = await r.readExact(greeting[1])
    if (options.socks5BadVersion) {
      server.write(Buffer.from([0x04, 0x00]))
      return
    }
    if (options.socks5RejectMethods) {
      server.write(Buffer.from([0x05, 0xff]))
      return
    }
    const offeredAuth = methods.includes(0x02)
    if (options.requireAuth && offeredAuth) {
      server.write(Buffer.from([0x05, 0x02]))
      const ver = (await r.readExact(1))[0] // RFC1929 版本字节 0x01
      const ulen = (await r.readExact(1))[0]
      const user = (await r.readExact(ulen)).toString('utf8')
      const plen = (await r.readExact(1))[0]
      const pass = (await r.readExact(plen)).toString('utf8')
      const ok = ver === 0x01 && !options.socks5AuthAlwaysFail && user === 'u5' && pass === 'p5'
      server.write(Buffer.from([0x01, ok ? 0x00 : 0x01]))
      if (!ok) return
    } else if (options.requireAuth) {
      server.write(Buffer.from([0x05, 0xff]))
      return
    } else {
      server.write(Buffer.from([0x05, 0x00]))
    }
    const head = await r.readExact(4)
    const atyp = head[3]
    let addrLen = 0
    if (atyp === 0x01) addrLen = 4
    else if (atyp === 0x04) addrLen = 16
    else if (atyp === 0x03) addrLen = (await r.readExact(1))[0]
    if (addrLen > 0) await r.readExact(addrLen)
    await r.readExact(2) // port
    if (options.socks5Rep) {
      server.write(Buffer.from([0x05, options.socks5Rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
      return
    }
    server.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 10, 0, 0, 1, 0, 0]))
    await r.readUntil('\r\n\r\n') // 出口 IP GET
    respondExitIp(server)
  }
}

async function checkWithFake(
  endpoint: UpstreamEndpoint,
  handler: (server: net.Socket) => Promise<void>,
  extra: { detectExitIp?: boolean; timeoutMs?: number; verifyUrl?: string; verifyKeyword?: string } = {}
): Promise<ReturnType<typeof checkProxy>> {
  const { client, server } = createLoopbackPair()
  void handler(server).catch(() => {})
  return checkProxy('test-id', endpoint, {
    exitIpEndpoint: ECHO_ENDPOINT,
    timeoutMs: extra.timeoutMs ?? 2000,
    detectExitIp: extra.detectExitIp ?? true,
    ...(extra.verifyUrl ? { verifyUrl: extra.verifyUrl } : {}),
    ...(extra.verifyKeyword ? { verifyKeyword: extra.verifyKeyword } : {}),
    handshakeOptions: { tcpConnect: async () => client }
  })
}

function endpointOf(
  protocol: UpstreamEndpoint['protocol'],
  credentials?: { username: string; password: string }
): UpstreamEndpoint {
  return {
    protocol,
    host: 'fake.test',
    port: 1,
    username: credentials?.username ?? null,
    password: credentials?.password ?? null
  }
}

/* ------------------------------------------------------------------ */
/* 协议握手与错误分类                                                   */
/* ------------------------------------------------------------------ */

describe('协议握手层（内存 loopback 字节级）', () => {
  it('HTTP 代理：CONNECT 成功 + 出口 IP 来自真实请求', async () => {
    const result = await checkWithFake(endpointOf('http'), httpFake())
    expect(result.status).toBe('alive')
    expect(result.exitIp).toBe(FAKE_EXIT_IP)
    expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    expect(result.targetRttMs).toBeGreaterThanOrEqual(0)
    expect(result.errorCode).toBeNull()
    expect(result.exitIpEndpoint).toBe(ECHO_ENDPOINT)
  }, 10000)

  it('HTTP 代理 407 → AUTH_FAILED；502 → UPSTREAM_UNREACHABLE；垃圾回包 → INVALID_PROXY_CONFIG', async () => {
    const r407 = await checkWithFake(endpointOf('http'), httpFake({ requireAuth: { username: 'u', password: 'p' } }))
    expect(r407.status).toBe('dead')
    expect(r407.errorCode).toBe('AUTH_FAILED')

    const r502 = await checkWithFake(endpointOf('http'), httpFake({ refuse: 502 }))
    expect(r502.errorCode).toBe('UPSTREAM_UNREACHABLE')

    const r403 = await checkWithFake(endpointOf('http'), httpFake({ refuse: 403 }))
    expect(r403.errorCode).toBe('INVALID_PROXY_CONFIG')

    const rGarbage = await checkWithFake(endpointOf('http'), httpFake({ garbage: true }))
    expect(rGarbage.errorCode).toBe('INVALID_PROXY_CONFIG')
  }, 10000)

  it('HTTP 代理带正确凭据 → alive（Proxy-Authorization 已发送）', async () => {
    const result = await checkWithFake(
      endpointOf('http', { username: 'u1', password: 'p1' }),
      httpFake({ requireAuth: { username: 'u1', password: 'p1' } })
    )
    expect(result.status).toBe('alive')
    expect(result.exitIp).toBe(FAKE_EXIT_IP)
  }, 10000)

  it('HTTP 代理静默 → UPSTREAM_TIMEOUT', async () => {
    const result = await checkWithFake(endpointOf('http'), httpFake({ silent: true }), { timeoutMs: 300 })
    expect(result.status).toBe('dead')
    expect(result.errorCode).toBe('UPSTREAM_TIMEOUT')
  }, 10000)

  it('HTTPS 代理（TLS 升级路径）→ alive + 出口 IP', async () => {
    const { client, server } = createLoopbackPair()
    void httpFake()(server).catch(() => {})
    const result = await checkProxy('id-https', endpointOf('https'), {
      exitIpEndpoint: ECHO_ENDPOINT,
      timeoutMs: 2000,
      handshakeOptions: {
        tcpConnect: async () => client,
        // 内存流无法做真实 TLS：注入直通升级器，验证 https 分支的握手逻辑
        tlsUpgrade: async (socket) => socket as unknown as import('node:tls').TLSSocket
      }
    })
    expect(result.status).toBe('alive')
    expect(result.exitIp).toBe(FAKE_EXIT_IP)
  }, 10000)

  it('SOCKS4 → alive；0x91 → UPSTREAM_UNREACHABLE；0x92 → AUTH_FAILED', async () => {
    const ok = await checkWithFake(endpointOf('socks4'), socks4Fake())
    expect(ok.status).toBe('alive')
    expect(ok.exitIp).toBe(FAKE_EXIT_IP)

    const rej = await checkWithFake(endpointOf('socks4'), socks4Fake({ socks4Reply: 0x91 }))
    expect(rej.errorCode).toBe('UPSTREAM_UNREACHABLE')

    const auth = await checkWithFake(endpointOf('socks4'), socks4Fake({ socks4Reply: 0x92 }))
    expect(auth.errorCode).toBe('AUTH_FAILED')
  }, 10000)

  it('SOCKS4a（域名扩展 0.0.0.x 占位 + 域名段）→ alive', async () => {
    const result = await checkWithFake(endpointOf('socks4a'), socks4Fake())
    expect(result.status).toBe('alive')
    expect(result.exitIp).toBe(FAKE_EXIT_IP)
  }, 10000)

  it('SOCKS5：匿名 → alive；认证成功 → alive；密码错 → AUTH_FAILED', async () => {
    const anon = await checkWithFake(endpointOf('socks5'), socks5Fake())
    expect(anon.status).toBe('alive')
    expect(anon.exitIp).toBe(FAKE_EXIT_IP)

    const authed = await checkWithFake(
      endpointOf('socks5', { username: 'u5', password: 'p5' }),
      socks5Fake({ requireAuth: true })
    )
    expect(authed.status).toBe('alive')
    expect(authed.exitIp).toBe(FAKE_EXIT_IP)

    const bad = await checkWithFake(
      endpointOf('socks5', { username: 'u5', password: 'wrong' }),
      socks5Fake({ requireAuth: true, socks5AuthAlwaysFail: true })
    )
    expect(bad.status).toBe('dead')
    expect(bad.errorCode).toBe('AUTH_FAILED')
  }, 10000)

  it('SOCKS5：需认证但无凭据 → AUTH_FAILED；REP 0x05/0x01 → UPSTREAM_UNREACHABLE；0x07 → INVALID_PROXY_CONFIG；坏版本 → INVALID_PROXY_CONFIG', async () => {
    const noCred = await checkWithFake(endpointOf('socks5'), socks5Fake({ requireAuth: true, socks5RejectMethods: true }))
    expect(noCred.errorCode).toBe('AUTH_FAILED')

    const unreach = await checkWithFake(endpointOf('socks5'), socks5Fake({ socks5Rep: 0x05 }))
    expect(unreach.errorCode).toBe('UPSTREAM_UNREACHABLE')

    const generalFail = await checkWithFake(endpointOf('socks5'), socks5Fake({ socks5Rep: 0x01 }))
    expect(generalFail.errorCode).toBe('UPSTREAM_UNREACHABLE')

    const notAllowed = await checkWithFake(endpointOf('socks5'), socks5Fake({ socks5Rep: 0x07 }))
    expect(notAllowed.errorCode).toBe('INVALID_PROXY_CONFIG')

    const badVer = await checkWithFake(endpointOf('socks5'), socks5Fake({ socks5BadVersion: true }))
    expect(badVer.errorCode).toBe('INVALID_PROXY_CONFIG')
  }, 10000)

  it('拒连 → UPSTREAM_UNREACHABLE；detect_exit_ip=false 仅握手（不发出 GET）', async () => {
    const refused = await checkProxy('id-dead', endpointOf('http'), {
      exitIpEndpoint: ECHO_ENDPOINT,
      timeoutMs: 2000,
      handshakeOptions: {
        tcpConnect: async () => {
          throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })
        }
      }
    })
    expect(refused.status).toBe('dead')
    expect(refused.errorCode).toBe('UPSTREAM_UNREACHABLE')

    let gotGet = false
    const handshakeOnly = await checkWithFake(
      endpointOf('socks5'),
      async (server) => {
        const r = makeStreamReader(server)
        await r.readExact(2)
        await r.readExact(1)
        server.write(Buffer.from([0x05, 0x00]))
        await r.readExact(4) // CONNECT head
        await r.readExact(4) // IPv4
        await r.readExact(2)
        server.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 10, 0, 0, 1, 0, 0]))
        // 等一段时间看是否有多余流量（GET）
        await new Promise((resolve) => setTimeout(resolve, 150))
        const rest = await r.readUntil('\x01mark-impossible\x00').catch(() => Buffer.alloc(0))
        if (rest.includes('GET ')) gotGet = true
        server.end()
      },
      { detectExitIp: false }
    )
    expect(handshakeOnly.status).toBe('alive')
    expect(handshakeOnly.exitIp).toBeNull()
    expect(handshakeOnly.exitIpEndpoint).toBeNull()
    expect(handshakeOnly.targetRttMs).toBeNull()
    expect(gotGet).toBe(false)
  }, 10000)

  it('出口 IP 端点返回非 IP → alive 但 exit_ip 为空并标注错误', async () => {
    const { client, server } = createLoopbackPair()
    void (async () => {
      const r = makeStreamReader(server)
      await r.readUntil('\r\n\r\n')
      server.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      await r.readUntil('\r\n\r\n')
      server.write('HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello')
      server.end()
    })().catch(() => {})
    const result = await checkProxy('id-badip', endpointOf('http'), {
      exitIpEndpoint: ECHO_ENDPOINT,
      timeoutMs: 2000,
      handshakeOptions: { tcpConnect: async () => client }
    })
    expect(result.status).toBe('alive')
    expect(result.exitIp).toBeNull()
    expect(result.errorCode).toBe('INVALID_PROXY_CONFIG')
    expect(result.errorMessage).toContain('出口 IP')
  }, 10000)
})

describe('检测网站地址校验（verifyUrl）', () => {
  const WEBSITE = 'http://www.baidu.com/'

  it('网站返回 HTTP 200 → alive，记录真实状态码与完整往返耗时', async () => {
    const result = await checkWithFake(
      endpointOf('http'),
      httpFake({
        websiteResponse: 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'
      }),
      { verifyUrl: WEBSITE }
    )
    expect(result.status).toBe('alive')
    expect(result.verifyUrl).toBe(WEBSITE)
    expect(result.verifyStatusCode).toBe(200)
    expect(result.targetRttMs).toBeGreaterThanOrEqual(0)
    expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    expect(result.exitIp).toBeNull()
    expect(result.exitIpEndpoint).toBeNull()
    expect(result.errorCode).toBeNull()
  }, 10000)

  it('握手成功但网站返回 403 / 500 → dead，不标注可用', async () => {
    for (const code of [403, 500]) {
      const result = await checkWithFake(
        endpointOf('http'),
        httpFake({
          websiteResponse: `HTTP/1.1 ${code} Denied\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`
        }),
        { verifyUrl: WEBSITE }
      )
      expect(result.status).toBe('dead')
      expect(result.verifyStatusCode).toBe(code)
      expect(result.errorCode).toBe('UPSTREAM_UNREACHABLE')
      expect(result.errorMessage).toContain('检测网站访问失败')
      expect(result.latencyMs).toBeNull()
    }
  }, 10000)

  it('握手成功但网站无响应 → dead + UPSTREAM_TIMEOUT', async () => {
    const result = await checkWithFake(endpointOf('http'), httpFake({ websiteSilent: true }), {
      verifyUrl: WEBSITE,
      timeoutMs: 300
    })
    expect(result.status).toBe('dead')
    expect(result.errorCode).toBe('UPSTREAM_TIMEOUT')
    expect(result.errorMessage).toContain('检测网站访问失败')
  }, 10000)

  it('非法检测网站地址 → dead + INVALID_ARGUMENT', async () => {
    const result = await checkWithFake(endpointOf('http'), httpFake(), { verifyUrl: 'ftp://example.com/' })
    expect(result.status).toBe('dead')
    expect(result.errorCode).toBe('INVALID_ARGUMENT')
  }, 10000)

  it('检测网站即出口 IP 端点时顺带提取真实出口 IP', async () => {
    const result = await checkWithFake(endpointOf('http'), httpFake(), { verifyUrl: ECHO_ENDPOINT })
    expect(result.status).toBe('alive')
    expect(result.exitIp).toBe(FAKE_EXIT_IP)
    expect(result.exitIpEndpoint).toBe(ECHO_ENDPOINT)
  }, 10000)

  it('预期关键字匹配 → alive；代理伪造 HTTP 200 但不含关键字 → dead', async () => {
    const ok = await checkWithFake(
      endpointOf('http'),
      httpFake({
        websiteResponse:
          'HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\n\r\n<html><title>百度一下</title></html>'
      }),
      { verifyUrl: WEBSITE, verifyKeyword: '百度' }
    )
    expect(ok.status).toBe('alive')
    expect(ok.verifyStatusCode).toBe(200)

    const fake = await checkWithFake(
      endpointOf('http'),
      httpFake({
        websiteResponse:
          'HTTP/1.1 200 OK\r\nContent-Length: 81\r\nConnection: close\r\n\r\n<html><head><title>Teltonika Networks - v1827</title></head><body></body></html>'
      }),
      { verifyUrl: WEBSITE, verifyKeyword: '百度' }
    )
    expect(fake.status).toBe('dead')
    expect(fake.verifyStatusCode).toBe(200)
    expect(fake.errorCode).toBe('UPSTREAM_UNREACHABLE')
    expect(fake.errorMessage).toContain('预期关键字')
  }, 10000)
})

/* ------------------------------------------------------------------ */
/* 命令层集成（真实 SQLite + InMemory 凭据库 + fake 建连工厂）           */
/* ------------------------------------------------------------------ */

function buildContext() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pm-check-test-'))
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
  return { state, registry, db: handle.db, dataDir }
}

async function dispatch<T>(
  registry: CommandRegistry,
  command: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  const result = await registry.dispatch(command, args)
  if (!result.ok) {
    const error = new Error(`${result.error.code}: ${result.error.message}`)
    error.name = result.error.code
    throw error
  }
  return result.data as T
}

describe('proxy_test / proxy_batch_test 命令', () => {
  let ctx: ReturnType<typeof buildContext>
  let aliveHttpPort: number
  let aliveSocks5Port: number
  let authedPort: number
  let websiteFailPort: number
  let fake200Port: number
  const deadPort = 9998 // 不注册 handler → 拒连分类

  beforeAll(async () => {
    ctx = buildContext()
    // 按端口注册 fake handler；测试钩子工厂据此分流
    aliveHttpPort = 20001
    aliveSocks5Port = 20002
    authedPort = 20003
    websiteFailPort = 20004
    fake200Port = 20005
    const handlers = new Map<number, (server: net.Socket) => Promise<void>>([
      [aliveHttpPort, httpFake()],
      [aliveSocks5Port, socks5Fake()],
      [authedPort, socks5Fake({ requireAuth: true })],
      [
        websiteFailPort,
        httpFake({
          websiteResponse: 'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
        })
      ],
      [
        fake200Port,
        httpFake({
          websiteResponse:
            'HTTP/1.1 200 OK\r\nContent-Length: 81\r\nConnection: close\r\n\r\n<html><head><title>Teltonika Networks - v1827</title></head><body></body></html>'
        })
      ]
    ])
    setProxyCheckConnectFactoryForTest(async (_host: string, port: number) => {
      const handler = handlers.get(port)
      if (!handler) {
        throw Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${port}`), { code: 'ECONNREFUSED' })
      }
      const { client, server } = createLoopbackPair()
      void handler(server).catch(() => {})
      return client
    })

    await dispatch(ctx.registry, 'proxy_create', {
      input: { name: 'mock-http', protocol: 'http', host: '127.0.0.1', port: aliveHttpPort }
    })
    await dispatch(ctx.registry, 'proxy_create', {
      input: { name: 'mock-socks5', protocol: 'socks5', host: '127.0.0.1', port: aliveSocks5Port }
    })
    await dispatch(ctx.registry, 'proxy_create', {
      input: {
        name: 'mock-socks5-auth',
        protocol: 'socks5',
        host: '127.0.0.1',
        port: authedPort,
        username: 'u5',
        password: 'p5'
      }
    })
    await dispatch(ctx.registry, 'proxy_create', {
      input: { name: 'mock-http-website-503', protocol: 'http', host: '127.0.0.1', port: websiteFailPort }
    })
    await dispatch(ctx.registry, 'proxy_create', {
      input: { name: 'mock-http-fake-200', protocol: 'http', host: '127.0.0.1', port: fake200Port }
    })
    await dispatch(ctx.registry, 'proxy_create', {
      input: { name: 'dead', protocol: 'http', host: '127.0.0.1', port: deadPort }
    })
  })

  afterAll(() => {
    setProxyCheckConnectFactoryForTest(null)
    ctx.state.close()
  })

  it('proxy_test：alive 结果落库（3 行历史 + proxies 字段更新 + 凭据解密生效）', async () => {
    const { result } = await dispatch<{ result: { status: string; exitIp: string | null; latencyMs: number | null } }>(
      ctx.registry,
      'proxy_test',
      { proxy_id: proxyIdByName('mock-socks5-auth'), options: { timeout_ms: 3000 } }
    )
    expect(result.status).toBe('alive')
    expect(result.exitIp).toBe(FAKE_EXIT_IP)

    const row = ctx.db
      .prepare('SELECT status, latency_ms, exit_ip, last_checked_at FROM proxies WHERE id = ?')
      .get(proxyIdByName('mock-socks5-auth')) as {
      status: string
      latency_ms: number | null
      exit_ip: string | null
      last_checked_at: string | null
    }
    expect(row.status).toBe('alive')
    expect(row.exit_ip).toBe(FAKE_EXIT_IP)
    expect(row.latency_ms).not.toBeNull()
    expect(row.last_checked_at).not.toBeNull()

    const history = ctx.db
      .prepare('SELECT check_type, status, exit_ip FROM proxy_check_history WHERE proxy_id = ? ORDER BY rowid')
      .all(proxyIdByName('mock-socks5-auth')) as Array<{ check_type: string; status: string; exit_ip: string | null }>
    expect(history.map((h) => h.check_type)).toEqual(['protocol', 'latency', 'exit_ip'])
    expect(history[2].exit_ip).toBe(FAKE_EXIT_IP)
  }, 15000)

  it('proxy_test：dead 结果落库（1 行历史 + proxies 清空延迟/出口 IP）', async () => {
    const deadId = proxyIdByName('dead')
    const { result } = await dispatch<{ result: { status: string; errorCode: string | null } }>(
      ctx.registry,
      'proxy_test',
      { proxy_id: deadId, options: { timeout_ms: 2000 } }
    )
    expect(result.status).toBe('dead')
    expect(result.errorCode).toBe('UPSTREAM_UNREACHABLE')

    const row = ctx.db.prepare('SELECT status, latency_ms, exit_ip FROM proxies WHERE id = ?').get(deadId) as {
      status: string
      latency_ms: number | null
      exit_ip: string | null
    }
    expect(row.status).toBe('dead')
    expect(row.latency_ms).toBeNull()
    expect(row.exit_ip).toBeNull()

    const history = ctx.db
      .prepare('SELECT check_type, status, error_code FROM proxy_check_history WHERE proxy_id = ?')
      .all(deadId) as Array<{ check_type: string; status: string; error_code: string | null }>
    expect(history).toHaveLength(1)
    expect(history[0].check_type).toBe('protocol')
    expect(history[0].error_code).toBe('UPSTREAM_UNREACHABLE')
  }, 15000)

  it('proxy_test：代理不存在 → PROXY_NOT_FOUND；非法 options → INVALID_ARGUMENT', async () => {
    await expect(dispatch(ctx.registry, 'proxy_test', { proxy_id: 'nonexistent' })).rejects.toMatchObject({
      name: 'PROXY_NOT_FOUND'
    })
    await expect(
      dispatch(ctx.registry, 'proxy_test', { proxy_id: proxyIdByName('mock-http'), options: { timeout_ms: 10 } })
    ).rejects.toMatchObject({ name: 'INVALID_ARGUMENT' })
  })

  it('proxy_test：verify_url 网站访问成功 → alive 落库；网站 503 → dead 落库；非法 URL → INVALID_ARGUMENT', async () => {
    const ok = await dispatch<{ result: { status: string; verifyUrl: string | null; verifyStatusCode: number | null } }>(
      ctx.registry,
      'proxy_test',
      {
        proxy_id: proxyIdByName('mock-http'),
        options: { timeout_ms: 3000, verify_url: 'http://www.baidu.com/' }
      }
    )
    expect(ok.result.status).toBe('alive')
    expect(ok.result.verifyUrl).toBe('http://www.baidu.com/')
    expect(ok.result.verifyStatusCode).toBe(200)
    const okRow = ctx.db
      .prepare('SELECT status FROM proxies WHERE id = ?')
      .get(proxyIdByName('mock-http')) as { status: string }
    expect(okRow.status).toBe('alive')
    const okHistory = ctx.db
      .prepare('SELECT check_type FROM proxy_check_history WHERE proxy_id = ? ORDER BY rowid DESC LIMIT 2')
      .all(proxyIdByName('mock-http')) as Array<{ check_type: string }>
    expect(okHistory.map((h) => h.check_type)).toEqual(['protocol'])

    const failId = proxyIdByName('mock-http-website-503')
    const fail = await dispatch<{ result: { status: string; verifyStatusCode: number | null; errorCode: string | null } }>(
      ctx.registry,
      'proxy_test',
      { proxy_id: failId, options: { timeout_ms: 3000, verify_url: 'http://www.baidu.com/' } }
    )
    expect(fail.result.status).toBe('dead')
    expect(fail.result.verifyStatusCode).toBe(503)
    expect(fail.result.errorCode).toBe('UPSTREAM_UNREACHABLE')
    const failRow = ctx.db
      .prepare('SELECT status, latency_ms, exit_ip FROM proxies WHERE id = ?')
      .get(failId) as { status: string; latency_ms: number | null; exit_ip: string | null }
    expect(failRow).toEqual({ status: 'dead', latency_ms: null, exit_ip: null })

    await expect(
      dispatch(ctx.registry, 'proxy_test', {
        proxy_id: proxyIdByName('mock-http'),
        options: { verify_url: 'ftp://example.com/' }
      })
    ).rejects.toMatchObject({ name: 'INVALID_ARGUMENT' })

    const fake200 = await dispatch<{ result: { status: string; verifyStatusCode: number | null } }>(
      ctx.registry,
      'proxy_test',
      {
        proxy_id: proxyIdByName('mock-http-fake-200'),
        options: { timeout_ms: 3000, verify_url: 'http://www.baidu.com/', verify_keyword: '百度' }
      }
    )
    expect(fake200.result.status).toBe('dead')
    expect(fake200.result.verifyStatusCode).toBe(200)
  }, 15000)

  it('proxy_batch_test：并发批量（3 alive 1 dead），结果与汇总一致', async () => {
    const data = await dispatch<{
      results: Array<{ proxyId: string; status: string; exitIp: string | null }>
      summary: { total: number; alive: number; dead: number }
    }>(ctx.registry, 'proxy_batch_test', {
      ids: ['mock-http', 'dead', 'mock-socks5', 'mock-socks5-auth'].map((n) => proxyIdByName(n)),
      options: { timeout_ms: 3000 },
      concurrency: 2
    })
    expect(data.summary.total).toBe(4)
    expect(data.summary.alive).toBe(3)
    expect(data.summary.dead).toBe(1)
    const byId = new Map(data.results.map((r) => [r.proxyId, r]))
    expect(byId.get(proxyIdByName('mock-http'))?.status).toBe('alive')
    expect(byId.get(proxyIdByName('mock-socks5'))?.status).toBe('alive')
    expect(byId.get(proxyIdByName('mock-socks5-auth'))?.exitIp).toBe(FAKE_EXIT_IP)
    expect(byId.get(proxyIdByName('dead'))?.status).toBe('dead')
  }, 30000)

  it('proxy_batch_test：ids 含未知代理 → PROXY_NOT_FOUND；超上限 → INVALID_ARGUMENT', async () => {
    await expect(
      dispatch(ctx.registry, 'proxy_batch_test', { ids: [proxyIdByName('mock-http'), 'ghost-id'] })
    ).rejects.toMatchObject({ name: 'PROXY_NOT_FOUND' })
    await expect(
      dispatch(ctx.registry, 'proxy_batch_test', { ids: Array.from({ length: 501 }, () => 'x') })
    ).rejects.toMatchObject({ name: 'INVALID_ARGUMENT' })
  })

  it('错误信息不含凭据（脱敏）', async () => {
    const { result } = await dispatch<{ result: { errorMessage: string | null } }>(
      ctx.registry,
      'proxy_test',
      { proxy_id: proxyIdByName('mock-socks5-auth'), options: { timeout_ms: 3000 } }
    )
    expect(result.errorMessage === null || !result.errorMessage.includes('p5')).toBe(true)
  }, 15000)

  /** 按 name 查 proxy id（避免依赖 create 返回值跨用例传递）。 */
  function proxyIdByName(name: string): string {
    const row = ctx.db.prepare('SELECT id FROM proxies WHERE name = ?').get(name) as { id: string }
    return row.id
  }
})
