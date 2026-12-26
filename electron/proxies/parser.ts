/**
 * 代理导入解析器（规格 §9.1 proxy_import / TASK 02）。
 * 支持 TXT / CSV / JSON 三种格式。
 * 解析错误信息不得包含密码（只报告行号与字段级原因）。
 */
import type { ProxyProtocol } from './model'
import { isValidHost, isValidPort, normalizeProtocol, PROTOCOLS } from './model'

export interface ParsedEntry {
  line: number
  protocol: ProxyProtocol | null
  host: string
  port: number | null
  username: string | null
  password: string | null
  name: string | null
  country: string | null
  region: string | null
  remark: string | null
}

export interface ParseIssue {
  line: number
  message: string
}

export interface ParseResult {
  entries: ParsedEntry[]
  issues: ParseIssue[]
}

const DEFAULT_PROTOCOL: ProxyProtocol = 'http'

/** 拆分 host:port，支持 [IPv6]:port 方括号形式。 */
function splitHostPort(value: string): { host: string; port: number } | null {
  const bracket = value.match(/^\[([0-9a-fA-F:]+)\]:(\d+)$/)
  if (bracket) {
    const port = Number(bracket[2])
    // 统一存储不带方括号的裸 IPv6 地址
    return isValidPort(port) ? { host: bracket[1], port } : null
  }
  const idx = value.lastIndexOf(':')
  if (idx <= 0) return null
  const host = value.slice(0, idx)
  const port = Number(value.slice(idx + 1))
  if (!isValidHost(host) || !isValidPort(port)) return null
  return { host, port }
}

/** 按最后一个 '@' 拆出认证段（主机名不含 '@'，密码中允许出现 '@'）。 */
function splitAuthPrefix(value: string): { auth: string | null; rest: string } {
  const at = value.lastIndexOf('@')
  if (at <= 0) return { auth: null, rest: value }
  const auth = decodeURIComponentSafe(value.slice(0, at))
  const rest = value.slice(at + 1)
  // rest 必须形如 host[:port]，否则视为无认证段（例如普通路径文本）
  return rest.includes('/') ? { auth: null, rest: value } : { auth, rest }
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function makeEntry(
  line: number,
  protocol: ProxyProtocol,
  host: string,
  port: number,
  username: string | null,
  password: string | null,
  extra: Partial<ParsedEntry> = {}
): ParsedEntry {
  return {
    line,
    protocol,
    host,
    port,
    username,
    password,
    name: extra.name ?? null,
    country: extra.country ?? null,
    region: extra.region ?? null,
    remark: extra.remark ?? null
  }
}

/** TXT：每行一条，支持多种常见写法。 */
export function parseTxt(content: string): ParseResult {
  const entries: ParsedEntry[] = []
  const issues: ParseIssue[] = []

  const lines = content.split(/\r?\n/)
  lines.forEach((rawLine, i) => {
    const line = i + 1
    const text = rawLine.trim()
    if (text.length === 0 || text.startsWith('#') || text.startsWith('//')) return

    // protocol://user:pass@host:port / protocol://host:port
    const schemeMatch = text.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/)
    if (schemeMatch) {
      const protocol = normalizeProtocol(schemeMatch[1])
      if (!protocol) {
        issues.push({ line, message: `未知协议 ${schemeMatch[1]}` })
        return
      }
      const { auth, rest } = splitAuthPrefix(schemeMatch[2])
      const hp = splitHostPort(rest)
      if (!hp) {
        issues.push({ line, message: '地址格式应为 protocol://[user:pass@]host:port' })
        return
      }
      let username: string | null = null
      let password: string | null = null
      if (auth) {
        const colon = auth.indexOf(':')
        username = colon >= 0 ? auth.slice(0, colon) : auth
        password = colon >= 0 ? auth.slice(colon + 1) : null
      }
      entries.push(makeEntry(line, protocol, hp.host, hp.port, username, password))
      return
    }

    // host:port:user:pass（IPv6 必须带方括号，否则按 host:port 解析）
    const parts = text.split(':')
    if (parts.length === 4) {
      const hp = splitHostPort(`${parts[0]}:${parts[1]}`)
      if (hp) {
        entries.push(makeEntry(line, DEFAULT_PROTOCOL, hp.host, hp.port, parts[2] || null, parts[3] || null))
        return
      }
    }

    // [user:pass@]host:port
    const { auth, rest } = splitAuthPrefix(text)
    const hp = splitHostPort(rest)
    if (hp) {
      let username: string | null = null
      let password: string | null = null
      if (auth) {
        const colon = auth.indexOf(':')
        username = colon >= 0 ? auth.slice(0, colon) : auth
        password = colon >= 0 ? auth.slice(colon + 1) : null
      }
      entries.push(makeEntry(line, DEFAULT_PROTOCOL, hp.host, hp.port, username, password))
      return
    }

    issues.push({ line, message: '无法识别的行格式' })
  })

  return { entries, issues }
}

/* ------------------------------------------------------------------ */
/* CSV                                                                  */
/* ------------------------------------------------------------------ */

