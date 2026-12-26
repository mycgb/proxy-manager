/**
 * 协议握手层（规格 TASK 03）。
 * 实现 HTTP / HTTPS / SOCKS4 / SOCKS4a / SOCKS5 上游真实握手与认证，
 * 成功返回可用于后续请求（出口 IP 检测）的 socket，失败抛出带分类的 HandshakeError。
 *
 * 错误分类（规格 §9.7）：
 * - AUTH_FAILED            认证失败 / 需要凭据（HTTP 407、SOCKS5 0xFF、RFC1929 状态非 0、SOCKS4 0x92/0x93）
 * - UPSTREAM_TIMEOUT       上游建连或握手阶段超时
 * - UPSTREAM_UNREACHABLE   上游拒连 / 不可达 / 代理无法连到目标（HTTP 5xx、SOCKS4 0x91、SOCKS5 0x03/0x04/0x05/0x01）
 * - INVALID_PROXY_CONFIG   协议包格式错误 / 不支持（坏回包、未知版本、SOCKS5 0x02/0x07/0x08）
 */
import * as net from 'node:net'
import * as tls from 'node:tls'
import { lookup as dnsLookup } from 'node:dns'
import { promisify } from 'node:util'
import type { ProxyProtocol } from '../model'

const lookupAsync = promisify(dnsLookup)

export const HANDSHAKE_ERROR_CLASSES = {
  AUTH_FAILED: 'AUTH_FAILED',
  UPSTREAM_TIMEOUT: 'UPSTREAM_TIMEOUT',
  UPSTREAM_UNREACHABLE: 'UPSTREAM_UNREACHABLE',
  INVALID_PROXY_CONFIG: 'INVALID_PROXY_CONFIG'
} as const

export type HandshakeErrorClass =
  (typeof HANDSHAKE_ERROR_CLASSES)[keyof typeof HANDSHAKE_ERROR_CLASSES]

export class HandshakeError extends Error {
  readonly classification: HandshakeErrorClass

  constructor(classification: HandshakeErrorClass, message: string) {
    super(message)
    this.name = 'HandshakeError'
    this.classification = classification
  }
}

/** 检测目标（代理要替我们连出去的地址）。 */
export interface HandshakeTarget {
  host: string
  port: number
}

/** 上游代理端点；凭据由调用方从密钥库解出后传入，本层绝不落日志。 */
export interface UpstreamEndpoint {
  protocol: ProxyProtocol
  host: string
  port: number
  username: string | null
  password: string | null
}

export interface HandshakeOptions {
  /** 单阶段（建连 / TLS / 握手 / 读取）超时毫秒，默认 10000。 */
  timeoutMs?: number
  /** TLS 证书校验。检测场景默认 false（上游代理常见自签证书）。 */
  tlsVerify?: boolean
  /** 可注入 TCP 连接器（测试用）。 */
  tcpConnect?: (host: string, port: number) => Promise<net.Socket>
  /** 可注入 TLS 升级器（测试用）。 */
  tlsUpgrade?: (socket: net.Socket, host: string) => Promise<tls.TLSSocket>
}

export interface HandshakeSuccess {
  /** 已通过上游连到目标的 socket（可能是 TLSSocket）。 */
  socket: net.Socket
  /** TCP 建连耗时。 */
  tcpConnectMs: number
  /** 代理握手耗时（TLS + 协议握手，从 TCP 建连完成到目标连通确认）。 */
  handshakeMs: number
  /** SOCKS5 回包 BND.ADDR（可能为 null，仅供参考，不是出口 IP）。 */
  boundAddress: string | null
}

/* ------------------------------------------------------------------ */
/* 基础设施                                                            */
/* ------------------------------------------------------------------ */

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new HandshakeError(HANDSHAKE_ERROR_CLASSES.UPSTREAM_TIMEOUT, `${label}超时（${ms}ms）`)),
      ms
    )
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/** 分类 TCP 建连错误。 */
export function classifyConnectError(error: unknown): HandshakeError {
  const code = (error as NodeJS.ErrnoException)?.code ?? ''
  if (code === 'ETIMEDOUT') {
    return new HandshakeError(HANDSHAKE_ERROR_CLASSES.UPSTREAM_TIMEOUT, '上游建连超时')
  }
  return new HandshakeError(
    HANDSHAKE_ERROR_CLASSES.UPSTREAM_UNREACHABLE,
    `上游不可达（${code || 'unknown error'}）`
  )
}

