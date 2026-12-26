/**
 * 代理来源采集命令（规格 §9.4 / TASK 08）。
 *
 * 覆盖：source_create/update/delete/list/test/run/stop/history/import_file。
 * 安全约束：
 * - 每次抓取的每一跳都走 SSRF 校验（SsrfBlockedError → SSRF_BLOCKED）。
 * - headers 中的凭据引用（cred:*）在抓取时才从密钥库解密，日志与历史不落明文。
 * - 历史记录含 final_url / bytes / 各类计数，保证"采集结果可追踪"。
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import type { CommandRegistry } from '../registry'
import { AppError, ErrorCode } from '../../shared/errors'
import type { AppState } from '../../app/state'
import { SsrfBlockedError } from '../../sources/ssrf'
import { safeFetch } from '../../sources/fetcher'
import { extractProxies, type ParserConfig } from '../../sources/extract'
import { parseSchedule, SourceScheduler, nextRunAt, type SourceSchedule } from '../../sources/scheduler'
import {
  defaultProxyName,
  isValidPort,
  validateProxyInput
} from '../../proxies/model'
import type { ParsedEntry } from '../../proxies/parser'
import { isCredentialRef } from '../../security/credentials'
import { recordNetworkEvent } from '../../monitor/events'
import { deleteProxyCascade } from './proxies'

const SOURCE_TYPES = ['website', 'api', 'file'] as const
const HTTP_METHODS = ['GET', 'POST', 'HEAD'] as const
const MAX_CONTENT_BYTES = 2 * 1024 * 1024
/** 手动/计划抓取与测试的默认超时与体积上限。 */
const RUN_LIMITS = { maxRedirects: 3, totalTimeoutMs: 20_000, maxResponseBytes: MAX_CONTENT_BYTES }

/**
 * 测试钩子：仅当该环境变量为 '1' 时允许私网目标（单元测试连本地 mock 服务器）。
 * 业务与打包环境不设置此变量，SSRF 拦截完整生效。
 */
function allowPrivateTargetsForTest(): boolean {
  return process.env.PROXY_MANAGER_SOURCE_ALLOW_PRIVATE === '1'
}

interface SourceRow {
  id: string
  name: string
  source_type: string
  url: string | null
  method: string | null
  headers_json: string | null
  body_template: string | null
  parser_config_json: string
  schedule_json: string | null
  enabled: number
  last_run_at: string | null
  last_status: string | null
  created_at: string
  updated_at: string
}

export interface SourceRecord {
  id: string
  name: string
  source_type: string
  url: string | null
  method: string
  headers: Record<string, string> | null
  body_template: string | null
  parser_config: ParserConfig
  schedule: SourceSchedule | null
  next_run_at: string | null
  enabled: boolean
  last_run_at: string | null
  last_status: string | null
  created_at: string
  updated_at: string
}

export interface FetchHistoryRecord {
  id: string
  source_id: string
  trigger: string
  status: string
  http_status: number | null
  bytes: number | null
  redirect_count: number | null
  final_url: string | null
  items_found: number
  items_imported: number
  items_duplicate: number
  items_invalid: number
  error_code: string | null
  error_message: string | null
  duration_ms: number
  started_at: string
  finished_at: string
}

function requireDb(state: AppState): DatabaseSync {
  const db = state.database
  if (!db) throw new AppError(ErrorCode.DB_ERROR, 'database is not initialized')
  return db
}

function nowIso(): string {
  return new Date().toISOString()
}

