/**
 * 本地代理服务引擎（TASK 04，规格 §4）。
 *
 * - 本地入口：HTTP Proxy（absolute-form）+ CONNECT 隧道，默认绑定 127.0.0.1。
 * - 上游：经 connectThroughUpstream（5 协议 + 认证），或用户显式 direct 模式直连。
 * - require_proxy=true 且无可用代理时阻断连接并记录事件（绝不静默回退直连）。
 * - 每条新连接实时读最新路由（热切换）；已建立连接保留原上游（规格 §5.3）。
 * - 故障转移：按实例候选列表逐个尝试，全部失败则阻断（规格 §5.4）。
 * - 资源限制（§4.7）：每实例/全局并发、头大小、建连超时、空闲超时。
 * - 流量计数：真实转发字节；proxy_sessions 单连接流水 + traffic_statistics 聚合。
 * - handleClient 暴露为公共方法（vitest 环境真实 loopback 被 RST，单测用 duplexPair 注入客户端）。
 */
import * as net from 'node:net'
import { randomUUID } from 'node:crypto'
import { AppError, ErrorCode } from '../shared/errors'
import type { AppState } from '../app/state'
import { EventName } from '../shared/events'
import {
  connectThroughUpstream,
  HandshakeError
} from '../proxies/checker/handshake'
import { recordNetworkEvent } from '../monitor/events'
import { buildUpstreamEndpoint } from '../proxies/endpoint'
import { resolveRoute, type ResolvedRoute } from './routes'
import {
  resolveLimits,
  type ConnectionSnapshot,
  type DirectDialer,
  type LimitOverrides,
  type LocalProxyLimits,
  type LocalProxyStatusData,
  type UpstreamTcpConnect
} from './types'

/** 单次连接最多尝试的可用候选数，避免大量失效/超时候选造成长时间轮换。 */
const MAX_FAILOVER_ATTEMPTS = 5

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade'
])

interface RequestHead {
  method: string
  /** CONNECT 时为 host:port；普通 HTTP 时为解析出的目标。 */
  targetHost: string
  targetPort: number
  /** 普通 HTTP 请求的原始头（已剥离 hop-by-hop）。 */
  rewrittenHead: string | null
  version: string
}

export interface LocalProxyServerOptions {
  state: AppState
  instanceId: string
  host: string
  port: number
  limits?: LimitOverrides | null
  /** 测试注入：直连拨号器。 */
  dialDirect?: DirectDialer
  /** 测试注入：上游 TCP 连接器（透传握手层）。 */
  upstreamTcpConnect?: UpstreamTcpConnect
  /** 测试注入：跳过 DB 会话落库。 */
  skipPersistence?: boolean
}

interface ActiveConnection {
  id: string
  client: net.Socket
  target: net.Socket
  remoteHost: string
  remotePort: number
  bytesUp: number
  bytesDown: number
  startedAt: string
  finished: boolean
  /** proxy_sessions 行是否已插入（失败时结束阶段跳过 UPDATE）。 */
  sessionPersisted: boolean
}