function defaultTcpConnect(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port })
    socket.once('connect', () => resolve(socket))
    socket.once('error', (error) => {
      socket.destroy()
      reject(classifyConnectError(error))
    })
  })
}

/** 在既有 socket 上做 TLS 升级（连 HTTPS 代理或 https 目标时使用）。 */
export function defaultTlsUpgrade(
  socket: net.Socket,
  host: string,
  tlsVerify: boolean
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect(
      { socket, servername: host, rejectUnauthorized: tlsVerify },
      () => resolve(tlsSocket)
    )
    tlsSocket.once('error', (error) => {
      const message = error instanceof Error ? error.message : String(error)
      if (/certificate|CERT|self-signed|verify/i.test(message)) {
        reject(
          new HandshakeError(
            HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
            `TLS 证书校验失败：${message}`
          )
        )
      } else {
        reject(new HandshakeError(HANDSHAKE_ERROR_CLASSES.UPSTREAM_UNREACHABLE, `TLS 握手失败：${message}`))
      }
    })
  })
}

/** 顺序读字节器：把 socket data 聚成缓冲，按需读取。 */
class ByteReader {
  private buffer = Buffer.alloc(0)
  private closed = false
  private failure: Error | null = null
  private readonly waiters: Array<{
    check: () => Buffer | null
    resolve: (value: Buffer) => void
    reject: (error: Error) => void
  }> = []

  constructor(socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this.drain()
    })
    socket.on('end', () => this.close(null))
    socket.on('close', () => this.close(null))
    socket.on('error', (error) => this.close(error))
  }

  private close(error: Error | null): void {
    this.closed = true
    if (error) this.failure = error
    this.drain()
  }

  private drain(): void {
    for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.waiters[i]
      const result = waiter.check()
      if (result !== null) {
        this.waiters.splice(i, 1)
        waiter.resolve(result)
      } else if (this.closed) {
        this.waiters.splice(i, 1)
        waiter.reject(
          this.failure ??
            new HandshakeError(
              HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
              '上游在握手期间关闭连接'
            )
        )
      }
    }
  }

  /** 精确读取 n 字节。 */
  readExact(n: number): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      this.waiters.push({
        check: () => {
          if (this.buffer.length >= n) {
            const out = this.buffer.subarray(0, n)
            this.buffer = this.buffer.subarray(n)
            return out
          }
          return null
        },
        resolve,
        reject
      })
      this.drain()
    })
  }

  /** 读到 HTTP 头结束（\r\n\r\n）为止。 */
  readUntilHeaderEnd(): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      this.waiters.push({
        check: () => {
          const idx = this.buffer.indexOf('\r\n\r\n')
          if (idx !== -1) {
            const out = this.buffer.subarray(0, idx + 4)
            this.buffer = this.buffer.subarray(idx + 4)
            return out
          }
          return null
        },
        resolve,
        reject
      })
      this.drain()
    })
  }

  /** 读到连接关闭（对端发送 Connection: close 响应后断开）。 */
  readAllUntilClose(): Promise<Buffer> {
    if (this.closed) return Promise.resolve(Buffer.from(this.buffer))
    return new Promise<Buffer>((resolve, reject) => {
      this.waiters.push({
        check: () => {
          if (this.closed) return Buffer.from(this.buffer)
          return null
        },
        resolve,
        reject
      })
      this.drain()
    })
  }
}

function basicAuthHeader(username: string, password: string | null): string {
  return `Basic ${Buffer.from(`${username}:${password ?? ''}`).toString('base64')}`
}

/* ------------------------------------------------------------------ */
/* HTTP / HTTPS CONNECT                                                */
/* ------------------------------------------------------------------ */

