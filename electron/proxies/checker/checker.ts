/**
 * 代理检测编排器（规格 TASK 03 / §2 数据真实性）。
 *
 * 延迟口径（明确记录，不得虚构）：
 * - 未设置 verifyUrl 时：latency_ms = TCP 建连 + 代理协议握手；target_rtt_ms = 出口 IP 请求往返。
 * - 设置 verifyUrl 时：必须通过代理隧道真实 GET 该网站且返回 HTTP 2xx/3xx 才判定 alive，
 *   latency_ms = 握手 + 网站 HTTP 往返总耗时，target_rtt_ms = 网站 HTTP 往返；否则判定 dead。
 *
 * 出口 IP 必须来自真实检测请求结果（默认 http://api.ipify.org/，可配置），
 * 并返回检测端点；请求失败时 exit_ip 为 null，不虚构。
 */
import { isIPv4, isIPv6 } from 'node:net'
import {
  connectThroughUpstream,
  defaultTlsUpgrade,
  HandshakeError,
  HANDSHAKE_ERROR_CLASSES,
  type HandshakeErrorClass,
  type HandshakeTarget,
  type UpstreamEndpoint
} from './handshake'
import type { ErrorCodeValue } from '../../shared/errors'

/** 握手分类 → 稳定错误码映射。 */
const CLASS_TO_CODE: Record<HandshakeErrorClass, ErrorCodeValue> = {
  AUTH_FAILED: 'AUTH_FAILED',
  UPSTREAM_TIMEOUT: 'UPSTREAM_TIMEOUT',
  UPSTREAM_UNREACHABLE: 'UPSTREAM_UNREACHABLE',
  INVALID_PROXY_CONFIG: 'INVALID_PROXY_CONFIG'
}

export const DEFAULT_EXIT_IP_ENDPOINT = 'http://api.ipify.org/'

export interface CheckOptions {
  /** 单阶段超时毫秒（建连 / 握手 / 出口 IP 请求），默认 10000。 */
  timeoutMs?: number
  /** 检测目标，默认取出口 IP 端点的 host:port。 */
  target?: HandshakeTarget
  /** 出口 IP 回显端点 URL，默认 http://api.ipify.org/。 */
  exitIpEndpoint?: string
  /** 是否检测出口 IP，默认 true。 */
  detectExitIp?: boolean
  /**
   * 检测目标网站 URL（仅 http/https）。设置后必须通过代理真实访问该网站
   * 且得到 HTTP 2xx/3xx 响应才标注可用，否则判定失败。
   */
  verifyUrl?: string
  /** 检测网站响应体必须包含的预期关键字（可选，用于拦截代理伪造的 200 页面）。 */
  verifyKeyword?: string
  /** 透传给握手层（测试可注入 tcpConnect / tlsUpgrade）。 */
  handshakeOptions?: import('./handshake').HandshakeOptions
}

export interface ProxyCheckResult {
  proxyId: string
  status: 'alive' | 'dead'
  /** 检测耗时（握手；设置 verifyUrl 时为握手 + 网站 HTTP 往返）。dead 时为 null。 */
  latencyMs: number | null
  /** 目标 HTTP 往返（真实请求成功时有值）。 */
  targetRttMs: number | null
  exitIp: string | null
  exitIpEndpoint: string | null
  /** 本次实际访问校验的网站地址；未设置则为 null。 */
  verifyUrl?: string | null
  /** 检测网站返回的真实 HTTP 状态码；未做网站校验或请求失败时为 null。 */
  verifyStatusCode?: number | null
  /** 失败或出口 IP 检测失败时的稳定错误码。 */
  errorCode: ErrorCodeValue | null
  /** 脱敏错误信息（不含凭据）。 */
  errorMessage: string | null
  checkedAt: string
}

interface ParsedEndpoint {
  host: string
  port: number
  useTls: boolean
  path: string
}

function parseHttpEndpoint(url: string, label = '出口 IP 端点'): ParsedEndpoint {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`${label}不是合法 URL：${url}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label}仅支持 http/https：${url}`)
  }
  const port = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80
  return {
    host: parsed.hostname,
    port,
    useTls: parsed.protocol === 'https:',
    path: `${parsed.pathname}${parsed.search}` || '/'
  }
}

function sameEndpoint(a: ParsedEndpoint, b: ParsedEndpoint): boolean {
  return (
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.port === b.port &&
    a.useTls === b.useTls &&
    (a.path === b.path || (a.path === '/' && b.path === ''))
  )
}

/** 校验出口 IP 字符串；非 IP 返回 null（不虚构）。 */
function normalizeExitIp(value: string): string | null {
  const trimmed = value.trim()
  if (isIPv4(trimmed) || isIPv6(trimmed)) return trimmed
  return null
}

