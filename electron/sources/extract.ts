/**
 * 采集内容 → 代理条目提取（TASK 08）。
 *
 * 复用 TASK 02 的 proxies/parser：txt/csv/json 语义完全一致，
 * 这里只增加「格式自动识别」与「网页文本 / 自定义正则提取」。
 */
import { normalizeProtocol } from '../proxies/model'
import { parseCsv, parseImportContent, parseJson, parseTxt, type ImportFormat, type ParseResult } from '../proxies/parser'

export interface ParserConfig {
  /** auto：自动识别；html_regex：按自定义正则从 HTML/文本中提取。 */
  mode?: 'auto' | 'txt' | 'csv' | 'json' | 'html_regex'
  /** html_regex 模式下的正则（含命名组 protocol/host/port 或 1-3 号捕获组）。 */
  pattern?: string
}

/** 去掉 script/style 后剥离 HTML 标签（块级标签换成换行，保持每单元格独立成行）。 */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
}

/** 格式自动识别。 */
export function detectFormat(content: string): ImportFormat {
  const trimmed = content.trim()
  if (!trimmed) return 'txt'
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json'
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? ''
  // CSV：首行是表头（含协议/host/port 等关键字段名且带逗号）
  if (firstLine.includes(',') && /(protocol|scheme|host|ip|地址|端口|port)/i.test(firstLine) && !/\d+\.\d+\.\d+\.\d+/.test(firstLine)) {
    return 'csv'
  }
  return 'txt'
}

/** 自定义正则提取：支持命名组与位置组（1=host,2=port,3=protocol）。 */
function extractByPattern(content: string, pattern: string, lineBase: number): ParseResult {
  const issues: ParseResult['issues'] = []
  const entries: ParseResult['entries'] = []
  let regex: RegExp
  try {
    regex = new RegExp(pattern, 'g')
  } catch (error) {
    return {
      entries: [],
      issues: [{ line: 0, message: `正则无效：${(error as Error).message}` }]
    }
  }
  let index = 0
  for (const match of content.matchAll(regex)) {
    index += 1
    const groups = match.groups ?? {}
    const host = (groups.host ?? match[1])?.trim()
    const portRaw = groups.port ?? match[2]
    const protocol = groups.protocol ?? match[3]
    if (!host || !portRaw) continue
    const port = Number(portRaw)
    entries.push({
      line: lineBase + index,
      protocol: normalizeProtocol(String(protocol ?? 'http')),
      host,
      port: Number.isInteger(port) ? port : null,
      username: null,
      password: null,
      name: null,
      country: null,
      region: null,
      remark: null
    })
  }
  return { entries, issues }
}

/** 主入口：按配置把抓取内容转成代理条目。 */
export function extractProxies(content: string, config: ParserConfig = {}): ParseResult {
  const mode = config.mode ?? 'auto'
  if (mode === 'html_regex' && config.pattern) {
    return extractByPattern(content, config.pattern, 0)
  }
  if (mode === 'txt' || mode === 'csv' || mode === 'json') {
    return parseImportContent(mode, content)
  }
  // auto：网页先剥离标签再识别
  const looksHtml = /<html[\s>]|<body[\s>]|<table[\s>]|<div[\s>]/i.test(content.slice(0, 2000))
  const text = looksHtml ? stripHtml(content) : content
  const format = detectFormat(text)
  if (format === 'json') return parseJson(text)
  if (format === 'csv') return parseCsv(text)
  return parseTxt(text)
}