async function httpConnectHandshake(
  reader: ByteReader,
  socket: net.Socket,
  endpoint: UpstreamEndpoint,
  target: HandshakeTarget,
  timeoutMs: number
): Promise<void> {
  const lines = [
    `CONNECT ${target.host}:${target.port} HTTP/1.1`,
    `Host: ${target.host}:${target.port}`,
    'Proxy-Connection: keep-alive'
  ]
  if (endpoint.username !== null) {
    lines.push(`Proxy-Authorization: ${basicAuthHeader(endpoint.username, endpoint.password)}`)
  }
  socket.write(`${lines.join('\r\n')}\r\n\r\n`)

  const raw = await withTimeout(reader.readUntilHeaderEnd(), timeoutMs, 'HTTP 代理响应')
  const head = raw.toString('latin1')
  const match = /^HTTP\/1\.[01x] (\d{3})/.exec(head)
  if (!match) {
    throw new HandshakeError(
      HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
      '代理返回了非 HTTP 响应'
    )
  }
  const code = Number(match[1])
  if (code === 200) return
  if (code === 401 || code === 407) {
    throw new HandshakeError(
      HANDSHAKE_ERROR_CLASSES.AUTH_FAILED,
      `代理拒绝凭据或要求认证（HTTP ${code}）`
    )
  }
  if (code >= 500) {
    throw new HandshakeError(
      HANDSHAKE_ERROR_CLASSES.UPSTREAM_UNREACHABLE,
      `代理无法连到目标（HTTP ${code}）`
    )
  }
  throw new HandshakeError(
    HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
    `代理拒绝 CONNECT 请求（HTTP ${code}）`
  )
}

/* ------------------------------------------------------------------ */
/* SOCKS4 / SOCKS4a                                                    */
/* ------------------------------------------------------------------ */

function socks4ReplyMessage(code: number): string {
  switch (code) {
    case 0x91:
      return 'SOCKS4 请求被拒绝（0x91：代理侧连接目标失败）'
    case 0x92:
      return 'SOCKS4 请求被拒绝（0x92：ident 服务不允许，凭据/身份被拒）'
    case 0x93:
      return 'SOCKS4 请求被拒绝（0x93：ident 与用户 ID 不匹配）'
    default:
      return `SOCKS4 请求被拒绝（0x${code.toString(16)}）`
  }
}

async function socks4Handshake(
  reader: ByteReader,
  socket: net.Socket,
  endpoint: UpstreamEndpoint,
  target: HandshakeTarget,
  timeoutMs: number
): Promise<void> {
  const userId = Buffer.from(endpoint.username ?? '', 'utf8')
  let request: Buffer

  if (endpoint.protocol === 'socks4a' && !/^\d{1,3}(\.\d{1,3}){3}$/.test(target.host)) {
    // SOCKS4a：域名透传给代理解析（in-addr.arpa 占位 0x00 0x00 0x00 0x01）
    const hostBuf = Buffer.from(target.host, 'utf8')
    const head = Buffer.alloc(8)
    head[0] = 0x04
    head[1] = 0x01
    head.writeUInt16BE(target.port, 2)
    head[4] = 0x00
    head[5] = 0x00
    head[6] = 0x00
    head[7] = 0x01
    request = Buffer.concat([head, userId, Buffer.from([0x00]), hostBuf, Buffer.from([0x00])])
  } else {
    // SOCKS4：本地解析出 IPv4 再发
    let ipv4 = target.host
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(target.host)) {
      try {
        const resolved = await lookupAsync(target.host, { family: 4 })
        ipv4 = resolved.address
      } catch {
        throw new HandshakeError(
          HANDSHAKE_ERROR_CLASSES.UPSTREAM_UNREACHABLE,
          `目标域名本地解析失败（SOCKS4 需要 IPv4）：${target.host}`
        )
      }
    }
    const head = Buffer.alloc(8)
    head[0] = 0x04
    head[1] = 0x01
    head.writeUInt16BE(target.port, 2)
    const ipParts = ipv4.split('.').map((part) => Number(part))
    head[4] = ipParts[0]
    head[5] = ipParts[1]
    head[6] = ipParts[2]
    head[7] = ipParts[3]
    request = Buffer.concat([head, userId, Buffer.from([0x00])])
  }

  socket.write(request)
  const reply = await withTimeout(reader.readExact(8), timeoutMs, 'SOCKS4 响应')
  if (reply[0] !== 0x00) {
    throw new HandshakeError(
      HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
      `SOCKS4 回包版本异常（0x${reply[0].toString(16)}）`
    )
  }
  if (reply[1] !== 0x90) {
    const cls = reply[1] === 0x92 || reply[1] === 0x93
      ? HANDSHAKE_ERROR_CLASSES.AUTH_FAILED
      : HANDSHAKE_ERROR_CLASSES.UPSTREAM_UNREACHABLE
    throw new HandshakeError(cls, socks4ReplyMessage(reply[1]))
  }
}