/** 通过既有隧道发 HTTP GET 并读回完整响应体。 */
async function httpGetThroughTunnel(
  socket: import('node:net').Socket,
  endpoint: ParsedEndpoint,
  timeoutMs: number,
  tlsVerify: boolean
): Promise<{ body: string; rttMs: number; status: number }> {
  let current = socket
  if (endpoint.useTls) {
    current = await withTimeout(
      defaultTlsUpgrade(socket, endpoint.host, tlsVerify),
      timeoutMs,
      '检测目标 TLS 握手'
    )
  }
  current.write(
    `GET ${endpoint.path} HTTP/1.1\r\n` +
      `Host: ${endpoint.host}\r\n` +
      'User-Agent: ProxyManager/2.0 proxy-check\r\n' +
      'Accept: */*\r\n' +
      'Accept-Encoding: identity\r\n' +
      'Connection: close\r\n' +
      '\r\n'
  )
  const t0 = Date.now()
  const raw = await withTimeout(readFullResponse(current), timeoutMs, '检测目标 HTTP 请求')
  const rttMs = Date.now() - t0
  const split = raw.indexOf('\r\n\r\n')
  if (split === -1) {
    throw new Error('检测目标返回了非 HTTP 响应')
  }
  const head = raw.slice(0, split).toString('latin1')
  const rawBody = raw.slice(split + 4)
  const body = /transfer-encoding:[^\r\n]*chunked/i.test(head)
    ? decodeChunked(rawBody).toString('utf8')
    : rawBody.toString('utf8')
  const statusMatch = /^HTTP\/1\.[01x] (\d{3})/.exec(head)
  const status = statusMatch ? Number(statusMatch[1]) : 0
  if (status === 0) {
    throw new Error('检测目标返回了非法 HTTP 状态行')
  }
  return { body, rttMs, status }
}

/** 解码 chunked 响应体（真实回显端点常见 Transfer-Encoding: chunked）。 */
function decodeChunked(buffer: Buffer): Buffer {
  const parts: Buffer[] = []
  let offset = 0
  for (;;) {
    const lineEnd = buffer.indexOf('\r\n', offset)
    if (lineEnd === -1) break
    const size = parseInt(buffer.subarray(offset, lineEnd).toString('latin1').trim(), 16)
    if (!Number.isFinite(size) || size <= 0) break
    const start = lineEnd + 2
    if (buffer.length < start + size) break
    parts.push(buffer.subarray(start, start + size))
    offset = start + size + 2 // 跳过块尾 CRLF
  }
  return Buffer.concat(parts)
}

function readFullResponse(socket: import('node:net').Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let settled = false
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      socket.removeListener('data', onData)
      socket.removeListener('end', onEnd)
      socket.removeListener('close', onEnd)
      socket.removeListener('error', onError)
      fn()
    }
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk)
    }
    const onEnd = (): void => settle(() => resolve(Buffer.concat(chunks)))
    const onError = (error: Error): void =>
      settle(() => reject(new Error(`检测目标响应读取失败：${error.message}`)))
    socket.on('data', onData)
    socket.once('end', onEnd)
    socket.once('close', onEnd)
    socket.once('error', onError)
  })
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms)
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

/**
 * 检测单个代理：真实握手 + 网站访问校验（可选） / 出口 IP 请求。
 * 任何异常都在返回值里体现（status=dead），不向外抛。
 */
