/**
 * 安全抓取器（TASK 08）。
 *
 * 设计要点：
 * - 每一跳重定向都重新走 SSRF 校验（规格 §2.5：每次重定向都重新校验目标）。
 * - 防 DNS rebinding：校验通过后把 socket 直接钉到已校验的 IP 上连接
 *   （Host 头保持原域名，TLS SNI/证书校验仍用原域名）。
 * - 限制：重定向次数、总超时、响应体大小上限。
 * - 跨源重定向时丢弃 Authorization / Cookie 等敏感头。
 * - unsafeAllowPrivateTargets 系列选项仅供单元测试连接本地 mock 服务器，业务代码禁止使用。
 */
import * as http from 'node:http'
import * as https from 'node:https'
import { assertSafeTarget, resolveHost, SsrfBlockedError, type ResolvedTarget } from './ssrf'

export interface FetchLimits {
  maxRedirects: number
  totalTimeoutMs: number
  maxResponseBytes: number
}

export const DEFAULT_LIMITS: FetchLimits = {
  maxRedirects: 3,
  totalTimeoutMs: 30_000,
  maxResponseBytes: 2 * 1024 * 1024
}

export interface SafeFetchOptions {
  method?: 'GET' | 'POST' | 'HEAD'
  headers?: Record<string, string>
  body?: string
  limits?: Partial<FetchLimits>
  /** 取消信号（source_stop 用）。 */
  signal?: AbortSignal
  /** 仅测试：允许私网目标（连本地 mock 服务器）。 */
  unsafeAllowPrivateTargets?: boolean
  /** 仅测试：注入自定义 DNS 解析（配合私网放行使用）。 */
  unsafeResolveOverride?: (hostname: string) => Promise<string[]>
}

export interface SafeFetchResult {
  status: number
  headers: Record<string, string>
  body: string
  bytes: number
  redirectCount: number
  finalUrl: string
}

const SENSITIVE_HEADERS = ['authorization', 'cookie', 'x-api-key', 'proxy-authorization']

export class BodyTooLargeError extends Error {
  constructor() {
    super('响应体超过大小上限')
    this.name = 'BodyTooLargeError'
  }
}

function parseUrl(rawUrl: string): { protocol: string; hostname: string; port: number; pathname: string; search: string } {
  const parsed = new URL(rawUrl)
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new SsrfBlockedError(`协议不允许（${parsed.protocol}）`, rawUrl)
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  return {
    protocol: parsed.protocol,
    hostname,
    port: parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80,
    pathname: parsed.pathname,
    search: parsed.search
  }
}

/** 严格路径：完整 SSRF 校验。 */
async function resolveStrict(rawUrl: string): Promise<ResolvedTarget> {
  return assertSafeTarget(rawUrl)
}

/** 测试路径：只校验协议与格式，私网放行（连本地 mock 服务器用）。 */
async function resolveLenient(rawUrl: string, override?: (hostname: string) => Promise<string[]>): Promise<ResolvedTarget> {
  const base = parseUrl(rawUrl)
  const addresses = override ? await override(base.hostname) : await resolveHost(base.hostname)
  if (addresses.length === 0) {
    throw new SsrfBlockedError('DNS 解析结果为空', base.hostname)
  }
  return { ...base, addresses }
}