function rowToRecord(row: SourceRow): SourceRecord {
  let headers: Record<string, string> | null = null
  try {
    if (row.headers_json) headers = JSON.parse(row.headers_json) as Record<string, string>
  } catch {
    headers = null
  }
  let parserConfig: ParserConfig = {}
  try {
    parserConfig = JSON.parse(row.parser_config_json) as ParserConfig
  } catch {
    parserConfig = {}
  }
  const schedule = parseSchedule(row.schedule_json)
  return {
    id: row.id,
    name: row.name,
    source_type: row.source_type,
    url: row.url,
    method: row.method ?? 'GET',
    headers,
    body_template: row.body_template,
    parser_config: parserConfig,
    schedule,
    next_run_at: row.enabled && schedule ? nextRunAt(schedule, row.last_run_at) : null,
    enabled: row.enabled === 1,
    last_run_at: row.last_run_at,
    last_status: row.last_status,
    created_at: row.created_at,
    updated_at: row.updated_at
  }
}

function getSourceRow(db: DatabaseSync, id: string): SourceRow | undefined {
  return db.prepare('SELECT * FROM proxy_sources WHERE id = ?').get(id) as unknown as SourceRow | undefined
}

function requireSource(db: DatabaseSync, id: string): SourceRow {
  const row = getSourceRow(db, id)
  if (!row) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `来源不存在: ${id}`)
  return row
}

interface SourceInput {
  name?: unknown
  source_type?: unknown
  url?: unknown
  method?: unknown
  headers?: unknown
  body_template?: unknown
  parser_config?: unknown
  schedule?: unknown
  enabled?: unknown
}

/** 校验并规范化来源输入（用于 create / update）。 */
function normalizeSourceInput(input: SourceInput, existing?: SourceRow): Partial<SourceRow> & { headers_json?: string | null } {
  const out: Partial<SourceRow> & { headers_json?: string | null } = {}

  if (input.name !== undefined) {
    const name = String(input.name).trim()
    if (!name || name.length > 100) throw new AppError(ErrorCode.INVALID_ARGUMENT, 'name 必须为 1-100 个字符')
    out.name = name
  }

  if (input.source_type !== undefined) {
    const type = String(input.source_type)
    if (!(SOURCE_TYPES as readonly string[]).includes(type)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, `source_type 必须是 ${SOURCE_TYPES.join('/')}`)
    }
    out.source_type = type
  }

  if (input.url !== undefined) {
    const url = input.url === null ? null : String(input.url).trim()
    if (url) {
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new AppError(ErrorCode.INVALID_ARGUMENT, 'URL 无法解析')
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new AppError(ErrorCode.INVALID_ARGUMENT, 'URL 仅允许 http/https 协议')
      }
      if (!allowPrivateTargetsForTest()) {
        if (isIPv4(parsed.hostname) && /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(parsed.hostname)) {
          throw new AppError(ErrorCode.SSRF_BLOCKED, '目标地址属于私有/保留网段，禁止添加')
        }
        if (/^(localhost|.*\.localhost|.*\.internal|.*\.local)$/i.test(parsed.hostname)) {
          throw new AppError(ErrorCode.SSRF_BLOCKED, '目标主机名属于本地/内部域名，禁止添加')
        }
      }
      out.url = url
    } else {
      out.url = null
    }
  }

  if (input.method !== undefined) {
    const method = input.method === null ? null : String(input.method).toUpperCase()
    if (method && !(HTTP_METHODS as readonly string[]).includes(method)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, `method 必须是 ${HTTP_METHODS.join('/')}`)
    }
    out.method = method
  }

  if (input.headers !== undefined) {
    if (input.headers === null) {
      out.headers_json = null
    } else {
      if (typeof input.headers !== 'object' || Array.isArray(input.headers)) {
        throw new AppError(ErrorCode.INVALID_ARGUMENT, 'headers 必须是字符串对象')
      }
      for (const [key, value] of Object.entries(input.headers as Record<string, unknown>)) {
        if (!/^[\w-]+$/.test(key) || typeof value !== 'string') {
          throw new AppError(ErrorCode.INVALID_ARGUMENT, 'headers 键必须是字母数字下划线连字符，值必须是字符串')
        }
      }
      out.headers_json = JSON.stringify(input.headers)
    }
  }

  if (input.body_template !== undefined) {
    out.body_template = input.body_template === null ? null : String(input.body_template)
  }

  if (input.parser_config !== undefined) {
    if (typeof input.parser_config !== 'object' || input.parser_config === null) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'parser_config 必须是对象')
    }
    const config = input.parser_config as ParserConfig
    if (config.mode !== undefined && !['auto', 'txt', 'csv', 'json', 'html_regex'].includes(config.mode)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'parser_config.mode 不合法')
    }
    if (config.mode === 'html_regex' && !config.pattern) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'html_regex 模式必须提供 pattern')
    }
    out.parser_config_json = JSON.stringify(config)
  }

  if (input.schedule !== undefined) {
    if (input.schedule === null) {
      out.schedule_json = null
    } else {
      if (typeof input.schedule !== 'object') throw new AppError(ErrorCode.INVALID_ARGUMENT, 'schedule 必须是对象')
      const value = input.schedule as { type?: unknown; interval_minutes?: unknown }
      if (value.type !== 'interval' || typeof value.interval_minutes !== 'number' || value.interval_minutes <= 0 || value.interval_minutes > 1440) {
        throw new AppError(ErrorCode.INVALID_ARGUMENT, 'schedule 仅支持 interval 类型，interval_minutes 为 1-1440')
      }
      out.schedule_json = JSON.stringify({ type: 'interval', interval_minutes: value.interval_minutes })
    }
  }

  if (input.enabled !== undefined) {
    out.enabled = input.enabled === true ? 1 : 0
  }

  // 联合校验：website/api 必须有 URL
  const finalType = out.source_type ?? existing?.source_type
  const finalUrl = out.url !== undefined ? out.url : existing?.url ?? null
  if ((finalType === 'website' || finalType === 'api') && !finalUrl) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'website/api 类型来源必须提供 URL')
  }
  return out
}

