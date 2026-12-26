/**
 * SSRF 防护（TASK 08，规格 §2.5 安全要求 / §11）。
 *
 * 规则：
 * - 仅允许 http/https。
 * - 禁止主机名为 localhost / *.localhost / 纯数字或其他可疑形式。
 * - DNS 解析结果逐个校验（防 DNS rebinding：每次解析都重新校验）。
 * - 拒绝：回环、私网、链路本地（含云元数据 169.254.169.254）、
 *   组播、保留/文档地址、CGNAT、IPv4-mapped IPv6、0.0.0.0。
 * - 重定向的每一跳都要重新走完整校验（在 fetcher 中实现）。
 */
import { isIP } from 'node:net'
import { lookup as dnsLookup } from 'node:dns'

export class SsrfBlockedError extends Error {
  readonly code = 'SSRF_BLOCKED'
  readonly reason: string
  readonly target: string

  constructor(reason: string, target: string) {
    super(`SSRF 防护拦截：${reason}（目标 ${target}）`)
    this.name = 'SsrfBlockedError'
    this.reason = reason
    this.target = target
  }
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])

/** 解析后的目标：主机校验通过但 IP 校验在连接时进行。 */
export interface ResolvedTarget {
  protocol: string
  hostname: string
  port: number
  /** 允许连接的 IP 列表（DNS 全解析结果，全部通过校验）。 */
  addresses: string[]
  pathname: string
  search: string
}

/** 把 IP 字符串转成 32/128 位大整数（bigint），便于区间比较。 */
function ipToBigInt(ip: string): bigint | null {
  if (isIP(ip) === 4) {
    const parts = ip.split('.')
    let v = 0n
    for (const part of parts) {
      v = (v << 8n) | BigInt(Number(part))
    }
    return v
  }
  if (isIP(ip) === 6) {
    // 处理 IPv4-mapped IPv6（::ffff:a.b.c.d）
    const lower = ip.toLowerCase()
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) {
      return (0xffffn << 32n) | (ipToBigInt(mapped[1]) ?? 0n)
    }
    try {
      // 利用 URL 解析 IPv6 字面量为规范化形式
      const expanded = expandIPv6(lower)
      if (!expanded) return null
      let v = 0n
      for (const group of expanded) {
        v = (v << 16n) | BigInt(parseInt(group, 16))
      }
      return v
    } catch {
      return null
    }
  }
  return null
}

