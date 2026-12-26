/** 内置默认来源测试：幂等写入、配置修复、5 分钟计划。 */
import { describe, expect, it } from 'vitest'
import { initializeDatabase } from '../electron/database/migrations'
import {
  DEFAULT_INTERVAL_MINUTES,
  DEFAULT_PARSER_CONFIG,
  DEFAULT_SCHEDULE_CONFIG,
  DEFAULT_SOURCE_ID,
  DEFAULT_SOURCE_URL,
  ensureDefaultSource
} from '../electron/sources/default-source'
import { parseSchedule } from '../electron/sources/scheduler'

function buildDb() {
  return initializeDatabase({ dbPath: ':memory:' }).db
}

describe('ensureDefaultSource', () => {
  it('首次调用创建固定 ID 的来源，CSV 解析 + 5 分钟计划 + 启用，并要求首启补采', () => {
    const db = buildDb()
    const result = ensureDefaultSource(db)
    expect(result).toEqual({
      id: DEFAULT_SOURCE_ID,
      created: true,
      repaired: false,
      needsInitialRun: true
    })
    const row = db
      .prepare('SELECT * FROM proxy_sources WHERE id = ?')
      .get(DEFAULT_SOURCE_ID) as unknown as Record<string, unknown>
    expect(row.url).toBe(DEFAULT_SOURCE_URL)
    expect(row.parser_config_json).toBe(DEFAULT_PARSER_CONFIG)
    expect(row.schedule_json).toBe(DEFAULT_SCHEDULE_CONFIG)
    expect(row.enabled).toBe(1)
    expect(parseSchedule(row.schedule_json as string)?.intervalMinutes).toBe(DEFAULT_INTERVAL_MINUTES)
  })

  it('重复调用幂等，不产生重复来源', () => {
    const db = buildDb()
    ensureDefaultSource(db)
    const second = ensureDefaultSource(db)
    expect(second.created).toBe(false)
    expect(second.repaired).toBe(false)
    const count = db.prepare('SELECT COUNT(*) n FROM proxy_sources').get() as unknown as { n: number }
    expect(count.n).toBe(1)
  })

  it('配置漂移时自动修复回默认 CSV 与 5 分钟计划', () => {
    const db = buildDb()
    ensureDefaultSource(db)
    db.prepare('UPDATE proxy_sources SET url = ?, enabled = 0, schedule_json = NULL WHERE id = ?')
      .run('https://proxyscrape.com/free-proxy-list', DEFAULT_SOURCE_ID)
    const repaired = ensureDefaultSource(db)
    expect(repaired.created).toBe(false)
    expect(repaired.repaired).toBe(true)
    const row = db
      .prepare('SELECT url, enabled, schedule_json FROM proxy_sources WHERE id = ?')
      .get(DEFAULT_SOURCE_ID) as unknown as Record<string, unknown>
    expect(row.url).toBe(DEFAULT_SOURCE_URL)
    expect(row.enabled).toBe(1)
    expect(row.schedule_json).toBe(DEFAULT_SCHEDULE_CONFIG)
  })

  it('已有 last_run_at 时不重复触发首启补采', () => {
    const db = buildDb()
    ensureDefaultSource(db)
    db.prepare('UPDATE proxy_sources SET last_run_at = ? WHERE id = ?')
      .run(new Date().toISOString(), DEFAULT_SOURCE_ID)
    expect(ensureDefaultSource(db).needsInitialRun).toBe(false)
  })
})
