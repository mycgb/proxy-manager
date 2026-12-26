/**
 * 自动化命令（TASK 10，规格 §8.1 automation_tasks）。
 * 命令：automation_task_create / update / delete / list / run_now。
 * 配置校验真实生效：scope/interval/候选合法性在入口拦截。
 */
import { randomUUID } from 'node:crypto'
import { AppError, ErrorCode } from '../../shared/errors'
import type { AppState } from '../../app/state'
import type { CommandRegistry } from '../registry'
import { requireDb } from '../../proxies/endpoint'
import {
  AutomationScheduler,
  parseAutomationConfig,
  runPeriodicCheck,
  type AutomationTaskConfig,
  type AutomationTaskRecord
} from '../../automation/scheduler'
import { proxyExists } from '../../localproxy/routes'

interface TaskRow {
  id: string
  name: string
  task_type: string
  config_json: string
  enabled: number
  next_run_at: string | null
  last_run_at: string | null
  last_status: string | null
}

export function rowToTask(row: TaskRow): AutomationTaskRecord {
  const config = parseAutomationConfig(row.config_json)
  return {
    id: row.id,
    name: row.name,
    task_type: row.task_type === 'periodic_check' ? 'periodic_check' : 'periodic_check',
    config: config ?? {
      scope: 'all',
      interval_minutes: 30,
      detect_exit_ip: false,
      timeout_ms: 10_000,
      failover_dead: true
    },
    enabled: row.enabled === 1,
    next_run_at: row.next_run_at,
    last_run_at: row.last_run_at,
    last_status: row.last_status
  }
}

function getTaskRow(db: import('node:sqlite').DatabaseSync, id: string): TaskRow {
  const row = db.prepare('SELECT * FROM automation_tasks WHERE id = ?').get(id) as unknown as
    | TaskRow
    | undefined
  if (!row) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, `自动化任务不存在：${id}`, { id })
  }
  return row
}

/** 校验并归一化任务配置（非法立即抛错，不让坏配置进库）。 */
export function validateConfig(state: AppState, raw: Record<string, unknown>): AutomationTaskConfig {
  const scope = raw.scope
  if (scope !== 'all' && scope !== 'group' && scope !== 'ids') {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'scope 必须是 all / group / ids')
  }
  const interval = Number(raw.interval_minutes)
  if (!Number.isInteger(interval) || interval < 1 || interval > 60 * 24 * 7) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'interval_minutes 必须是 1-10080 的整数（分钟）')
  }
  const config: AutomationTaskConfig = {
    scope,
    interval_minutes: interval,
    detect_exit_ip: raw.detect_exit_ip === true,
    timeout_ms: Number(raw.timeout_ms ?? 10_000),
    failover_dead: raw.failover_dead !== false
  }
  if (!Number.isInteger(config.timeout_ms) || (config.timeout_ms as number) < 1000 || (config.timeout_ms as number) > 60_000) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'timeout_ms 必须在 1000-60000 之间')
  }
  if (scope === 'group') {
    const groupId = String(raw.group_id ?? '')
    const db = requireDb(state)
    if (!groupId || !db.prepare('SELECT id FROM proxy_groups WHERE id = ?').get(groupId)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'scope=group 时 group_id 必须指向存在的分组')
    }
    config.group_id = groupId
  }
  if (scope === 'ids') {
    const ids = raw.proxy_ids
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== 'string')) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'scope=ids 时 proxy_ids 必须是非空字符串数组')
    }
    const db = requireDb(state)
    const missing = (ids as string[]).filter((id) => !proxyExists(db, id))
    if (missing.length > 0) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, `以下代理不存在：${missing.join(', ')}`)
    }
    config.proxy_ids = ids as string[]
  }
  return config
}

let sharedScheduler: AutomationScheduler | null = null

export function getAutomationScheduler(state: AppState): AutomationScheduler {
  if (!sharedScheduler) {
    sharedScheduler = new AutomationScheduler(state, (taskId, trigger) => {
      const db = requireDb(state)
      const row = getTaskRow(db, taskId)
      const config = parseAutomationConfig(row.config_json)
      if (!config) {
        throw new AppError(ErrorCode.INVALID_ARGUMENT, '任务配置无效，无法执行')
      }
      return runPeriodicCheck(state, taskId, config, trigger)
    })
  }
  return sharedScheduler
}

/** 应用退出清理。 */
export function disposeAutomationScheduler(): void {
  sharedScheduler?.clearAll()
  sharedScheduler = null
}

export function registerAutomationCommands(registry: CommandRegistry): void {
  registry.register('automation_task_create', (args, state) => {
    const db = requireDb(state)
    const name = String(args.name ?? '').trim()
    if (name.length < 1 || name.length > 60) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '任务名称长度需在 1-60 之间')
    }
    const input = (args.config ?? args) as Record<string, unknown>
    const config = validateConfig(state, input)
    const id = randomUUID()
    const now = new Date().toISOString()
    const enabled = args.enabled === undefined ? 1 : args.enabled === true ? 1 : 0
    db.prepare(
      `INSERT INTO automation_tasks (id, name, task_type, config_json, enabled, next_run_at, last_run_at, last_status)
       VALUES (?, ?, 'periodic_check', ?, ?, ?, NULL, NULL)`
    ).run(id, name, JSON.stringify(config), enabled, now)
    getAutomationScheduler(state).syncFromDb()
    return rowToTask(getTaskRow(db, id))
  })

  registry.register('automation_task_update', (args, state) => {
    const db = requireDb(state)
    const id = String(args.id ?? '')
    const existing = getTaskRow(db, id)
    const name = args.name !== undefined ? String(args.name).trim() : existing.name
    if (name.length < 1 || name.length > 60) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '任务名称长度需在 1-60 之间')
    }
    let configJson = existing.config_json
    if (args.config !== undefined) {
      const config = validateConfig(state, (args.config ?? {}) as Record<string, unknown>)
      configJson = JSON.stringify(config)
    }
    const enabled =
      args.enabled !== undefined ? (args.enabled === true || args.enabled === 1 ? 1 : 0) : existing.enabled
    db.prepare(
      `UPDATE automation_tasks SET name = ?, config_json = ?, enabled = ? WHERE id = ?`
    ).run(name, configJson, enabled, id)
    getAutomationScheduler(state).syncFromDb()
    return rowToTask(getTaskRow(db, id))
  })

  registry.register('automation_task_delete', (args, state) => {
    const db = requireDb(state)
    const id = String(args.id ?? '')
    getTaskRow(db, id)
    db.prepare('DELETE FROM automation_tasks WHERE id = ?').run(id)
    getAutomationScheduler(state).syncFromDb()
    return { id, deleted: true }
  })

  registry.register('automation_task_list', (_args, state) => {
    const db = requireDb(state)
    const rows = db
      .prepare('SELECT * FROM automation_tasks ORDER BY rowid')
      .all() as unknown as TaskRow[]
    return rows.map(rowToTask)
  })

  registry.register('automation_task_run_now', async (args, state) => {
    const db = requireDb(state)
    const id = String(args.id ?? '')
    const row = getTaskRow(db, id)
    const config = parseAutomationConfig(row.config_json)
    if (!config) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '任务配置无效，无法执行')
    }
    const scheduler = getAutomationScheduler(state)
    if (scheduler.isRunning(id)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '任务正在运行中')
    }
    scheduler.markRunning(id, true)
    try {
      const summary = await runPeriodicCheck(state, id, config, 'manual')
      scheduler.syncFromDb()
      return summary
    } finally {
      scheduler.markRunning(id, false)
    }
  })
}