const COLUMN_ALIASES: Record<string, keyof ParsedEntry> = {
  protocol: 'protocol',
  scheme: 'protocol',
  host: 'host',
  server: 'host',
  ip: 'host',
  port: 'port',
  username: 'username',
  user: 'username',
  login: 'username',
  password: 'password',
  pass: 'password',
  pwd: 'password',
  name: 'name',
  title: 'name',
  country: 'country',
  region: 'region',
  area: 'region',
  remark: 'remark',
  note: 'remark'
}

/** 解析单行 CSV（支持双引号包裹与逗号转义 ""）。 */
function splitCsvLine(line: string): string[] {
  const fields: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        current += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      fields.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  fields.push(current)
  return fields.map((f) => f.trim())
}

export function parseCsv(content: string): ParseResult {
  const entries: ParsedEntry[] = []
  const issues: ParseIssue[] = []
  const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0)
  if (lines.length === 0) return { entries, issues }

  const headers = splitCsvLine(lines[0]).map((h) => h.toLowerCase())
  const mapping: Array<keyof ParsedEntry | null> = headers.map((h) => COLUMN_ALIASES[h] ?? null)
  if (!mapping.includes('host') || !mapping.includes('port')) {
    issues.push({ line: 1, message: 'CSV 表头必须包含 host 与 port 列' })
    return { entries, issues }
  }

  lines.slice(1).forEach((rawLine, i) => {
    const line = i + 2
    const fields = splitCsvLine(rawLine)
    const row: Partial<Record<keyof ParsedEntry, string>> = {}
    mapping.forEach((key, idx) => {
      if (key && fields[idx] !== undefined && fields[idx].length > 0) {
        row[key] = fields[idx]
      }
    })

    const hp = row.port !== undefined ? splitHostPort(`${row.host}:${row.port}`) : null
    if (!row.host || !hp) {
      issues.push({ line, message: 'host/port 无效' })
      return
    }
    const protocol = normalizeProtocol(row.protocol) ?? DEFAULT_PROTOCOL
    entries.push(
      makeEntry(
        line,
        protocol,
        hp.host,
        hp.port,
        row.username ?? null,
        row.password ?? null,
        {
          name: row.name ?? null,
          country: row.country ?? null,
          region: row.region ?? null,
          remark: row.remark ?? null
        }
      )
    )
  })

  return { entries, issues }
}

/* ------------------------------------------------------------------ */
/* JSON                                                                 */
/* ------------------------------------------------------------------ */

interface RawJsonProxy {
  protocol?: unknown
  host?: unknown
  port?: unknown
  username?: unknown
  password?: unknown
  name?: unknown
  country?: unknown
  region?: unknown
  remark?: unknown
}

export function parseJson(content: string): ParseResult {
  const entries: ParsedEntry[] = []
  const issues: ParseIssue[] = []

  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (error) {
    return { entries, issues: [{ line: 0, message: 'JSON 解析失败：不是合法的 JSON' }] }
  }

  const list: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
  list.forEach((item, i) => {
    const line = i + 1
    if (typeof item !== 'object' || item === null) {
      issues.push({ line, message: '条目必须是对象' })
      return
    }
    const raw = item as RawJsonProxy
    const host = typeof raw.host === 'string' ? raw.host.trim() : ''
    const port = typeof raw.port === 'number' ? raw.port : Number(raw.port)
    if (!isValidHost(host) || !isValidPort(port)) {
      issues.push({ line, message: 'host/port 无效' })
      return
    }
    const protocol = normalizeProtocol(raw.protocol) ?? DEFAULT_PROTOCOL
    entries.push(
      makeEntry(line, protocol, host, port,
        typeof raw.username === 'string' && raw.username.length > 0 ? raw.username : null,
        typeof raw.password === 'string' && raw.password.length > 0 ? raw.password : null,
        {
          name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : null,
          country: typeof raw.country === 'string' && raw.country.length > 0 ? raw.country : null,
          region: typeof raw.region === 'string' && raw.region.length > 0 ? raw.region : null,
          remark: typeof raw.remark === 'string' && raw.remark.length > 0 ? raw.remark : null
        }
      )
    )
  })

  return { entries, issues }
}

/* ------------------------------------------------------------------ */

export type ImportFormat = 'txt' | 'csv' | 'json'

export function parseImportContent(format: ImportFormat, content: string): ParseResult {
  switch (format) {
    case 'txt':
      return parseTxt(content)
    case 'csv':
      return parseCsv(content)
    case 'json':
      return parseJson(content)
  }
}

/** 从解析结果统计支持的协议分布（用于导入摘要，不含任何凭据）。 */
export function summarizeProtocols(entries: ParsedEntry[]): Record<string, number> {
  const stats: Record<string, number> = {}
  for (const p of PROTOCOLS) stats[p] = 0
  for (const entry of entries) {
    if (entry.protocol) stats[entry.protocol]++
    else stats.unrecognized = (stats.unrecognized ?? 0) + 1
  }
  return stats
}
