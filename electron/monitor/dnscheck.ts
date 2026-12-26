/**
 * DNS 检测（TASK 09，规格 §2.6「DNS 检测结果」）。
 * 使用系统 DNS（node:dns）真实解析目标主机，记录解析结果、耗时与时间戳。
 * resolver 可注入便于测试；检测结果由命令层写入 network_events。
 */
import { Resolver } from 'node:dns/promises'

export interface DnsCheckItem {
  host: string
  ok: boolean
  /** IPv4 地址（A 记录）。 */
  ipv4: string[]
  /** IPv6 地址（AAAA 记录）。 */
  ipv6: string[]
  /** CNAME 链。 */
  cnames: string[]
  /** 解析总耗时毫秒。 */
  latency_ms: number
  error_code: string | null
  error_message: string | null
  /** 解析器标识（默认 system）。 */
  resolver: string
  checked_at: string
}

export interface DnsResolverLike {
  resolve4(host: string): Promise<string[]>
  resolve6(host: string): Promise<string[]>
  resolveCname(host: string): Promise<string[]>
}

/** 可注入的系统解析器。 */
function systemResolver(): DnsResolverLike {
  const r = new Resolver()
  return {
    resolve4: (host) => r.resolve4(host),
    resolve6: (host) => r.resolve6(host),
    resolveCname: (host) => r.resolveCname(host)
  }
}

const DEFAULT_TARGETS = ['www.baidu.com', 'github.com']

export async function runDnsCheck(
  hosts: string[],
  options: { resolver?: DnsResolverLike; timeoutMs?: number } = {}
): Promise<DnsCheckItem[]> {
  const targets = hosts.length > 0 ? hosts.slice(0, 10) : DEFAULT_TARGETS
  const resolver = options.resolver ?? systemResolver()
  const timeoutMs = Math.min(15000, Math.max(1000, options.timeoutMs ?? 6000))
  const results = await Promise.all(targets.map((host) => checkOne(host, resolver, timeoutMs)))
  return results
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('DNS 解析超时')), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function checkOne(host: string, resolver: DnsResolverLike, timeoutMs: number): Promise<DnsCheckItem> {
  const startedAt = Date.now()
  const base: Omit<DnsCheckItem, 'ok' | 'ipv4' | 'ipv6' | 'cnames' | 'latency_ms' | 'error_code' | 'error_message'> = {
    host,
    resolver: 'system',
    checked_at: new Date().toISOString()
  }
  try {
    const [ipv4, ipv6, cnames] = await Promise.all([
      withTimeout(resolver.resolve4(host), timeoutMs).catch(() => []),
      withTimeout(resolver.resolve6(host), timeoutMs).catch(() => []),
      withTimeout(resolver.resolveCname(host), timeoutMs).catch(() => [])
    ])
    const latencyMs = Date.now() - startedAt
    const ok = ipv4.length > 0 || ipv6.length > 0
    return {
      ...base,
      ok,
      ipv4,
      ipv6,
      cnames,
      latency_ms: latencyMs,
      error_code: ok ? null : 'DNS_NO_RECORD',
      error_message: ok ? null : '无 A/AAAA 记录（可能仅存在其他类型记录或被屏蔽）'
    }
  } catch (error) {
    return {
      ...base,
      ok: false,
      ipv4: [],
      ipv6: [],
      cnames: [],
      latency_ms: Date.now() - startedAt,
      error_code: 'DNS_LOOKUP_FAILED',
      error_message: error instanceof Error ? error.message : String(error)
    }
  }
}