function resolveHeaders(state: AppState, row: SourceRow): Record<string, string> {
  if (!row.headers_json) return {}
  let headers: Record<string, string>
  try {
    headers = JSON.parse(row.headers_json) as Record<string, string>
  } catch {
    return {}
  }
  const resolved: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (isCredentialRef(value)) {
      // 凭据引用在抓取时解密；解密失败不中断采集（不写入失败原因明文）
      const store = state.credentials
      if (store) {
        try {
          const secret = store.get(value)
          if (secret?.password) resolved[key] = secret.password
          continue
        } catch {
          state.logger.warn({ module: 'sources', event: 'header_credential_unavailable', header: key })
        }
      }
      continue
    }
    resolved[key] = value
  }
  return resolved
}

interface ImportCounts {
  found: number
  imported: number
  duplicate: number
  invalid: number
}

/** 把解析条目入库（与 proxy_import 相同的去重/校验/凭据策略）。 */
function importEntries(state: AppState, db: DatabaseSync, entries: ParsedEntry[], sourceId: string | null): ImportCounts {
  const counts: ImportCounts = { found: entries.length, imported: 0, duplicate: 0, invalid: 0 }
  const seen = new Set<string>()
  const now = nowIso()

  for (const entry of entries) {
    const key = `${entry.protocol ?? 'http'}://${entry.host}:${entry.port}`
    if (seen.has(key)) {
      counts.duplicate++
      continue
    }
    seen.add(key)

    const validation = validateProxyInput({
      protocol: entry.protocol ?? 'http',
      host: entry.host,
      port: entry.port !== null && isValidPort(entry.port) ? entry.port : undefined,
      name: entry.name ?? undefined,
      country: entry.country ?? undefined,
      region: entry.region ?? undefined,
      remark: entry.remark ?? undefined,
      username: entry.username ?? undefined,
      password: entry.password ?? undefined
    })
    if (!validation.valid || !validation.normalized || validation.normalized.port === undefined) {
      counts.invalid++
      continue
    }
    const n = validation.normalized

    const dup = db
      .prepare('SELECT id FROM proxies WHERE protocol = ? AND host = ? AND port = ?')
      .get(n.protocol, n.host, n.port)
    if (dup) {
      counts.duplicate++
      continue
    }

    const id = randomUUID()
    let credentialRef: string | null = null
    if (n.password !== null) {
      const store = state.credentials
      if (store) {
        credentialRef = store.set({ username: n.username ?? '', password: n.password })
      }
    }
    db.prepare(
      `INSERT INTO proxies (id, name, protocol, host, port, credential_ref, country, region,
        status, source_id, group_id, remark, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, NULL, ?, ?, ?)`
    ).run(
      id,
      n.name ?? defaultProxyName(n.protocol, n.host, n.port),
      n.protocol,
      n.host,
      n.port,
      credentialRef,
      n.country,
      n.region,
      sourceId,
      n.remark,
      now,
      now
    )
    counts.imported++
  }
  return counts
}