/* ------------------------------------------------------------------ */
/* SOCKS5                                                              */
/* ------------------------------------------------------------------ */

const SOCKS5_REP_MESSAGES: Record<number, string> = {
  0x01: 'SOCKS5 一般性失败（0x01）',
  0x02: 'SOCKS5 规则不允许（0x02）',
  0x03: 'SOCKS5 网络不可达（0x03）',
  0x04: 'SOCKS5 主机不可达（0x04）',
  0x05: 'SOCKS5 连接被拒绝（0x05）',
  0x06: 'SOCKS5 TTL 过期（0x06）',
  0x07: 'SOCKS5 不支持的命令（0x07）',
  0x08: 'SOCKS5 不支持的地址类型（0x08）'
}

function socks5RepClass(rep: number): HandshakeErrorClass {
  if (rep === 0x02 || rep === 0x07 || rep === 0x08) {
    return HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG
  }
  if (rep === 0x06) return HANDSHAKE_ERROR_CLASSES.UPSTREAM_TIMEOUT
  return HANDSHAKE_ERROR_CLASSES.UPSTREAM_UNREACHABLE
}

function parseSocks5BoundAddress(reply: Buffer): string | null {
  const atyp = reply[3]
  try {
    if (atyp === 0x01 && reply.length >= 10) return formatIpv4(reply, 4)
    if (atyp === 0x04 && reply.length >= 22) return formatIpv6(reply, 4)
    if (atyp === 0x03 && reply.length >= 5 + reply[4]) {
      return reply.subarray(5, 5 + reply[4]).toString('utf8')
    }
  } catch {
    return null
  }
  return null
}

function formatIpv4(buf: Buffer, offset: number): string {
  return `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`
}

function formatIpv6(buf: Buffer, offset: number): string {
  const parts: string[] = []
  for (let i = 0; i < 16; i += 2) {
    parts.push(buf.readUInt16BE(offset + i).toString(16))
  }
  return parts.join(':')
}

function buildSocks5ConnectRequest(target: HandshakeTarget): Buffer {
  const head = Buffer.from([0x05, 0x01, 0x00])
  let atypPart: Buffer
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(target.host)) {
    atypPart = Buffer.from([0x01, ...target.host.split('.').map((p) => Number(p))])
  } else if (target.host.includes(':')) {
    const ipv6 = target.host.replace(/^\[|\]$/g, '')
    atypPart = Buffer.concat([Buffer.from([0x04]), Buffer.from(ipv6.split(':').map((p) => parseInt(p, 16)))])
    if (atypPart.length !== 17) {
      throw new HandshakeError(
        HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
        `无法编码 IPv6 目标：${target.host}`
      )
    }
  } else {
    const hostBuf = Buffer.from(target.host, 'utf8')
    if (hostBuf.length > 255) {
      throw new HandshakeError(
        HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
        '目标域名超过 255 字节'
      )
    }
    atypPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf])
  }
  const portBuf = Buffer.alloc(2)
  portBuf.writeUInt16BE(target.port, 0)
  return Buffer.concat([head, atypPart, portBuf])
}