export async function checkProxy(
  proxyId: string,
  endpoint: UpstreamEndpoint,
  options: CheckOptions = {}
): Promise<ProxyCheckResult> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const detectExitIp = options.detectExitIp ?? true
  const exitIpEndpoint = options.exitIpEndpoint ?? DEFAULT_EXIT_IP_ENDPOINT
  const checkedAt = new Date().toISOString()

  let verifyParsed: ParsedEndpoint | null = null
  if (options.verifyUrl) {
    try {
      verifyParsed = parseHttpEndpoint(options.verifyUrl, '检测网站地址')
    } catch (error) {
      return {
        proxyId,
        exitIpEndpoint: null,
        verifyUrl: options.verifyUrl,
        verifyStatusCode: null,
        checkedAt,
        status: 'dead',
        latencyMs: null,
        targetRttMs: null,
        exitIp: null,
        errorCode: 'INVALID_ARGUMENT',
        errorMessage: error instanceof Error ? error.message : String(error)
      }
    }
  }
  const verifyUrl = verifyParsed ? options.verifyUrl! : null
  const recordExitIp = !verifyParsed && detectExitIp
  let parsed: ParsedEndpoint | null = null
  if (recordExitIp) {
    try {
      parsed = parseHttpEndpoint(exitIpEndpoint)
    } catch (error) {
      return {
        proxyId,
        exitIpEndpoint,
        verifyUrl: null,
        verifyStatusCode: null,
        checkedAt,
        status: 'dead',
        latencyMs: null,
        targetRttMs: null,
        exitIp: null,
        errorCode: 'INVALID_ARGUMENT',
        errorMessage: error instanceof Error ? error.message : String(error)
      }
    }
  }

  const base: Omit<ProxyCheckResult, 'status' | 'latencyMs' | 'exitIp' | 'errorCode' | 'errorMessage' | 'targetRttMs'> = {
    proxyId,
    exitIpEndpoint: recordExitIp ? exitIpEndpoint : null,
    verifyUrl,
    verifyStatusCode: null,
    checkedAt
  }

  let target: HandshakeTarget
  if (verifyParsed) {
    target = options.target ?? { host: verifyParsed.host, port: verifyParsed.port }
  } else if (parsed) {
    target = options.target ?? { host: parsed.host, port: parsed.port }
  } else {
    // 不检测出口 IP 时仍需一个真实目标做连通确认
    target = options.target ?? { host: 'api.ipify.org', port: 80 }
  }

  try {
    const handshake = await connectThroughUpstream(endpoint, target, {
      timeoutMs,
      ...options.handshakeOptions
    })
    const result: ProxyCheckResult = {
      ...base,
      status: 'alive',
      latencyMs: handshake.handshakeMs,
      targetRttMs: null,
      exitIp: null,
      errorCode: null,
      errorMessage: null
    }

    if (verifyParsed) {
      let verifyStatusCode: number | null = null
      try {
        const { body, rttMs, status } = await httpGetThroughTunnel(
          handshake.socket,
          verifyParsed,
          timeoutMs,
          false
        )
        verifyStatusCode = status
        result.verifyStatusCode = status
        if (status < 200 || status >= 400) {
          throw new Error(`检测网站返回 HTTP ${status}（${verifyUrl}）`)
        }
        const keyword = options.verifyKeyword?.trim()
        if (keyword && !body.toLowerCase().includes(keyword.toLowerCase())) {
          throw new Error(`检测网站响应不包含预期关键字「${keyword}」（${verifyUrl}）`)
        }
        result.targetRttMs = rttMs
        result.latencyMs = handshake.handshakeMs + rttMs
        // 仅当检测网站本身就是出口 IP 回显端点时，顺带从同一真实响应中提取出口 IP
        if (detectExitIp) {
          let same = false
          try {
            same = sameEndpoint(verifyParsed, parseHttpEndpoint(exitIpEndpoint))
          } catch {
            same = false
          }
          if (same) {
            const ip = normalizeExitIp(body)
            if (ip !== null) {
              result.exitIp = ip
              result.exitIpEndpoint = exitIpEndpoint
            }
          }
        }
        handshake.socket.destroy()
        return result
      } catch (error) {
        handshake.socket.destroy()
        const message = error instanceof Error ? error.message : String(error)
        return {
          ...base,
          verifyStatusCode,
          status: 'dead',
          latencyMs: null,
          targetRttMs: null,
          exitIp: null,
          errorCode: /超时/.test(message) ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
          errorMessage: `检测网站访问失败：${message}`
        }
      }
    }

    if (detectExitIp && parsed) {
      try {
        const { body, rttMs, status } = await httpGetThroughTunnel(handshake.socket, parsed, timeoutMs, false)
        if (status !== 200) {
          throw new Error(`出口 IP 端点返回 HTTP ${status}`)
        }
        const ip = normalizeExitIp(body)
        if (ip === null) {
          result.errorCode = 'INVALID_PROXY_CONFIG'
          result.errorMessage = '出口 IP 端点返回内容不是合法 IP'
        } else {
          result.exitIp = ip
          result.targetRttMs = rttMs
        }
      } catch (error) {
        // 代理本身已确认可用；出口 IP 检测失败如实标注
        const message = error instanceof Error ? error.message : String(error)
        if (/超时/.test(message)) {
          result.errorCode = 'UPSTREAM_TIMEOUT'
        } else {
          result.errorCode = 'UPSTREAM_UNREACHABLE'
        }
        result.errorMessage = `出口 IP 检测失败：${message}`
      }
    }
    handshake.socket.destroy()
    return result
  } catch (error) {
    const isHandshakeError = error instanceof HandshakeError
    const classification = isHandshakeError
      ? error.classification
      : HANDSHAKE_ERROR_CLASSES.UPSTREAM_UNREACHABLE
    const message = error instanceof Error ? error.message : String(error)
    return {
      ...base,
      status: 'dead',
      latencyMs: null,
      targetRttMs: null,
      exitIp: null,
      errorCode: CLASS_TO_CODE[classification],
      errorMessage: message
    }
  }
}