/** 同 host:port 多协议时优先保留功能更全的协议。 */
const PROTOCOL_PRIORITY: Record<string, number> = {
  socks5: 5,
  socks4a: 4,
  socks4: 3,
  https: 2,
  http: 1
}

interface StoredProxyRow {
  id: string
  protocol: string
  host: string
  port: number
  credential_ref: string | null
  group_id: string | null
  remark: string | null
  status: string
  source_id: string | null
}

/**
 * 按 host:port 去重的全量同步（用于「更新代理」）：
 * - 解析结果中同 host:port 只保留一条（优先 socks5 > socks4 > http）
 * - 与库内所有来源按 host:port 比对，已存在则保留原记录（不覆盖检测状态/凭据/分组）
 * - 清理该来源中已不在最新数据的过期节点，但保护用户录入/分组/备注/可用/在用节点
 */
function syncEntries(
  state: AppState,
  db: DatabaseSync,
  entries: ParsedEntry[],
  sourceId: string
): ImportCounts & { removed: number } {
  const counts: ImportCounts & { removed: number } = {
    found: entries.length, imported: 0, duplicate: 0, invalid: 0, removed: 0
  }
  const deletedIds = new Set<string>()
  const now = nowIso()

  const candidates: Array<{
    n: NonNullable<ReturnType<typeof validateProxyInput>['normalized']>
    priority: number
  }> = []
  for (const entry of entries) {
    const validation = validateProxyInput({
      protocol: entry.protocol ?? 'http',
      host: entry.host,
      port: entry.port !== null && isValidPort(entry.port) ? entry.port : undefined,
      name: entry.name ?? undefined,
      country: entry.country ?? undefined,
      region: entry.region ?? undefined,
      remark: entry.remark ?? undefined,
      username: entry.username ?? undefined,
      password: entry.password ?? undefined
    })
    if (!validation.valid || !validation.normalized || validation.normalized.port === undefined) {
      counts.invalid++
      continue
    }
    candidates.push({
      n: validation.normalized,
      priority: PROTOCOL_PRIORITY[validation.normalized.protocol] ?? 0
    })
  }

  const byEndpoint = new Map<string, { n: typeof candidates[number]['n'] }>()
  for (const cand of candidates) {
    const key = `${cand.n.host}:${cand.n.port}`
    const prev = byEndpoint.get(key)
    if (prev) {
      counts.duplicate++
      if (cand.priority > (PROTOCOL_PRIORITY[prev.n.protocol] ?? 0)) {
        byEndpoint.set(key, { n: cand.n })
      }
    } else {
      byEndpoint.set(key, { n: cand.n })
    }
  }

  const existingRows = db
    .prepare('SELECT id, protocol, host, port, credential_ref, group_id, remark, status, source_id FROM proxies')
    .all() as unknown as StoredProxyRow[]
  const existingKeys = new Set(existingRows.map((row) => `${row.host}:${row.port}`))

  for (const { n } of byEndpoint.values()) {
    const key = `${n.host}:${n.port}`
    if (existingKeys.has(key)) {
      counts.duplicate++
      continue
    }
    const id = randomUUID()
    let credentialRef: string | null = null
    if (n.password !== null) {
      const store = state.credentials
      if (store) credentialRef = store.set({ username: n.username ?? '', password: n.password })
    }
    db.prepare(
      `INSERT INTO proxies (id, name, protocol, host, port, credential_ref, country, region,
        status, source_id, group_id, remark, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, NULL, ?, ?, ?)`
    ).run(
      id,
      n.name ?? defaultProxyName(n.protocol, n.host, n.port),
      n.protocol,
      n.host,
      n.port,
      credentialRef,
      n.country,
      n.region,
      sourceId,
      n.remark,
      now,
      now
    )
    existingKeys.add(key)
    counts.imported++
  }

  const canRemove = (row: StoredProxyRow, allowAlive: boolean): boolean =>
    !row.credential_ref && !row.group_id && !row.remark && (allowAlive || row.status !== 'alive')
  const removeRow = (row: StoredProxyRow, allowAlive = false): void => {
    if (!canRemove(row, allowAlive)) return
    try {
      deleteProxyCascade(state, db, row.id)
      deletedIds.add(row.id)
      counts.removed++
    } catch {
      // 被路由/活跃会话引用（PROXY_IN_USE）→ 保留，不中断同步
    }
  }

  for (const row of existingRows) {
    if (row.source_id !== sourceId) continue
    if (byEndpoint.has(`${row.host}:${row.port}`)) continue
    removeRow(row)
  }

  // 合并库内同 host:port 的历史多协议重复：保留用户数据/可用/高优先级协议，删掉冗余项
  const grouped = new Map<string, StoredProxyRow[]>()
  for (const row of existingRows) {
    if (row.source_id !== sourceId || deletedIds.has(row.id)) continue
    const key = `${row.host}:${row.port}`
    const list = grouped.get(key)
    if (list) list.push(row)
    else grouped.set(key, [row])
  }
  for (const list of grouped.values()) {
    if (list.length < 2) continue
    const keeper = [...list].sort((a, b) => proxyKeepScore(b) - proxyKeepScore(a))[0]
    for (const row of list) {
      if (row.id !== keeper.id) removeRow(row, keeper.status === 'alive')
    }
  }
  return counts
}

