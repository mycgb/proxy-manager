/**
 * 代理模型与校验（规格 §8.1 proxies / TASK 02）。
 * 纯函数、无 IO，便于单测；所有用户输入在此校验后才允许进入数据库。
 */

export const PROTOCOLS = ['http', 'https', 'socks4', 'socks4a', 'socks5'] as const
export type ProxyProtocol = (typeof PROTOCOLS)[number]

export const PROXY_STATUSES = ['unknown', 'alive', 'dead', 'checking'] as const
export type ProxyStatus = (typeof PROXY_STATUSES)[number]

export interface ProxyRecord {
  id: string
  name: string
  protocol: ProxyProtocol
  host: string
  port: number
  credential_ref: string | null
  country: string | null
  region: string | null
  status: ProxyStatus
  latency_ms: number | null
  exit_ip: string | null
  source_id: string | null
  group_id: string | null
  remark: string | null
  created_at: string
  updated_at: string
  last_checked_at: string | null
  group_name?: string | null
  has_credentials?: boolean
}

export interface ProxyInput {
  name?: string
  protocol: ProxyProtocol
  host: string
  port: number
  username?: string
  password?: string
  country?: string
  region?: string
  group_id?: string
  source_id?: string
  remark?: string
}

export const LIMITS = {
  name: 100,
  host: 255,
  country: 50,
  region: 100,
  remark: 500,
  username: 128,
  password: 256,
  maxBatch: 500
} as const

/** 是否为合法端口（1-65535）。 */
export function isValidPort(port: unknown): port is number {
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
  )
}

/** 是否为合法主机名：IPv4 / IPv6（含方括号）/ 域名。 */
export function isValidHost(host: unknown): host is string {
  if (typeof host !== 'string' || host.length === 0 || host.length > LIMITS.host) {
    return false
  }
  const value = host.trim()
  if (value !== host) return false
  if (/^\[?[0-9a-fA-F:]+\]?$/.test(value)) return true // IPv6（可带方括号）
  if (/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(value)) {
    // IPv4 每段 0-255
    return value.split('.').every((seg) => Number(seg) <= 255)
  }
  // 域名：字母数字连字符点号，不以连字符开头结尾
  return /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/.test(value)
}

export function normalizeProtocol(value: unknown): ProxyProtocol | null {
  if (typeof value !== 'string') return null
  const raw = value.trim().toLowerCase()
  return PROTOCOLS.find((p) => p === raw) ?? null
}

export interface ValidationResult {
  valid: boolean
  errors: string[]
  /** 规范化后的值（host 去空白、protocol 小写等）。 */
  normalized?: {
    name: string | null
    protocol: ProxyProtocol
    host: string
    port: number
    country: string | null
    region: string | null
    remark: string | null
    group_id: string | null
    source_id: string | null
    username: string | null
    password: string | null
  }
}

/**
 * 校验并规范化代理输入（创建时使用全量校验；
 * 更新时由命令层先合并旧记录再调用本函数）。
 */
export function validateProxyInput(input: Partial<ProxyInput>): ValidationResult {
  const errors: string[] = []

  const protocol = normalizeProtocol(input.protocol)
  if (!protocol) {
    errors.push(`protocol 必须是 ${PROTOCOLS.join('/')} 之一`)
  }

  if (!isValidHost(input.host)) {
    errors.push('host 不是合法的 IPv4 / IPv6 / 域名')
  }

  if (!isValidPort(input.port)) {
    errors.push('port 必须是 1-65535 的整数')
  }

  const name = clampString(input.name, LIMITS.name)
  const country = clampString(input.country, LIMITS.country)
  const region = clampString(input.region, LIMITS.region)
  const remark = clampString(input.remark, LIMITS.remark)
  const username = clampString(input.username, LIMITS.username)
  const password = clampString(input.password, LIMITS.password)

  if (input.group_id !== undefined && input.group_id !== null && typeof input.group_id !== 'string') {
    errors.push('group_id 必须是字符串')
  }
  if (input.source_id !== undefined && input.source_id !== null && typeof input.source_id !== 'string') {
    errors.push('source_id 必须是字符串')
  }

  if (errors.length > 0 || !protocol || !isValidHost(input.host) || !isValidPort(input.port)) {
    return { valid: false, errors }
  }

  return {
    valid: true,
    errors: [],
    normalized: {
      name: name ?? null,
      protocol,
      host: (input.host as string).trim(),
      port: input.port as number,
      country: country ?? null,
      region: region ?? null,
      remark: remark ?? null,
      group_id: input.group_id ? String(input.group_id) : null,
      source_id: input.source_id ? String(input.source_id) : null,
      username: username ?? null,
      password: password ?? null
    }
  }
}

/** 截断到最大长度并去除首尾空白；空值返回 null。 */
export function clampString(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return String(value).slice(0, max)
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return trimmed.slice(0, max)
}

/** 生成默认显示名称：protocol://host:port。 */
export function defaultProxyName(protocol: ProxyProtocol, host: string, port: number): string {
  return `${protocol}://${host}:${port}`
}
