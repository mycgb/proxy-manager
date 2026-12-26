/**
 * 代理数据管理命令（规格 §9.1 / TASK 02）。
 * 涵盖：代理 CRUD、分组管理、TXT/CSV/JSON 导入导出。
 * 凭据约束：SQLite 仅存 credential_ref，密码只进密钥库，日志永不记录凭据。
 */
import { randomUUID } from 'node:crypto'
import type { CommandRegistry } from '../registry'
import { AppError, ErrorCode } from '../../shared/errors'
import type { AppState } from '../../app/state'
import type { PageRequest, PageResult } from '../../shared/api'
import type { DatabaseSync } from 'node:sqlite'
import {
  LIMITS,
  PROXY_STATUSES,
  defaultProxyName,
  normalizeProtocol,
  isValidPort,
  validateProxyInput,
  type ProxyInput,
  type ProxyProtocol,
  type ProxyRecord
} from '../../proxies/model'
import { parseImportContent, type ImportFormat } from '../../proxies/parser'
import { exportFileName, serializeProxies, type ExportRecord } from '../../proxies/serializer'
import { isCredentialRef, type CredentialStore, type CredentialSecret } from '../../security/credentials'

interface ProxyRow {
  id: string
  name: string
  protocol: string
  host: string
  port: number
  credential_ref: string | null
  country: string | null
  region: string | null
  status: string
  latency_ms: number | null
  exit_ip: string | null
  source_id: string | null
  group_id: string | null
  remark: string | null
  created_at: string
  updated_at: string
  last_checked_at: string | null
  group_name?: string | null
}

const PROXY_SELECT = `
  SELECT p.*, g.name AS group_name
  FROM proxies p
  LEFT JOIN proxy_groups g ON g.id = p.group_id`

function requireDb(state: AppState): DatabaseSync {
  const db = state.database
  if (!db) throw new AppError(ErrorCode.DB_ERROR, 'database is not initialized')
  return db
}

function requireCredentials(state: AppState): CredentialStore {
  const store = state.credentials
  if (!store) throw new AppError(ErrorCode.CREDENTIAL_STORE_ERROR, 'credential store is not initialized')
  return store
}

function rowToRecord(row: ProxyRow): ProxyRecord {
  return {
    id: row.id,
    name: row.name,
    protocol: normalizeProtocol(row.protocol) ?? 'http',
    host: row.host,
    port: row.port,
    credential_ref: row.credential_ref,
    country: row.country,
    region: row.region,
    status: (PROXY_STATUSES as readonly string[]).includes(row.status)
      ? (row.status as ProxyRecord['status'])
      : 'unknown',
    latency_ms: row.latency_ms,
    exit_ip: row.exit_ip,
    source_id: row.source_id,
    group_id: row.group_id,
    remark: row.remark,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_checked_at: row.last_checked_at,
    group_name: row.group_name ?? null,
    has_credentials: row.credential_ref !== null
  }
}

function getProxyRow(db: DatabaseSync, id: string): ProxyRow | undefined {
  return db.prepare(`${PROXY_SELECT} WHERE p.id = ?`).get(id) as unknown as ProxyRow | undefined
}

function requireProxyRow(db: DatabaseSync, id: string): ProxyRow {
  const row = getProxyRow(db, id)
  if (!row) throw new AppError(ErrorCode.PROXY_NOT_FOUND, `proxy not found: ${id}`, { id })
  return row
}

/** 解析 import/export 格式参数。 */
function parseFormat(value: unknown): ImportFormat {
  if (value === 'txt' || value === 'csv' || value === 'json') return value
  throw new AppError(ErrorCode.INVALID_ARGUMENT, 'format 必须是 txt / csv / json 之一', { format: String(value) })
}

/** 创建或更新一条凭据；仅密码为空视为无凭据。 */
function upsertCredential(
  state: AppState,
  secret: CredentialSecret,
  existingRef: string | null
): string | null {
  if (secret.password === '') {
    if (existingRef && isCredentialRef(existingRef)) {
      requireCredentials(state).delete(existingRef)
    }
    return null
  }
  const store = requireCredentials(state)
  if (existingRef && isCredentialRef(existingRef) && store.has(existingRef)) {
    store.set(secret, existingRef)
    return existingRef
  }
  return store.set(secret)
}