/** 合并同 host:port 重复时的保留优先级：用户数据 > 可用状态 > 协议能力。 */
function proxyKeepScore(row: StoredProxyRow): number {
  let score = (PROTOCOL_PRIORITY[row.protocol] ?? 0) * 10
  if (row.credential_ref) score += 10000
  if (row.group_id) score += 5000
  if (row.remark) score += 2000
  if (row.status === 'alive') score += 1000
  if (row.status === 'checking') score += 800
  return score
}

/** 仅对本次请求追加时间戳参数绕过 CDN 缓存，不修改数据库里的来源 URL。 */
function appendCacheBust(raw: string): string {
  try {
    const url = new URL(raw)
    url.searchParams.set('_cb', String(Date.now()))
    return url.toString()
  } catch {
    return raw
  }
}

export interface SourceRunSummary {
  source_id: string
  trigger: string
  status: 'success' | 'partial' | 'failed' | 'blocked'
  http_status: number | null
  bytes: number | null
  redirect_count: number | null
  final_url: string | null
  items_found: number
  items_imported: number
  items_duplicate: number
  items_invalid: number
  /** 仅 dedup_replace 同步模式返回：清理的过期节点数。 */
  items_removed?: number
  issues: number
  error_code: string | null
  error_message: string | null
  duration_ms: number
  history_id: string
}

/** 运行时：调度器 + 运行中抓取的取消句柄。 */
export class SourceRuntime {
  readonly scheduler: SourceScheduler
  private readonly activeRuns = new Map<string, AbortController>()
  private readonly state: AppState