async function socks5Handshake(
  reader: ByteReader,
  socket: net.Socket,
  endpoint: UpstreamEndpoint,
  target: HandshakeTarget,
  timeoutMs: number
): Promise<string | null> {
  // 1. 方法协商：有凭据时同时提供 0x02（用户名密码）与 0x00，无凭据仅 0x00
  const methods = endpoint.username !== null ? [0x02, 0x00] : [0x00]
  socket.write(Buffer.from([0x05, methods.length, ...methods]))
  let reply = await withTimeout(reader.readExact(2), timeoutMs, 'SOCKS5 方法协商')
  if (reply[0] !== 0x05) {
    throw new HandshakeError(
      HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
      `SOCKS5 回包版本异常（0x${reply[0].toString(16)}）`
    )
  }
  const method = reply[1]
  if (method === 0xff) {
    throw new HandshakeError(
      HANDSHAKE_ERROR_CLASSES.AUTH_FAILED,
      'SOCKS5 服务器不接受任何认证方式（0xFF）'
    )
  }
  if (method === 0x02) {
    // 2. RFC1929 用户名/密码子协商
    if (endpoint.username === null) {
      throw new HandshakeError(
        HANDSHAKE_ERROR_CLASSES.AUTH_FAILED,
        'SOCKS5 服务器要求用户名密码认证，但该代理未配置凭据'
      )
    }
    const userBuf = Buffer.from(endpoint.username, 'utf8')
    const passBuf = Buffer.from(endpoint.password ?? '', 'utf8')
    if (userBuf.length > 255 || passBuf.length > 255) {
      throw new HandshakeError(
        HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
        'SOCKS5 用户名或密码超过 255 字节'
      )
    }
    socket.write(
      Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf
      ])
    )
    reply = await withTimeout(reader.readExact(2), timeoutMs, 'SOCKS5 认证')
    if (reply[0] !== 0x01) {
      throw new HandshakeError(
        HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
        `SOCKS5 认证回包版本异常（0x${reply[0].toString(16)}）`
      )
    }
    if (reply[1] !== 0x00) {
      throw new HandshakeError(
        HANDSHAKE_ERROR_CLASSES.AUTH_FAILED,
        'SOCKS5 用户名或密码错误'
      )
    }
  }

  // 3. CONNECT
  socket.write(buildSocks5ConnectRequest(target))
  reply = await withTimeout(reader.readExact(4), timeoutMs, 'SOCKS5 CONNECT 回包头')
  if (reply[0] !== 0x05) {
    throw new HandshakeError(
      HANDSHAKE_ERROR_CLASSES.INVALID_PROXY_CONFIG,
      `SOCKS5 CONNECT 回包版本异常（0x${reply[0].toString(16)}）`
    )
  }
  const rep = reply[1]
  if (rep !== 0x00) {
    const message = SOCKS5_REP_MESSAGES[rep] ?? `SOCKS5 CONNECT 失败（0x${rep.toString(16)}）`
    throw new HandshakeError(socks5RepClass(rep), message)
  }
  // 读取剩余 BND.ADDR / BND.PORT
  const atyp = reply[3]
  const extraLen = atyp === 0x01 ? 6 : atyp === 0x04 ? 18 : atyp === 0x03 ? await withTimeout(reader.readExact(1), timeoutMs, 'SOCKS5 域名长度').then((b) => 1 + b[0] + 2) : 6
  const rest = await withTimeout(reader.readExact(extraLen), timeoutMs, 'SOCKS5 CONNECT 回包体')
  const full = Buffer.concat([reply, rest])
  return parseSocks5BoundAddress(full)
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

/**
 * 通过上游代理连到 target：完成协议握手并返回可用 socket。
 * 任何失败抛 HandshakeError（已分类）。
 */
export async function connectThroughUpstream(
  endpoint: UpstreamEndpoint,
  target: HandshakeTarget,
  options: HandshakeOptions = {}
): Promise<HandshakeSuccess> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const tlsVerify = options.tlsVerify ?? false

  const t0 = Date.now()
  const socket = await withTimeout(
    (options.tcpConnect ?? defaultTcpConnect)(endpoint.host, endpoint.port),
    timeoutMs,
    '上游 TCP 建连'
  )
  const tcpConnectMs = Date.now() - t0

  let current: net.Socket = socket
  let boundAddress: string | null = null
  const t1 = Date.now()
  try {
    if (endpoint.protocol === 'https') {
      current = await withTimeout(
        (options.tlsUpgrade ?? defaultTlsUpgrade)(socket, endpoint.host, tlsVerify),
        timeoutMs,
        'HTTPS 代理 TLS 握手'
      )
    }
    // 注意：TLS 升级会接管底层 socket 的 data 事件，reader 必须建在最终 socket 上；
    // 握手前服务端不会主动发数据，此处延迟创建不会丢包
    const reader = new ByteReader(current)
    switch (endpoint.protocol) {
      case 'http':
      case 'https':
        await httpConnectHandshake(reader, current, endpoint, target, timeoutMs)
        break
      case 'socks4':
      case 'socks4a':
        await socks4Handshake(reader, current, endpoint, target, timeoutMs)
        break
      case 'socks5': {
        boundAddress = await socks5Handshake(reader, current, endpoint, target, timeoutMs)
        break
      }
    }
  } catch (error) {
    socket.destroy()
    throw error
  }
  const handshakeMs = Date.now() - t1

  return { socket: current, tcpConnectMs, handshakeMs, boundAddress }
}