/** 校验代理端点唯一性（protocol + host + port）。 */
function ensureEndpointUnique(db: DatabaseSync, protocol: string, host: string, port: number, excludeId?: string): void {
  const existing = db
    .prepare('SELECT id FROM proxies WHERE protocol = ? AND host = ? AND port = ?')
    .get(protocol, host, port) as { id: string } | undefined
  if (existing && existing.id !== excludeId) {
    throw new AppError(
      ErrorCode.INVALID_PROXY_CONFIG,
      '相同 protocol + host + port 的代理已存在',
      { protocol, host, port, existing_id: existing.id }
    )
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

/** 解析引用分组 id：提供了就必须存在。 */
function requireGroupExists(db: DatabaseSync, groupId: string | null): string | null {
  if (!groupId) return null
  const row = db.prepare('SELECT id FROM proxy_groups WHERE id = ?').get(groupId)
  if (!row) {
    throw new AppError(ErrorCode.PROXY_GROUP_NOT_FOUND, `group not found: ${groupId}`, { group_id: groupId })
  }
  return groupId
}

/* ------------------------------------------------------------------ */
/* CRUD                                                                 */
/* ------------------------------------------------------------------ */

function registerProxyCreate(registry: CommandRegistry): void {
  registry.register('proxy_create', (args, state) => {
    const input = args.input as Partial<ProxyInput> | undefined
    if (!input || typeof input !== 'object') {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'input is required')
    }
    const validation = validateProxyInput(input)
    if (!validation.valid || !validation.normalized) {
      throw new AppError(ErrorCode.INVALID_PROXY_CONFIG, '代理配置无效', { errors: validation.errors })
    }
    const n = validation.normalized
    const db = requireDb(state)
    ensureEndpointUnique(db, n.protocol, n.host, n.port)
    requireGroupExists(db, n.group_id)

    const id = randomUUID()
    const now = nowIso()
    const credentialRef = n.password !== null
      ? upsertCredential(state, { username: n.username ?? '', password: n.password }, null)
      : null

    db.prepare(
      `INSERT INTO proxies (id, name, protocol, host, port, credential_ref, country, region,
        status, source_id, group_id, remark, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?, ?)`
    ).run(
      id,
      n.name ?? defaultProxyName(n.protocol, n.host, n.port),
      n.protocol,
      n.host,
      n.port,
      credentialRef,
      n.country,
      n.region,
      n.source_id,
      n.group_id,
      n.remark,
      now,
      now
    )

    state.logger.info({
      module: 'proxies', event: 'proxy_created',
      proxy_id: id, protocol: n.protocol, host: n.host, port: n.port
    })
    return rowToRecord(requireProxyRow(db, id))
  })
}

function registerProxyUpdate(registry: CommandRegistry): void {
  registry.register('proxy_update', (args, state) => {
    const id = String(args.id ?? '')
    if (!id) throw new AppError(ErrorCode.INVALID_ARGUMENT, 'id is required')
    const input = args.input as Partial<ProxyInput> | undefined
    if (!input || typeof input !== 'object') {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'input is required')
    }
    const db = requireDb(state)
    const existing = requireProxyRow(db, id)

    // 合并旧值后全量校验：protocol/host/port 均可缺省
    const merged: Partial<ProxyInput> = {
      name: input.name ?? existing.name,
      protocol: input.protocol ?? (existing.protocol as ProxyProtocol),
      host: input.host ?? existing.host,
      port: input.port ?? existing.port,
      country: input.country ?? existing.country ?? undefined,
      region: input.region ?? existing.region ?? undefined,
      group_id: input.group_id !== undefined ? input.group_id : existing.group_id ?? undefined,
      source_id: input.source_id ?? existing.source_id ?? undefined,
      remark: input.remark ?? existing.remark ?? undefined
    }
    const validation = validateProxyInput(merged)
    if (!validation.valid || !validation.normalized) {
      throw new AppError(ErrorCode.INVALID_PROXY_CONFIG, '代理配置无效', { errors: validation.errors })
    }
    const n = validation.normalized
    ensureEndpointUnique(db, n.protocol, n.host, n.port, id)
    if (input.group_id !== undefined) requireGroupExists(db, n.group_id)

    // 凭据：password/username 提供时才变动；password 置空字符串或 null 表示清除
    let credentialRef = existing.credential_ref
    if (input.password !== undefined || input.username !== undefined) {
      const oldSecret = existing.credential_ref
        ? requireCredentials(state).get(existing.credential_ref)
        : null
      const username = input.username !== undefined ? (input.username ?? '') : oldSecret?.username ?? ''
      const password = input.password !== undefined ? (input.password ?? '') : oldSecret?.password ?? ''
      credentialRef = upsertCredential(state, { username, password }, existing.credential_ref)
    }

    db.prepare(
      `UPDATE proxies SET name = ?, protocol = ?, host = ?, port = ?, credential_ref = ?,
        country = ?, region = ?, group_id = ?, source_id = ?, remark = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      n.name ?? defaultProxyName(n.protocol, n.host, n.port),
      n.protocol,
      n.host,
      n.port,
      credentialRef,
      n.country,
      n.region,
      n.group_id,
      n.source_id,
      n.remark,
      nowIso(),
      id
    )

    state.logger.info({ module: 'proxies', event: 'proxy_updated', proxy_id: id })
    return rowToRecord(requireProxyRow(db, id))
  })
}

/** 删除前检查路由 / 活跃会话引用（规格 §8.2，显式解绑优先）。 */
function ensureProxyNotReferenced(db: DatabaseSync, id: string): void {
  const route = db.prepare('SELECT id FROM proxy_routes WHERE proxy_id = ?').get(id)
  if (route) {
    throw new AppError(
      ErrorCode.PROXY_IN_USE,
      '代理仍被路由引用，请先解绑对应实例',
      { proxy_id: id, referenced_by: 'proxy_routes' }
    )
  }
  const session = db
    .prepare('SELECT id FROM proxy_sessions WHERE proxy_id = ? AND ended_at IS NULL LIMIT 1')
    .get(id)
  if (session) {
    throw new AppError(
      ErrorCode.PROXY_IN_USE,
      '代理仍有活跃会话，请等待会话结束',
      { proxy_id: id, referenced_by: 'proxy_sessions' }
    )
  }
}

export function deleteProxyCascade(state: AppState, db: DatabaseSync, id: string): void {
  ensureProxyNotReferenced(db, id)
  const row = requireProxyRow(db, id)
  if (row.credential_ref && isCredentialRef(row.credential_ref)) {
    requireCredentials(state).delete(row.credential_ref)
  }
  db.prepare('DELETE FROM proxies WHERE id = ?').run(id)
  state.logger.info({ module: 'proxies', event: 'proxy_deleted', proxy_id: id })
}

function registerProxyDelete(registry: CommandRegistry): void {
  registry.register('proxy_delete', (args, state) => {
    const id = String(args.id ?? '')
    if (!id) throw new AppError(ErrorCode.INVALID_ARGUMENT, 'id is required')
    const db = requireDb(state)
    requireProxyRow(db, id)
    deleteProxyCascade(state, db, id)
    return { deleted: id }
  })
}

function registerProxyBatchDelete(registry: CommandRegistry): void {
  registry.register('proxy_batch_delete', (args, state) => {
    const ids = args.ids
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'ids 必须是非空数组')
    }
    if (ids.length > LIMITS.maxBatch) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, `单次最多删除 ${LIMITS.maxBatch} 条`, { max: LIMITS.maxBatch })
    }
    const db = requireDb(state)
    const skipped: Array<{ id: string; code: string; message: string }> = []
    let deleted = 0
    for (const rawId of ids.slice(0, LIMITS.maxBatch)) {
      const id = String(rawId)
      try {
        requireProxyRow(db, id)
        deleteProxyCascade(state, db, id)
        deleted++
      } catch (error) {
        skipped.push({
          id,
          code: error instanceof AppError ? error.code : ErrorCode.INTERNAL_ERROR,
          message: error instanceof Error ? error.message : String(error)
        })
      }
    }
    return { deleted, skipped }
  })
}

/* ------------------------------------------------------------------ */
/* 查询                                                                 */
/* ------------------------------------------------------------------ */

interface ListFilter {
  protocol?: string
  status?: string
  group_id?: string
  country?: string
  keyword?: string
}

function buildFilterWhere(filter: ListFilter | undefined): { clauses: string[]; params: Array<string | number | null> } {
  const clauses: string[] = []
  const params: Array<string | number | null> = []
  if (filter) {
    if (filter.protocol) {
      const protocol = normalizeProtocol(filter.protocol)
      if (!protocol) throw new AppError(ErrorCode.INVALID_ARGUMENT, `未知协议: ${filter.protocol}`)
      clauses.push('p.protocol = ?')
      params.push(protocol)
    }
    if (filter.status) {
      if (!(PROXY_STATUSES as readonly string[]).includes(filter.status)) {
        throw new AppError(ErrorCode.INVALID_ARGUMENT, `未知状态: ${filter.status}`)
      }
      clauses.push('p.status = ?')
      params.push(filter.status)
    }
    if (filter.group_id) {
      clauses.push('p.group_id = ?')
      params.push(filter.group_id)
    }
    if (filter.country) {
      clauses.push('p.country = ?')
      params.push(filter.country)
    }
    if (filter.keyword) {
      clauses.push('(p.name LIKE ? OR p.host LIKE ? OR p.remark LIKE ?)')
      const like = `%${filter.keyword}%`
      params.push(like, like, like)
    }
  }
  return { clauses, params }
}

/** 表头排序白名单：字段 → SQL 表达式，禁止拼接任意列名。 */
const PROXY_SORT_COLUMNS: Record<string, string> = {
  name: 'p.name',
  protocol: 'p.protocol',
  host: 'p.host',
  port: 'p.port',
  has_credentials: '(p.credential_ref IS NOT NULL)',
  status: 'p.status',
  latency_ms: 'p.latency_ms',
  exit_ip: 'p.exit_ip',
  group_name: 'g.name',
  country: 'p.country',
  remark: 'p.remark',
  created_at: 'p.created_at',
  last_checked_at: 'p.last_checked_at'
}

/** 可空列排序时把空值固定在末尾，避免大量「—」占据首屏。 */
const PROXY_SORT_NULL_LAST = new Set([
  'latency_ms', 'exit_ip', 'group_name', 'country', 'remark', 'last_checked_at'
])

function parseProxySort(sort: unknown): { field: string; direction: 'ASC' | 'DESC' } {
  if (sort === undefined || sort === null) return { field: 'created_at', direction: 'DESC' }
  if (typeof sort !== 'object' || Array.isArray(sort)) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'sort 必须是 { field, direction } 对象')
  }
  const { field, direction } = sort as Record<string, unknown>
  if (typeof field !== 'string' || !Object.prototype.hasOwnProperty.call(PROXY_SORT_COLUMNS, field)) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, `不支持的排序字段: ${String(field)}`, { field: String(field) })
  }
  const dir = direction === undefined || direction === null ? 'asc' : String(direction).toLowerCase()
  if (dir !== 'asc' && dir !== 'desc') {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'sort.direction 必须是 asc 或 desc', { direction: String(direction) })
  }
  return { field, direction: dir.toUpperCase() as 'ASC' | 'DESC' }
}

function buildProxyOrderBy(sort: { field: string; direction: 'ASC' | 'DESC' }): string {
  const expr = PROXY_SORT_COLUMNS[sort.field]
  const nullFirst = PROXY_SORT_NULL_LAST.has(sort.field) ? `(${expr} IS NULL) ASC, ` : ''
  return `ORDER BY ${nullFirst}${expr} ${sort.direction}, p.created_at DESC, p.id DESC`
}

function registerProxyList(registry: CommandRegistry): void {
  registry.register('proxy_list', (args, state) => {
    const db = requireDb(state)
    const filter = args.filter as ListFilter | undefined
    const pagination = (args.pagination ?? {}) as PageRequest
    const page = Math.max(1, Number(pagination.page ?? 1) || 1)
    const pageSize = Math.min(200, Math.max(1, Number(pagination.pageSize ?? 50) || 50))
    const sort = parseProxySort(args.sort)

    const { clauses, params } = buildFilterWhere(filter)
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS total FROM proxies p ${where}`)
      .get(...params) as unknown as { total: number }
    const rows = db
      .prepare(`${PROXY_SELECT} ${where} ${buildProxyOrderBy(sort)} LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (page - 1) * pageSize) as unknown as ProxyRow[]

    const result: PageResult<ProxyRecord> = {
      items: rows.map(rowToRecord),
      total: totalRow.total,
      page,
      pageSize
    }
    return result
  })
}

function registerProxyGet(registry: CommandRegistry): void {
  registry.register('proxy_get', (args, state) => {
    const db = requireDb(state)
    const id = String(args.id ?? '')
    if (!id) throw new AppError(ErrorCode.INVALID_ARGUMENT, 'id is required')
    return rowToRecord(requireProxyRow(db, id))
  })
}

/* ------------------------------------------------------------------ */
/* 分组                                                                 */
/* ------------------------------------------------------------------ */

interface GroupRow {
  id: string
  name: string
  color: string | null
  sort_order: number
  created_at: string
  proxy_count?: number
}

const GROUP_SELECT = `
  SELECT g.id, g.name, g.color, g.sort_order, g.created_at,
    (SELECT COUNT(*) FROM proxies p WHERE p.group_id = g.id) AS proxy_count
  FROM proxy_groups g`

function registerGroupCommands(registry: CommandRegistry): void {
  registry.register('proxy_group_list', (_args, state) => {
    const db = requireDb(state)
    const rows = db
      .prepare(`${GROUP_SELECT} ORDER BY g.sort_order ASC, g.created_at ASC`)
      .all() as unknown as GroupRow[]
    return rows
  })

  registry.register('proxy_group_create', (args, state) => {
    const name = String(args.name ?? '').trim()
    if (!name || name.length > 100) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '分组名称必填且不超过 100 字符')
    }
    const color = args.color !== undefined && args.color !== null ? String(args.color).trim() : null
    if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'color 必须是 #RRGGBB 格式')
    }
    const db = requireDb(state)
    const dup = db.prepare('SELECT id FROM proxy_groups WHERE name = ?').get(name)
    if (dup) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '分组名称已存在', { name })
    }
    const id = randomUUID()
    db.prepare(
      'INSERT INTO proxy_groups (id, name, color, sort_order, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(id, name, color, Number(args.sort_order ?? 0) || 0, nowIso())
    state.logger.info({ module: 'proxies', event: 'group_created', group_id: id })
    return (db.prepare(`${GROUP_SELECT} WHERE g.id = ?`).get(id) as unknown as GroupRow)
  })

  registry.register('proxy_group_update', (args, state) => {
    const id = String(args.id ?? '')
    if (!id) throw new AppError(ErrorCode.INVALID_ARGUMENT, 'id is required')
    const db = requireDb(state)
    const existing = db.prepare('SELECT id, name, color, sort_order FROM proxy_groups WHERE id = ?').get(id) as unknown as GroupRow | undefined
    if (!existing) {
      throw new AppError(ErrorCode.PROXY_GROUP_NOT_FOUND, `group not found: ${id}`, { group_id: id })
    }
    const name = args.name !== undefined ? String(args.name).trim() : existing.name
    if (!name || name.length > 100) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '分组名称必填且不超过 100 字符')
    }
    const dup = db.prepare('SELECT id FROM proxy_groups WHERE name = ? AND id != ?').get(name, id)
    if (dup) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '分组名称已存在', { name })
    }
    const color = args.color !== undefined
      ? (args.color === null ? null : String(args.color).trim())
      : existing.color
    if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'color 必须是 #RRGGBB 格式')
    }
    const sortOrder = args.sort_order !== undefined ? Number(args.sort_order) || 0 : existing.sort_order
    db.prepare(
      'UPDATE proxy_groups SET name = ?, color = ?, sort_order = ? WHERE id = ?'
    ).run(name, color, sortOrder, id)
    return (db.prepare(`${GROUP_SELECT} WHERE g.id = ?`).get(id) as unknown as GroupRow)
  })

  registry.register('proxy_group_delete', (args, state) => {
    const id = String(args.id ?? '')
    if (!id) throw new AppError(ErrorCode.INVALID_ARGUMENT, 'id is required')
    const db = requireDb(state)
    const existing = db.prepare('SELECT id FROM proxy_groups WHERE id = ?').get(id)
    if (!existing) {
      throw new AppError(ErrorCode.PROXY_GROUP_NOT_FOUND, `group not found: ${id}`, { group_id: id })
    }
    // 显式解绑（规格 §8.2）：不依赖级联删除
    const unbound = db.prepare(
      'UPDATE proxies SET group_id = NULL, updated_at = ? WHERE group_id = ?'
    ).run(nowIso(), id)
    db.prepare('DELETE FROM proxy_groups WHERE id = ?').run(id)
    state.logger.info({
      module: 'proxies', event: 'group_deleted', group_id: id,
      unbound_proxies: Number(unbound.changes ?? 0)
    })
    return { deleted: id, unbound_proxies: Number(unbound.changes ?? 0) }
  })
}

/* ------------------------------------------------------------------ */
/* 导入 / 导出                                                          */
/* ------------------------------------------------------------------ */

function registerProxyImport(registry: CommandRegistry): void {
  registry.register('proxy_import', (args, state) => {
    const format = parseFormat(args.format)
    const content = String(args.content ?? '')
    if (content.trim().length === 0) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'content 不能为空')
    }
    if (content.length > 2_000_000) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'content 超过 2MB 上限', { max_bytes: 2_000_000 })
    }
    const groupId = args.group_id !== undefined && args.group_id !== null ? String(args.group_id) : null
    const sourceId = args.source_id !== undefined && args.source_id !== null ? String(args.source_id) : null

    const db = requireDb(state)
    requireGroupExists(db, groupId)
    const parsed = parseImportContent(format, content)

    // 文件内去重（protocol+host+port）
    const seen = new Set<string>()
    let created = 0
    let skipped = 0
    const createdIds: string[] = []
    const now = nowIso()

    for (const entry of parsed.entries) {
      const key = `${entry.protocol ?? 'http'}://${entry.host}:${entry.port}`
      if (seen.has(key)) {
        skipped++
        continue
      }
      seen.add(key)

      const validation = validateProxyInput({
        protocol: entry.protocol ?? 'http',
        host: entry.host,
        port: entry.port !== null ? entry.port : undefined,
        name: entry.name ?? undefined,
        country: entry.country ?? undefined,
        region: entry.region ?? undefined,
        remark: entry.remark ?? undefined,
        username: entry.username ?? undefined,
        password: entry.password ?? undefined
      })
      if (!validation.valid || !validation.normalized || validation.normalized.port === undefined) {
        skipped++
        continue
      }
      const n = validation.normalized

      // 与库中已有代理去重
      const dup = db
        .prepare('SELECT id FROM proxies WHERE protocol = ? AND host = ? AND port = ?')
        .get(n.protocol, n.host, n.port)
      if (dup) {
        skipped++
        continue
      }

      const id = randomUUID()
      const credentialRef = n.password !== null
        ? upsertCredential(state, { username: n.username ?? '', password: n.password }, null)
        : null
      db.prepare(
        `INSERT INTO proxies (id, name, protocol, host, port, credential_ref, country, region,
          status, source_id, group_id, remark, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?, ?)`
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
        groupId,
        n.remark,
        now,
        now
      )
      created++
      createdIds.push(id)
    }

    state.logger.info({
      module: 'proxies', event: 'proxy_imported', format,
      parsed: parsed.entries.length, created, skipped, issues: parsed.issues.length
    })
    return {
      total: parsed.entries.length,
      created,
      skipped,
      issues: parsed.issues,
      created_ids: createdIds
    }
  })
}