  constructor(state: AppState) {
    this.state = state
    this.scheduler = new SourceScheduler(state, (sourceId) =>
      this.runSource(sourceId, 'schedule').then(() => undefined)
    )
  }

  /** 执行一次采集（test 只解析不入库；cacheBust 绕过 CDN；syncMode=dedup_replace 按 host:port 去重并清理过期）。 */
  async runSource(
    sourceId: string,
    trigger: 'manual' | 'schedule' | 'test',
    options: { test?: boolean; cacheBust?: boolean; syncMode?: 'append' | 'dedup_replace' } = {}
  ): Promise<SourceRunSummary> {
    const db = requireDb(this.state)
    const row = requireSource(db, sourceId)
    if (row.source_type === 'file') {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'file 类型来源不支持远程抓取，请使用 source_import_file')
    }
    if (this.activeRuns.has(sourceId)) {
      throw new AppError(ErrorCode.SOURCE_ALREADY_RUNNING, '该来源已有正在执行的采集任务')
    }

    const startedAt = nowIso()
    const startedMs = Date.now()
    const historyId = randomUUID()
    const controller = new AbortController()
    this.activeRuns.set(sourceId, controller)

    const finish = (
      status: SourceRunSummary['status'],
      extra: Partial<SourceRunSummary>
    ): SourceRunSummary => {
      const finishedAt = nowIso()
      const summary: SourceRunSummary = {
        source_id: sourceId,
        trigger,
        status,
        http_status: null,
        bytes: null,
        redirect_count: null,
        final_url: null,
        items_found: 0,
        items_imported: 0,
        items_duplicate: 0,
        items_invalid: 0,
        issues: 0,
        error_code: null,
        error_message: null,
        duration_ms: Date.now() - startedMs,
        history_id: historyId,
        ...extra
      }
      if (!options.test) {
        db.prepare(
          `UPDATE proxy_sources SET last_run_at = ?, last_status = ?, updated_at = ? WHERE id = ?`
        ).run(finishedAt, status, finishedAt, sourceId)
      }
      db.prepare(
        `INSERT INTO source_fetch_history (id, source_id, trigger, status, http_status, bytes,
          redirect_count, final_url, items_found, items_imported, items_duplicate, items_invalid,
          error_code, error_message, duration_ms, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        historyId,
        sourceId,
        trigger,
        status,
        summary.http_status,
        summary.bytes,
        summary.redirect_count,
        summary.final_url,
        summary.items_found,
        summary.items_imported,
        summary.items_duplicate,
        summary.items_invalid,
        summary.error_code,
        summary.error_message,
        summary.duration_ms,
        startedAt,
        finishedAt
      )
      this.state.logger.info({
        module: 'sources', event: 'fetch_finished', source_id: sourceId,
        trigger, status, items_imported: summary.items_imported, duration_ms: summary.duration_ms
      })
      this.state.emitEvent('automation:task', {
        kind: 'source_fetch',
        source_id: sourceId,
        trigger,
        status,
        items_imported: summary.items_imported,
        duration_ms: summary.duration_ms
      })
      if (status === 'failed' || status === 'blocked' || status === 'partial') {
        recordNetworkEvent(this.state, {
          eventType: `source_fetch_${status}`,
          severity: status === 'partial' ? 'warning' : 'error',
          message:
            status === 'blocked'
              ? `来源采集被 SSRF 防护拦截（来源 ${sourceId}）`
              : `来源采集${status === 'failed' ? '失败' : '部分成功'}（来源 ${sourceId}）`,
          details: {
            source_id: sourceId,
            trigger,
            error_code: summary.error_code,
            items_imported: summary.items_imported
          }
        })
      }
      return summary
    }

    try {
      const targetUrl = options.cacheBust ? appendCacheBust(row.url ?? '') : row.url ?? ''
      const fetchResult = await safeFetch(targetUrl, {
        method: (row.method as 'GET' | 'POST' | 'HEAD') ?? 'GET',
        headers: resolveHeaders(this.state, row),
        body: row.body_template ?? undefined,
        limits: RUN_LIMITS,
        signal: controller.signal,
        unsafeAllowPrivateTargets: allowPrivateTargetsForTest()
      })

      let parserConfig: ParserConfig = {}
      try {
        parserConfig = JSON.parse(row.parser_config_json) as ParserConfig
      } catch {
        parserConfig = {}
      }
      const parsed = extractProxies(fetchResult.body, parserConfig)
      const counts = options.test
        ? { found: parsed.entries.length, imported: 0, duplicate: 0, invalid: 0, removed: 0 }
        : options.syncMode === 'dedup_replace'
          ? syncEntries(this.state, db, parsed.entries, sourceId)
          : { ...importEntries(this.state, db, parsed.entries, sourceId), removed: 0 }

      const status: SourceRunSummary['status'] =
        parsed.issues.length > 0 || counts.invalid > 0 ? 'partial' : 'success'
      return finish(status, {
        http_status: fetchResult.status,
        bytes: fetchResult.bytes,
        redirect_count: fetchResult.redirectCount,
        final_url: fetchResult.finalUrl,
        items_found: counts.found,
        items_imported: counts.imported,
        items_duplicate: counts.duplicate,
        items_invalid: counts.invalid,
        ...(options.syncMode === 'dedup_replace' ? { items_removed: counts.removed } : {}),
        issues: parsed.issues.length
      })
    } catch (error) {
      if (error instanceof SsrfBlockedError) {
        return finish('blocked', { error_code: 'SSRF_BLOCKED', error_message: error.reason })
      }
      const message = error instanceof Error ? error.message : String(error)
      return finish('failed', { error_code: 'UPSTREAM_UNREACHABLE', error_message: message })
    } finally {
      this.activeRuns.delete(sourceId)
    }
  }

  /** 停止：取消运行中的抓取并清掉该来源的定时器。 */
  stop(sourceId: string): void {
    this.activeRuns.get(sourceId)?.abort()
    this.scheduler.clear(sourceId)
  }

  get running(): string[] {
    return [...this.activeRuns.keys()]
  }
}

export function registerSourceCommands(registry: CommandRegistry, state: AppState): SourceRuntime {
  const runtime = new SourceRuntime(state)

  registry.register('source_create', (args, appState) => {
    const db = requireDb(appState)
    const input = normalizeSourceInput(args as SourceInput)
    const id = randomUUID()
    const now = nowIso()
    db.prepare(
      `INSERT INTO proxy_sources (id, name, source_type, url, method, headers_json, body_template,
        parser_config_json, schedule_json, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.name ?? '未命名来源',
      input.source_type ?? 'website',
      input.url ?? null,
      input.method ?? 'GET',
      input.headers_json ?? null,
      input.body_template ?? null,
      input.parser_config_json ?? JSON.stringify({ mode: 'auto' }),
      input.schedule_json ?? null,
      input.enabled ?? 0,
      now,
      now
    )
    runtime.scheduler.syncFromDb()
    appState.logger.info({ module: 'sources', event: 'source_created', source_id: id, type: input.source_type })
    return rowToRecord(requireSource(db, id))
  })