function connectOnce(
  target: ResolvedTarget,
  secure: boolean,
  method: 'GET' | 'POST' | 'HEAD',
  headers: Record<string, string>,
  body: string | undefined,
  limits: FetchLimits,
  deadline: number,
  signal?: AbortSignal
): Promise<{ status: number; headers: Record<string, string>; body: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    // 不使用 request.setTimeout：自定义 lookup（钉 IP 防 DNS rebinding）下 Node 会把
    // 连接阶段的空闲超时截短到约 5s，导致 20s 总超时被误报为「抓取总超时」。
    // 用显式 deadline 定时器统一约束连接 + 响应全过程。
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    const clearTimeoutTimer = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
    }
    const transport = secure ? https : http
    const finalHeaders: Record<string, string> = {
      ...headers,
      host: target.port === (secure ? 443 : 80) ? target.hostname : `${target.hostname}:${target.port}`
    }
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      finalHeaders['content-length'] = String(Buffer.byteLength(body))
    }

    const request = transport.request(
      {
        // 钉死到已校验 IP，防校验后 DNS 换址（rebinding）
        host: target.addresses[0],
        port: target.port,
        path: `${target.pathname || '/'}${target.search || ''}`,
        method,
        headers: finalHeaders,
        servername: secure ? target.hostname : undefined,
        // lookup 不再走 DNS：直接返回已校验地址
        lookup: (
          _hostname: string,
          _opts: unknown,
          callback: (error: NodeJS.ErrnoException | null, address: string, family: number) => void
        ) => {
          process.nextTick(() => callback(null, target.addresses[0], target.addresses[0].includes(':') ? 6 : 4))
        }
      } as https.RequestOptions,
      (response) => {
        const chunks: Buffer[] = []
        let total = 0
        response.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > limits.maxResponseBytes) {
            request.destroy(new BodyTooLargeError())
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => {
          clearTimeoutTimer()
          resolve({
            status: response.statusCode ?? 0,
            headers: Object.fromEntries(
              Object.entries(response.headers).map(([key, value]) => [
                key,
                Array.isArray(value) ? value.join(', ') : String(value ?? '')
              ])
            ),
            body: Buffer.concat(chunks).toString('utf8'),
            bytes: total
          })
        })
        response.on('error', (error) => {
          clearTimeoutTimer()
          reject(error)
        })
      }
    )

    timeoutTimer = setTimeout(() => {
      request.destroy(new Error('抓取总超时'))
    }, Math.max(1, deadline - Date.now()))
    if (signal) {
      if (signal.aborted) {
        clearTimeoutTimer()
        request.destroy(new Error('已取消'))
        reject(new Error('已取消'))
        return
      }
      signal.addEventListener('abort', () => {
        clearTimeoutTimer()
        request.destroy(new Error('已取消'))
        reject(new Error('已取消'))
      }, { once: true })
    }
    request.on('error', (error) => {
      clearTimeoutTimer()
      reject(error)
    })
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      request.write(body)
    }
    request.end()
  })
}

/** 带重定向复检的安全抓取入口。 */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const limits: FetchLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const deadline = Date.now() + limits.totalTimeoutMs
  let currentUrl = rawUrl
  let method: 'GET' | 'POST' | 'HEAD' = options.method ?? 'GET'
  let body = options.body
  // 敏感头单独跟踪，跨源重定向时丢弃
  let sensitive: Record<string, string> = {}
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    if (SENSITIVE_HEADERS.includes(key.toLowerCase())) sensitive[key] = value
  }
  const plain = Object.fromEntries(
    Object.entries(options.headers ?? {}).filter(([key]) => !SENSITIVE_HEADERS.includes(key.toLowerCase()))
  )
  let redirectCount = 0

  for (;;) {
    if (options.signal?.aborted) throw new Error('已取消')
    if (Date.now() > deadline) throw new Error('抓取总超时')

    const target = options.unsafeAllowPrivateTargets
      ? await resolveLenient(currentUrl, options.unsafeResolveOverride)
      : await resolveStrict(currentUrl)
    const secure = target.protocol === 'https:'
    const hop = await connectOnce(target, secure, method, { ...plain, ...sensitive }, body, limits, deadline, options.signal)

    if (hop.status >= 300 && hop.status < 400 && hop.headers.location) {
      if (redirectCount >= limits.maxRedirects) {
        throw new Error(`重定向次数超过上限（${limits.maxRedirects}）`)
      }
      redirectCount += 1
      const next = new URL(hop.headers.location, currentUrl)
      if (next.origin !== new URL(currentUrl).origin) {
        // 跨源：丢敏感头与请求体
        sensitive = {}
        body = undefined
      }
      if (
        hop.status === 303 ||
        (hop.status === 301 && method === 'POST') ||
        (hop.status === 302 && method === 'POST')
      ) {
        method = 'GET'
        body = undefined
      }
      currentUrl = next.toString()
      continue
    }

    return {
      status: hop.status,
      headers: hop.headers,
      body: hop.body,
      bytes: hop.bytes,
      redirectCount,
      finalUrl: currentUrl
    }
  }
}