function registerProxyExport(registry: CommandRegistry): void {
  registry.register('proxy_export', (args, state) => {
    const format = parseFormat(args.format)
    const includeCredentials = args.include_credentials === true
    const ids = Array.isArray(args.ids) ? args.ids.map((v) => String(v)) : []

    const db = requireDb(state)
    let rows: ProxyRow[]
    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(',')
      rows = db
        .prepare(`${PROXY_SELECT} WHERE p.id IN (${placeholders}) ORDER BY p.created_at DESC`)
        .all(...ids) as unknown as ProxyRow[]
    } else {
      rows = db
        .prepare(`${PROXY_SELECT} ORDER BY p.created_at DESC`)
        .all() as unknown as ProxyRow[]
    }

    let records: ExportRecord[] = rows.map(rowToRecord)
    if (includeCredentials) {
      // 仅解出用户名（密码永不导出，规格 §8.3）；解密失败跳过该条用户名
      records = records.map((record) => {
        if (record.credential_ref && isCredentialRef(record.credential_ref)) {
          try {
            const secret = requireCredentials(state).get(record.credential_ref)
            if (secret) return { ...record, username: secret.username }
          } catch {
            state.logger.warn({ module: 'proxies', event: 'export_credential_unavailable', proxy_id: record.id })
          }
        }
        return record
      })
    }

    const result = serializeProxies(records, format, { includeCredentials: includeCredentials })
    state.logger.info({
      module: 'proxies', event: 'proxy_exported', format,
      count: records.length, include_credentials: includeCredentials
    })
    return {
      filename: exportFileName(result.ext),
      mime: result.mime,
      content: result.content,
      count: records.length
    }
  })
}

/* ------------------------------------------------------------------ */

export function registerProxyCommands(registry: CommandRegistry): void {
  registerProxyCreate(registry)
  registerProxyUpdate(registry)
  registerProxyDelete(registry)
  registerProxyBatchDelete(registry)
  registerProxyList(registry)
  registerProxyGet(registry)
  registerGroupCommands(registry)
  registerProxyImport(registry)
  registerProxyExport(registry)
}

/** 供测试与后续任务复用的端口校验再导出。 */
export { isValidPort }