  registry.register('source_update', (args, appState) => {
    const db = requireDb(appState)
    const id = String(args.id ?? '')
    const existing = requireSource(db, id)
    const patch = normalizeSourceInput(args as SourceInput, existing)
    const keys = Object.keys(patch).filter((key) => key !== 'headers_json' && key !== 'schedule_json' && key !== 'parser_config_json')
    const sets = [...keys.map((key) => `${key} = ?`), 'headers_json = ?', 'schedule_json = ?', 'parser_config_json = ?', 'updated_at = ?']
    const values: (string | number | null)[] = [
      ...keys.map((key) => (patch as Record<string, string | number | null>)[key]),
      patch.headers_json ?? null,
      patch.schedule_json ?? null,
      patch.parser_config_json ?? existing.parser_config_json,
      nowIso()
    ]
    db.prepare(`UPDATE proxy_sources SET ${sets.join(', ')} WHERE id = ?`).run(...values, id)
    runtime.scheduler.syncFromDb()
    return rowToRecord(requireSource(db, id))
  })

  registry.register('source_delete', (args, appState) => {
    const db = requireDb(appState)
    const id = String(args.id ?? '')
    requireSource(db, id)
    runtime.stop(id)
    db.prepare('DELETE FROM proxy_sources WHERE id = ?').run(id)
    db.prepare('DELETE FROM source_fetch_history WHERE source_id = ?').run(id)
    runtime.scheduler.syncFromDb()
    return { id, deleted: true }
  })