/** 展开 IPv6 为 8 组十六进制。 */
function expandIPv6(address: string): string[] | null {
  if (!address.includes(':')) return null
  const doubleColon = address.split('::')
  if (doubleColon.length > 2) return null
  const head = doubleColon[0] ? doubleColon[0].split(':') : []
  const tail = doubleColon.length === 2 && doubleColon[1] ? doubleColon[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (missing < 0) return null
  const groups = doubleColon.length === 2
    ? [...head, ...Array<string>(missing).fill('0'), ...tail]
    : head
  if (groups.length !== 8) return null
  return groups.map((g) => {
    if (!/^[0-9a-f]{1,4}$/.test(g)) throw new Error('bad group')
    return g.padStart(4, '0')
  })
}

interface IPv4Range {
  network: bigint
  bits: number
  reason: string
}

const IPV4_BLOCKED: IPv4Range[] = [
  { network: 0n, bits: 8, reason: '本网络地址（0.0.0.0/8）' },
  { network: 10n << 24n, bits: 8, reason: '私网地址（10.0.0.0/8）' },
  { network: 100n << 24n | 64n << 16n, bits: 10, reason: 'CGNAT 地址（100.64.0.0/10）' },
  { network: 127n << 24n, bits: 8, reason: '回环地址（127.0.0.0/8）' },
  { network: 169n << 24n | 254n << 16n, bits: 16, reason: '链路本地/云元数据地址（169.254.0.0/16）' },
  { network: 172n << 24n | 16n << 16n, bits: 12, reason: '私网地址（172.16.0.0/12）' },
  { network: 192n << 24n, bits: 24, reason: '保留地址（192.0.0.0/24）' },
  { network: 192n << 24n | 2n << 8n, bits: 24, reason: '文档地址（192.0.2.0/24）' },
  { network: 192n << 24n | 168n << 16n, bits: 16, reason: '私网地址（192.168.0.0/16）' },
  { network: 198n << 24n | 18n << 16n, bits: 15, reason: '基准测试地址（198.18.0.0/15）' },
  { network: 198n << 24n | 51n << 16n | 100n << 8n, bits: 24, reason: '文档地址（198.51.100.0/24）' },
  { network: 203n << 24n | 113n << 8n, bits: 24, reason: '文档地址（203.0.113.0/24）' },
  { network: 224n << 24n, bits: 4, reason: '组播/保留地址（224.0.0.0/4）' },
  { network: 240n << 24n, bits: 4, reason: '保留地址（240.0.0.0/4）' }
]

const IPV6_BLOCKED: Array<{ prefix: bigint; bits: number; reason: string }> = [
  { prefix: 0n, bits: 128, reason: '未指定地址（::）' },
  { prefix: 1n, bits: 128, reason: '回环地址（::1/128）' },
  { prefix: 0xffffn << 32n, bits: 96, reason: 'IPv4-mapped IPv6（::ffff:0:0/96）' },
  { prefix: 0xfe80n << 112n, bits: 10, reason: 'IPv6 链路本地（fe80::/10）' },
  { prefix: 0xfcn << 120n, bits: 7, reason: 'IPv6 私网（fc00::/7）' },
  { prefix: 0xff00n << 112n, bits: 8, reason: 'IPv6 组播（ff00::/8）' }
]

/** 校验单个 IP 是否为公网可 routable 地址。返回 null 表示通过，否则给拦截原因。 */
export function checkIp(ip: string): string | null {
  const value = ipToBigInt(ip)
  if (value === null) return `无法解析的 IP：${ip}`

  if (isIP(ip) === 4) {
    for (const range of IPV4_BLOCKED) {
      const size = 1n << BigInt(32 - range.bits)
      const mask = ~ (size - 1n) & 0xffffffffn
      if ((value & mask) === (range.network & mask)) return range.reason
    }
    return null
  }

  // IPv6（含 mapped 已折算成 96 位前缀）
  for (const range of IPV6_BLOCKED) {
    const shift = BigInt(128 - range.bits)
    if ((value >> shift) === (range.prefix >> shift)) {
      // mapped 段需要再按 IPv4 规则细查（::ffff:10.0.0.1 也算私网）
      if (range.bits === 96) {
        const v4 = value & 0xffffffffn
        const dotted = [
          (v4 >> 24n) & 0xffn,
          (v4 >> 16n) & 0xffn,
          (v4 >> 8n) & 0xffn,
          v4 & 0xffn
        ].map(Number).join('.')
        const v4Reason = checkIp(dotted)
        if (v4Reason) return `IPv4-mapped IPv6（${ip} → ${dotted}）：${v4Reason}`
        continue
      }
      return range.reason
    }
  }
  return null
}

/** 主机名是否被直接禁止（不查 DNS 就能判定的）。 */
function checkHostname(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return '本地主机名'
  }
  if (host === 'metadata.google.internal' || host.endsWith('.internal')) {
    return '内部域名'
  }
  // 裸 IP 直接走 IP 校验
  if (isIP(host)) {
    const reason = checkIp(host)
    if (reason) return reason
  }
  return null
}

/** 用系统 DNS 解析并校验全部结果。 */
export function resolveHost(hostname: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, family: 0 }, (error, addresses) => {
      if (error) {
        reject(new SsrfBlockedError(`DNS 解析失败：${(error as NodeJS.ErrnoException).code ?? error.message}`, hostname))
        return
      }
      resolve((addresses as Array<{ address: string }>).map((item) => item.address))
    })
  })
}

/**
 * 校验 URL 字符串：协议 + 主机名 + DNS 解析逐个 IP。
 * 通过后返回允许连接的地址列表。
 */
export async function assertSafeTarget(rawUrl: string): Promise<ResolvedTarget> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new SsrfBlockedError('URL 无法解析', rawUrl)
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new SsrfBlockedError(`协议不允许（${parsed.protocol}）`, rawUrl)
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  const hostnameReason = checkHostname(hostname)
  if (hostnameReason) {
    throw new SsrfBlockedError(hostnameReason, hostname)
  }
  const addresses = await resolveHost(hostname)
  if (addresses.length === 0) {
    throw new SsrfBlockedError('DNS 解析结果为空', hostname)
  }
  const allowed: string[] = []
  for (const address of addresses) {
    const reason = checkIp(address)
    if (reason) {
      throw new SsrfBlockedError(reason, `${hostname} → ${address}`)
    }
    allowed.push(address)
  }
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  return { protocol: parsed.protocol, hostname, port, addresses: allowed, pathname: parsed.pathname, search: parsed.search }
}
