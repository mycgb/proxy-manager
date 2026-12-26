/** 基础命令：应用信息与应用设置（TASK 01）。 */
import type { CommandRegistry } from '../registry'
import { AppError, ErrorCode } from '../../shared/errors'

interface SettingsRow {
  value_json: string
}

export function registerBaseCommands(registry: CommandRegistry): void {
  registry.register('app_info', (_args, state) => {
    return {
      ...state.info,
      commands: registry.list(),
      uptimeSeconds: Math.floor(
        (Date.now() - new Date(state.info.startedAt).getTime()) / 1000
      )
    }
  })

  registry.register('settings_get', (args, state) => {
    const key = String(args.key ?? '')
    if (!key) throw new AppError(ErrorCode.INVALID_ARGUMENT, 'key is required')
    const db = state.database
    if (!db) throw new AppError(ErrorCode.DB_ERROR, 'database is not initialized')
    const row = db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get(key) as SettingsRow | undefined
    return { key, value: row ? JSON.parse(row.value_json) as unknown : null }
  })

  registry.register('settings_set', (args, state) => {
    const key = String(args.key ?? '')
    if (!key) throw new AppError(ErrorCode.INVALID_ARGUMENT, 'key is required')
    const db = state.database
    if (!db) throw new AppError(ErrorCode.DB_ERROR, 'database is not initialized')
    const value = args.value
    const json = JSON.stringify(value ?? null)
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(key, json, now)
    state.logger.info({ module: 'settings', event: 'settings_set', key })
    return { key, value: JSON.parse(json) as unknown, updated_at: now }
  })

  registry.register('settings_list', (_args, state) => {
    const db = state.database
    if (!db) throw new AppError(ErrorCode.DB_ERROR, 'database is not initialized')
    const rows = db
      .prepare('SELECT key, value_json, updated_at FROM app_settings ORDER BY key')
      .all() as Array<{ key: string; value_json: string; updated_at: string }>
    return rows.map((row) => ({
      key: row.key,
      value: JSON.parse(row.value_json) as unknown,
      updated_at: row.updated_at
    }))
  })
}