  registry.register('source_list', (_args, appState) => {
    const db = requireDb(appState)
    const rows = db
      .prepare('SELECT * FROM proxy_sources ORDER BY created_at DESC')
      .all() as unknown as SourceRow[]
    return rows.map(rowToRecord)
  })

  registry.register('source_test', (_args, appState) => {
    const id = String(_args.id ?? '')
    requireSource(requireDb(appState), id)
    return runtime.runSource(id, 'test', { test: true })
  })

  registry.register('source_run', (args, appState) => {
    const id = String(args.id ?? '')
    requireSource(requireDb(appState), id)
    return runtime.runSource(id, 'manual', {
      cacheBust: args.cache_bust === true,
      syncMode: args.sync_mode === 'dedup_replace' ? 'dedup_replace' : 'append'
    })
  })

  registry.register('source_stop', (args, appState) => {
    const id = String(args.id ?? '')
    requireSource(requireDb(appState), id)
    runtime.stop(id)
    runtime.scheduler.syncFromDb()
    return { id, stopped: true }
  })

  registry.register('source_history', (args, appState) => {
    const db = requireDb(appState)
    const id = String(args.id ?? '')
    requireSource(db, id)
    const page = (args.pagination ?? {}) as { page?: unknown; pageSize?: unknown }
    const pageSize = Math.min(Math.max(Number(page.pageSize ?? 50), 1), 200)
    const pageNum = Math.max(Number(page.page ?? 1), 1)
    const offset = (pageNum - 1) * pageSize
    const total = (db.prepare('SELECT COUNT(*) AS c FROM source_fetch_history WHERE source_id = ?').get(id) as unknown as { c: number }).c
    const rows = db
      .prepare('SELECT * FROM source_fetch_history WHERE source_id = ? ORDER BY started_at DESC LIMIT ? OFFSET ?')
      .all(id, pageSize, offset) as unknown as FetchHistoryRecord[]
    return { total, items: rows }
  })

  registry.register('source_import_file', (args, appState) => {
    const db = requireDb(appState)
    const filePath = String(args.path ?? '').trim()
    if (!filePath) throw new AppError(ErrorCode.INVALID_ARGUMENT, 'path 不能为空')
    const stat = statSync(filePath)
    if (stat.size > MAX_CONTENT_BYTES) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '文件超过 2MB 上限', { max_bytes: MAX_CONTENT_BYTES })
    }
    const content = readFileSync(filePath, 'utf8')
    const format = args.format === undefined || args.format === 'auto' ? undefined : String(args.format)
    const parserConfig: ParserConfig = format
      ? { mode: format as ParserConfig['mode'] }
      : {}
    const parsed = extractProxies(content, parserConfig)
    const counts = importEntries(appState, db, parsed.entries, null)
    appState.logger.info({
      module: 'sources', event: 'file_imported', path: filePath,
      found: counts.found, imported: counts.imported, duplicate: counts.duplicate
    })
    return {
      total: counts.found,
      imported: counts.imported,
      duplicate: counts.duplicate,
      invalid: counts.invalid,
      issues: parsed.issues
    }
  })

  return runtime
}