function httpReject(client: net.Socket, status: string, body: string): void {
  const payload = `HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
  client.end(payload, () => {
    client.destroy()
  })
}

/** 解析目标 host:port；非法返回 null。 */
export function parseHostPort(raw: string): { host: string; port: number } | null {
  const match = /^([a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(raw.trim())
  if (!match) return null
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  const host = match[1].startsWith('[') ? match[1].slice(1, -1) : match[1]
  if (host.length === 0) return null
  return { host, port }
}

/** 从 absolute-form URI 提取目标与 origin-form path。 */
export function parseAbsoluteUri(
  uri: string
): { host: string; port: number; path: string } | null {
  const match = /^http:\/\/([^/?#]+)(\/[^\s]*)?$/i.exec(uri.trim())
  if (!match) return null
  // authority 可能带端口（host:port），也可能只有 host（默认 80）
  const authority = match[1]
  let host = authority
  let port = 80
  const colon = authority.lastIndexOf(':')
  if (colon !== -1 && /^\d+$/.test(authority.slice(colon + 1))) {
    host = authority.slice(0, colon)
    port = Number(authority.slice(colon + 1))
    if (port < 1 || port > 65535) return null
  }
  if (host.length === 0) return null
  return {
    host,
    port,
    path: match[2] ?? '/'
  }
}

/** 重写普通 HTTP 请求头：origin-form 请求行 + 剥离 hop-by-hop 头。 */
export function rewriteHttpHead(head: string, path: string): string | null {
  const idx = head.indexOf('\r\n\r\n')
  const headerBlock = idx === -1 ? head : head.slice(0, idx)
  const lines = headerBlock.split('\r\n')
  const requestLine = /^([A-Z]+) \S+ (HTTP\/1\.[01])$/.exec(lines[0] ?? '')
  if (!requestLine) return null
  const kept = lines.slice(1).filter((line) => {
    const colon = line.indexOf(':')
    if (colon === -1) return true
    const name = line.slice(0, colon).trim().toLowerCase()
    return !HOP_BY_HOP_HEADERS.has(name)
  })
  return [`${requestLine[1]} ${path} ${requestLine[2]}`, ...kept].join('\r\n') + '\r\n\r\n'
}

/** 解析入口请求头（CONNECT 或 absolute-form HTTP）。 */
export function parseRequestHead(head: string): RequestHead | null {
  const lines = head.split('\r\n')
  const first = lines[0] ?? ''
  const connectMatch = /^CONNECT (\S+) (HTTP\/1\.[01])$/.exec(first)
  if (connectMatch) {
    const target = parseHostPort(connectMatch[1])
    if (!target) return null
    return {
      method: 'CONNECT',
      targetHost: target.host,
      targetPort: target.port,
      rewrittenHead: null,
      version: connectMatch[2]
    }
  }
  const httpMatch = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(first)
  if (httpMatch) {
    const parsed = parseAbsoluteUri(httpMatch[2])
    if (!parsed) return null
    const rewritten = rewriteHttpHead(head, parsed.path)
    if (!rewritten) return null
    return {
      method: httpMatch[1],
      targetHost: parsed.host,
      targetPort: parsed.port,
      rewrittenHead: rewritten,
      version: httpMatch[3]
    }
  }
  return null
}

export class LocalProxyServer {
  readonly instanceId: string
  readonly host: string
  readonly port: number
  readonly limits: LocalProxyLimits

  private readonly state: AppState
  private readonly options: LocalProxyServerOptions
  private server: net.Server | null = null
  private readonly active = new Map<string, ActiveConnection>()
  private running = false
  private startedAt: string | null = null
  private lastError: string | null = null
  private totalConnections = 0
  private bytesUpTotal = 0
  private bytesDownTotal = 0
  /** 全局并发计数（跨实例共享，由 Manager 注入）。 */
  private readonly globalCounter: { value: number; max: number }

  /** 节流的 monitor:traffic 事件缓冲。 */
  private pendingTraffic = { up: 0, down: 0, connections: 0 }
  private trafficTimer: NodeJS.Timeout | null = null

  constructor(options: LocalProxyServerOptions, globalCounter: { value: number; max: number }) {
    this.options = options
    this.state = options.state
    this.instanceId = options.instanceId
    this.host = options.host
    this.port = options.port
    this.limits = resolveLimits(options.limits)
    this.globalCounter = globalCounter
  }

  /* ---------------- 生命周期 ---------------- */

  async start(): Promise<void> {
    if (this.running) return
    const server = net.createServer()
    server.on('connection', (client) => this.handleClient(client))
    server.on('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      this.lastError = code === 'EADDRINUSE' ? `端口 ${this.port} 已被占用` : String(error)
      this.state.logger.warn({
        module: 'localproxy',
        event: 'server_error',
        instance_id: this.instanceId,
        port: this.port,
        error: this.lastError
      })
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        cleanup()
        reject(
          error.code === 'EADDRINUSE'
            ? new AppError(ErrorCode.PORT_IN_USE, `端口 ${this.port} 已被占用`, { port: this.port })
            : new AppError(ErrorCode.INTERNAL_ERROR, `本地代理监听失败：${error.message}`)
        )
      }
      const cleanup = (): void => {
        server.removeListener('error', onError)
      }
      server.once('error', onError)
      server.listen(this.port, this.host, () => {
        cleanup()
        resolve()
      })
    })
    this.server = server
    this.running = true
    this.startedAt = new Date().toISOString()
    this.lastError = null
    this.state.logger.info({
      module: 'localproxy',
      event: 'listener_started',
      instance_id: this.instanceId,
      host: this.host,
      port: this.port
    })
    recordNetworkEvent(this.state, {
      eventType: 'local_proxy_started',
      severity: 'info',
      message: `本地代理已启动：${this.host}:${this.port}`,
      instanceId: this.instanceId,
      details: { port: this.port, host: this.host }
    })
  }

  async stop(): Promise<void> {
    if (!this.running && !this.server) return
    this.running = false
    const server = this.server
    this.server = null
    if (this.trafficTimer) {
      clearTimeout(this.trafficTimer)
      this.trafficTimer = null
    }
    this.flushTraffic(true)
    // 关闭所有活动连接（规格 §6.4：仅在确认没有依赖时才停 listener，由命令层保证）
    for (const conn of this.active.values()) {
      conn.client.destroy()
      conn.target.destroy()
    }
    this.active.clear()
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    this.state.logger.info({
      module: 'localproxy',
      event: 'listener_stopped',
      instance_id: this.instanceId,
      port: this.port
    })
    recordNetworkEvent(this.state, {
      eventType: 'local_proxy_stopped',
      severity: 'info',
      message: `本地代理已停止：${this.host}:${this.port}`,
      instanceId: this.instanceId,
      details: { port: this.port }
    })
  }

  get isRunning(): boolean {
    return this.running
  }

  /**
   * 测试入口：跳过真实 listen（vitest worker 内真实 loopback 连接被 RST），
   * 仅置位运行标志，handleClient 由单测用 duplexPair 注入客户端调用。
   */
  startForTest(): void {
    this.running = true
    this.startedAt = new Date().toISOString()
  }

  status(): LocalProxyStatusData {
    return {
      instance_id: this.instanceId,
      host: this.host,
      port: this.port,
      running: this.running,
      connections: this.active.size,
      total_connections: this.totalConnections,
      bytes_up: this.bytesUpTotal,
      bytes_down: this.bytesDownTotal,
      started_at: this.startedAt,
      last_error: this.lastError
    }
  }

  /** 活动连接快照（监控展示用）。 */
  connections(): ConnectionSnapshot[] {
    return [...this.active.values()].map((conn) => ({
      sessionId: conn.id,
      remoteHost: conn.remoteHost,
      remotePort: conn.remotePort,
      bytesUp: conn.bytesUp,
      bytesDown: conn.bytesDown,
      startedAt: conn.startedAt
    }))
  }

  /* ---------------- 连接处理 ---------------- */

  /**
   * 处理一条客户端连接。公共方法：单测通过 duplexPair 注入 client 端（vitest 真实
   * loopback 被 RST，无法 listen）；生产由 net server 回调进入。
   */
  handleClient(client: net.Socket): void {
    if (!this.running) {
      client.destroy()
      return
    }
    if (this.active.size >= this.limits.maxConnectionsPerInstance) {
      httpReject(client, '503 Service Unavailable', '该实例并发连接数已达上限')
      return
    }
    if (this.globalCounter.value >= this.globalCounter.max) {
      httpReject(client, '503 Service Unavailable', '全局并发连接数已达上限')
      return
    }
    this.globalCounter.value += 1
    client.once('close', () => {
      this.globalCounter.value -= 1
    })

    // 读入口请求头（带大小上限与首包超时）
    const chunks: Buffer[] = []
    let total = 0
    let headEnd = -1
    const onHeadData = (chunk: Buffer): void => {
      if (headEnd !== -1) return
      chunks.push(chunk)
      total += chunk.length
      const joined = Buffer.concat(chunks)
      headEnd = joined.indexOf('\r\n\r\n')
      if (headEnd !== -1) {
        setup()
      } else if (total > this.limits.headerMaxBytes) {
        cleanupHead()
        httpReject(client, '431 Request Header Fields Too Large', '请求头超过大小上限')
      }
    }
    const onHeadError = (): void => {
      cleanupHead()
      client.destroy()
    }
    const headTimeout = setTimeout(() => {
      if (headEnd === -1) {
        cleanupHead()
        httpReject(client, '408 Request Timeout', '请求头超时')
      }
    }, this.limits.connectTimeoutMs)
    headTimeout.unref?.()
    const cleanupHead = (): void => {
      clearTimeout(headTimeout)
      client.removeListener('data', onHeadData)
      client.removeListener('error', onHeadError)
    }
    const setup = (): void => {
      // 暂停读取：上游握手期间到达的字节（如 POST body 首段）留在流缓冲，隧道建立后由 pipe 送达
      client.pause()
      cleanupHead()
      const joined = Buffer.concat(chunks)
      const head = joined.subarray(0, headEnd + 4).toString('latin1')
      const rest = joined.subarray(headEnd + 4)
      const parsed = parseRequestHead(head)
      if (!parsed) {
        httpReject(client, '400 Bad Request', '不支持的请求格式（需要 CONNECT 或 absolute-form HTTP）')
        return
      }
      void this.forward(client, parsed, rest)
    }
    client.on('data', onHeadData)
    client.on('error', onHeadError)
  }

  /* ---------------- 转发核心 ---------------- */

  private async forward(
    client: net.Socket,
    parsed: RequestHead,
    initialBody: Buffer
  ): Promise<void> {
    const target = { host: parsed.targetHost, port: parsed.targetPort }
    // 热切换语义：每条新连接读最新路由
    let resolved: ResolvedRoute
    try {
      resolved = resolveRoute(this.state, this.instanceId)
    } catch (error) {
      this.rejectWithEvent(client, '502 Bad Gateway', `路由解析失败：${error instanceof Error ? error.message : String(error)}`, target, 'route_resolve_failed')
      return
    }

    const requireProxy = resolved.instance.require_proxy
    const routeMode = resolved.route?.mode ?? resolved.instance.proxy_mode
    if (routeMode !== 'direct' && requireProxy && resolved.endpoint === null) {
      // 硬性约束：强制代理实例无可用代理 → 阻断，绝不静默直连
      this.rejectWithEvent(
        client,
        '503 Service Unavailable',
        '该实例要求强制代理，但当前无可用代理（不回退直连）',
        target,
        'proxy_required_blocked',
        resolved.proxyId
      )
      return
    }

    let upstream: net.Socket | null = null
    let usedProxyId: string | null = resolved.endpoint ? resolved.proxyId : null
    try {
      if (resolved.endpoint) {
        upstream = await connectThroughUpstream(resolved.endpoint, target, {
          timeoutMs: this.limits.connectTimeoutMs,
          ...(this.options.upstreamTcpConnect
            ? { tcpConnect: this.options.upstreamTcpConnect }
            : {})
        }).then((r) => r.socket)
      } else if (routeMode === 'direct') {
        // 用户显式 direct 模式才允许直连
        upstream = await this.dialDirect(target.host, target.port)
      } else {
        // 绑定的代理已不存在等异常 → 阻断
        this.rejectWithEvent(client, '502 Bad Gateway', '绑定的代理不存在', target, 'proxy_missing', resolved.proxyId)
        return
      }
    } catch (error) {
      // 故障转移：仅当前实例的候选列表（规格 §5.4 不跨实例借用）
      const failoverSocket = await this.tryFailover(resolved, target, error)
      if (failoverSocket) {
        upstream = failoverSocket.socket
        usedProxyId = failoverSocket.proxyId
      } else {
        const classify = error instanceof HandshakeError ? error.classification : 'UPSTREAM_ERROR'
        const message = error instanceof Error ? error.message : String(error)
        this.rejectWithEvent(client, '502 Bad Gateway', `上游连接失败：${message}`, target, classify, usedProxyId)
        return
      }
    }

    if (!upstream) return
    this.openTunnel(client, upstream, target, parsed, initialBody, usedProxyId)
  }

  /** 按实例候选列表尝试故障转移；返回成功 socket 或 null。 */
  private async tryFailover(
    resolved: ResolvedRoute,
    target: { host: string; port: number },
    cause: unknown
  ): Promise<{ socket: net.Socket; proxyId: string | null } | null> {
    const route = resolved.route
    if (!route || !route.auto_failover || route.failover_candidates.length === 0) return null
    const db = this.state.database
    if (!db) return null
    let attempts = 0
    for (const candidateId of route.failover_candidates) {
      if (attempts >= MAX_FAILOVER_ATTEMPTS) break
      try {
        if (candidateId === 'direct') {
          // 候选 'direct' 表示用户明确允许直连；require_proxy 时仍然阻断
          if (resolved.instance.require_proxy) continue
          attempts += 1
          const socket = await this.dialDirect(target.host, target.port)
          this.recordFailover(target, null, cause)
          return { socket, proxyId: null }
        }
        // 只循环检测通过的可用代理，跳过失效/未检测节点与主代理自身
        if (candidateId === resolved.proxyId) continue
        const proxyRow = db
          .prepare('SELECT id, protocol, host, port, credential_ref, status FROM proxies WHERE id = ?')
          .get(candidateId) as unknown as
          | {
              id: string
              protocol: string
              host: string
              port: number
              credential_ref: string | null
              status: string
            }
          | undefined
        if (!proxyRow || proxyRow.status !== 'alive') continue
        attempts += 1
        const endpoint = buildUpstreamEndpoint(this.state, proxyRow)
        const result = await connectThroughUpstream(endpoint, target, {
          timeoutMs: this.limits.connectTimeoutMs,
          ...(this.options.upstreamTcpConnect
            ? { tcpConnect: this.options.upstreamTcpConnect }
            : {})
        })
        this.recordFailover(target, candidateId, cause)
        return { socket: result.socket, proxyId: candidateId }
      } catch {
        // 候选失败继续尝试下一个
      }
    }
    return null
  }

  private recordFailover(
    target: { host: string; port: number },
    proxyId: string | null,
    cause: unknown
  ): void {
    const message =
      proxyId === null
        ? `故障转移成功：已切换到直连（目标 ${target.host}:${target.port}）`
        : `故障转移成功：已切换到候选代理（目标 ${target.host}:${target.port}）`
    recordNetworkEvent(this.state, {
      eventType: 'failover_applied',
      severity: 'warning',
      message,
      instanceId: this.instanceId,
      proxyId,
      details: {
        target: `${target.host}:${target.port}`,
        cause: cause instanceof Error ? cause.message.slice(0, 200) : String(cause).slice(0, 200)
      }
    })
  }

  private dialDirect(host: string, port: number): Promise<net.Socket> {
    const dialer = this.options.dialDirect
    if (dialer) return dialer(host, port)
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new AppError(ErrorCode.UPSTREAM_TIMEOUT, `目标建连超时（${this.limits.connectTimeoutMs}ms）`))
      }, this.limits.connectTimeoutMs)
      timer.unref?.()
      socket.once('connect', () => {
        clearTimeout(timer)
        resolve(socket)
      })
      socket.once('error', (error) => {
        clearTimeout(timer)
        socket.destroy()
        reject(new AppError(ErrorCode.UPSTREAM_UNREACHABLE, `目标不可达（${(error as NodeJS.ErrnoException).code ?? error.message}）`))
      })
    })
  }

  private rejectWithEvent(
    client: net.Socket,
    status: string,
    message: string,
    target: { host: string; port: number },
    errorCode: string,
    proxyId?: string | null
  ): void {
    this.state.logger.warn({
      module: 'localproxy',
      event: 'connection_blocked',
      instance_id: this.instanceId,
      target: `${target.host}:${target.port}`,
      code: errorCode
    })
    recordNetworkEvent(this.state, {
      eventType: 'connection_blocked',
      severity: 'error',
      message: `${message}（目标 ${target.host}:${target.port}）`,
      instanceId: this.instanceId,
      proxyId: proxyId ?? null,
      details: { error_code: errorCode, target: `${target.host}:${target.port}` }
    })
    httpReject(client, status, message)
  }

  /* ---------------- 隧道 / 流量 ---------------- */

  private openTunnel(
    client: net.Socket,
    target: net.Socket,
    remote: { host: string; port: number },
    parsed: RequestHead,
    initialBody: Buffer,
    proxyId: string | null
  ): void {
    const conn: ActiveConnection = {
      id: randomUUID(),
      client,
      target,
      remoteHost: remote.host,
      remotePort: remote.port,
      bytesUp: 0,
      bytesDown: 0,
      startedAt: new Date().toISOString(),
      finished: false,
      sessionPersisted: false
    }
    this.active.set(conn.id, conn)
    this.totalConnections += 1

    this.persistSessionStart(conn, proxyId)

    // 空闲超时：双向均无字节时断开
    let idleTimer: NodeJS.Timeout | null = null
    const armIdle = (): void => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        this.finishConnection(conn, 'idle_timeout', proxyId)
        conn.client.destroy()
        conn.target.destroy()
      }, this.limits.idleTimeoutMs)
      idleTimer.unref?.()
    }
    armIdle()

    const onClientDone = (): void => this.finishConnection(conn, 'closed', proxyId)
    const onTargetDone = (): void => this.finishConnection(conn, 'closed', proxyId)
    const onError = (side: string) => (): void => {
      this.state.logger.debug({
        module: 'localproxy',
        event: 'connection_error',
        instance_id: this.instanceId,
        side,
        target: `${remote.host}:${remote.port}`
      })
      this.finishConnection(conn, 'error', proxyId)
      conn.client.destroy()
      conn.target.destroy()
    }
    client.on('close', onClientDone)
    target.on('close', onTargetDone)
    client.on('error', onError('client'))
    target.on('error', onError('target'))

    // 顺序很重要（流语义实测）：先挂计数器与双向 pipe，再写首包，
    // 否则上游回包会在 pipe 挂接前的窗口内丢失。
    // 写入顺序仍保证：重写头（同步写）先于 pipe 送入的后续字节（write 缓冲 FIFO）。
    client.on('data', (chunk: Buffer) => {
      conn.bytesUp += chunk.length
      armIdle()
    })
    target.on('data', (chunk: Buffer) => {
      conn.bytesDown += chunk.length
      armIdle()
    })
    // 双向转发（pipe 自带背压，规格 §4.6）
    client.pipe(target)
    target.pipe(client)

    if (parsed.method === 'CONNECT') {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n')
    } else if (parsed.rewrittenHead) {
      // 重写请求头先行；body 首段（head 解析时已剥离）在写回调里跟进，
      // 其余 body 由 pipe 接管（write 缓冲 FIFO 保证头在 body 之前）
      target.write(parsed.rewrittenHead, () => {
        if (initialBody.length > 0) target.write(initialBody)
      })
    }
  }

  private finishConnection(conn: ActiveConnection, status: string, proxyId: string | null): void {
    if (conn.finished) return
    conn.finished = true
    this.active.delete(conn.id)
    this.bytesUpTotal += conn.bytesUp
    this.bytesDownTotal += conn.bytesDown
    this.pendingTraffic.up += conn.bytesUp
    this.pendingTraffic.down += conn.bytesDown
    this.pendingTraffic.connections += 1
    this.persistSessionEnd(conn, status)
    this.persistTraffic(conn, proxyId)
    this.scheduleTrafficEvent()
  }

  /** proxy_sessions 落库：连接建立时插入 active 行。 */
  private persistSessionStart(conn: ActiveConnection, proxyId: string | null): void {
    if (this.options.skipPersistence) return
    const db = this.state.database
    if (!db) return
    try {
      db.prepare(
        `INSERT INTO proxy_sessions (id, instance_id, proxy_id, remote_host, remote_port, bytes_up, bytes_down, started_at, ended_at, status)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, NULL, 'active')`
      ).run(conn.id, this.instanceId, proxyId, conn.remoteHost, conn.remotePort, conn.startedAt)
      conn.sessionPersisted = true
    } catch (error) {
      this.state.logger.warn({
        module: 'localproxy',
        event: 'session_write_failed',
        reason: String(error).slice(0, 200)
      })
    }
  }

  private persistSessionEnd(conn: ActiveConnection, status: string): void {
    if (this.options.skipPersistence || !conn.sessionPersisted) return
    const db = this.state.database
    if (!db) return
    try {
      db.prepare(
        `UPDATE proxy_sessions
         SET bytes_up = ?, bytes_down = ?, ended_at = ?, status = ?
         WHERE id = ?`
      ).run(conn.bytesUp, conn.bytesDown, new Date().toISOString(), status, conn.id)
    } catch (error) {
      this.state.logger.warn({
        module: 'localproxy',
        event: 'session_update_failed',
        reason: String(error).slice(0, 200)
      })
    }
  }

  /** traffic_statistics 聚合：每连接结束写一行真实转发字节。 */
  private persistTraffic(conn: ActiveConnection, proxyId: string | null): void {
    if (this.options.skipPersistence) return
    const db = this.state.database
    if (!db) return
    try {
      db.prepare(
        `INSERT INTO traffic_statistics (id, instance_id, proxy_id, bytes_up, bytes_down, connections, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(
        randomUUID(),
        this.instanceId,
        proxyId,
        conn.bytesUp,
        conn.bytesDown,
        conn.startedAt,
        new Date().toISOString()
      )
    } catch (error) {
      this.state.logger.warn({
        module: 'localproxy',
        event: 'traffic_write_failed',
        reason: String(error).slice(0, 200)
      })
    }
  }

  /** monitor:traffic 事件节流：累积 2 秒批量推送一次（规格 §10）。 */
  private scheduleTrafficEvent(): void {
    if (this.trafficTimer) return
    this.trafficTimer = setTimeout(() => {
      this.trafficTimer = null
      this.flushTraffic(false)
    }, 2000)
    this.trafficTimer.unref?.()
  }

  private flushTraffic(final: boolean): void {
    if (this.pendingTraffic.connections === 0) return
    const payload = { ...this.pendingTraffic, final }
    this.pendingTraffic = { up: 0, down: 0, connections: 0 }
    try {
      this.state.emitEvent(
        EventName.MONITOR_TRAFFIC,
        { instance_id: this.instanceId, ...payload },
        this.instanceId
      )
    } catch {
      // 广播失败不影响转发
    }
  }
}

/* ------------------------------------------------------------------ */
/* 多实例管理器（规格 §5 多实例隔离：每个实例独立 listener）               */
/* ------------------------------------------------------------------ */

interface ManagerEntry {
  server: LocalProxyServer
}

export class LocalProxyManager {
  private readonly entries = new Map<string, ManagerEntry>()
  private readonly globalCounter = { value: 0, max: 256 }

  setGlobalLimit(max: number): void {
    this.globalCounter.max = Math.max(1, Math.floor(max))
  }

  async start(
    state: AppState,
    instanceId: string,
    host: string,
    port: number,
    limits?: LimitOverrides | null,
    hooks?: { dialDirect?: DirectDialer; upstreamTcpConnect?: UpstreamTcpConnect; skipPersistence?: boolean }
  ): Promise<LocalProxyStatusData> {
    const existing = this.entries.get(instanceId)
    if (existing?.server.isRunning) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '该实例本地代理已在运行')
    }
    const server = new LocalProxyServer(
      {
        state,
        instanceId,
        host,
        port,
        limits,
        dialDirect: hooks?.dialDirect,
        upstreamTcpConnect: hooks?.upstreamTcpConnect,
        skipPersistence: hooks?.skipPersistence
      },
      this.globalCounter
    )
    await server.start()
    this.entries.set(instanceId, { server })
    return server.status()
  }

  async stop(instanceId: string): Promise<LocalProxyStatusData> {
    const entry = this.entries.get(instanceId)
    if (!entry) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '该实例本地代理未在运行')
    }
    await entry.server.stop()
    this.entries.delete(instanceId)
    return entry.server.status()
  }

  async restart(
    state: AppState,
    instanceId: string,
    host: string,
    port: number,
    limits?: LimitOverrides | null,
    hooks?: { dialDirect?: DirectDialer; upstreamTcpConnect?: UpstreamTcpConnect; skipPersistence?: boolean }
  ): Promise<LocalProxyStatusData> {
    const entry = this.entries.get(instanceId)
    if (entry) {
      await entry.server.stop()
      this.entries.delete(instanceId)
    }
    return this.start(state, instanceId, host, port, limits, hooks)
  }

  status(instanceId: string): LocalProxyStatusData | null {
    return this.entries.get(instanceId)?.server.status() ?? null
  }

  list(): LocalProxyStatusData[] {
    return [...this.entries.values()].map((entry) => entry.server.status())
  }

  isRunning(instanceId: string): boolean {
    return this.entries.get(instanceId)?.server.isRunning ?? false
  }

  /** 实例活动连接快照。 */
  connections(instanceId: string): ConnectionSnapshot[] {
    return this.entries.get(instanceId)?.server.connections() ?? []
  }

  /** 应用退出时停止全部 listener。 */
  async stopAll(): Promise<void> {
    const ids = [...this.entries.keys()]
    for (const id of ids) {
      try {
        await this.entries.get(id)!.server.stop()
      } catch {
        // 尽力而为
      }
    }
    this.entries.clear()
    this.globalCounter.value = 0
  }
}

let sharedManager: LocalProxyManager | null = null

export function getLocalProxyManager(): LocalProxyManager {
  if (!sharedManager) sharedManager = new LocalProxyManager()
  return sharedManager
}

/** 测试隔离用。 */
export function resetLocalProxyManagerForTest(): void {
  sharedManager = null
}
