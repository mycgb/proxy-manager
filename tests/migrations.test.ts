import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  initializeDatabase,
  openDatabase,
  runMigrations,
  getSchemaVersion,
  getAppliedMigrations
} from '../electron/database/migrations'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-migrate-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const sourceMigrations = join(process.cwd(), 'electron', 'database', 'migrations')

describe('SQLite 初始化与迁移', () => {
  it('创建数据库、应用 001_init.sql 并设置 PRAGMA', () => {
    const dbPath = join(dir, 'proxy_manager.db')
    const handle = initializeDatabase({ dbPath, migrationsDir: sourceMigrations })
    expect(existsSync(dbPath)).toBe(true)
    // 001 + 002（TASK 08）+ 003（TASK 07）+ 004（TASK 09）+ 005（TASK 05 故障转移候选）
    expect(handle.version).toBe(5)
    expect(handle.applied.map((m) => m.name)).toEqual([
      '001_init.sql',
      '002_source_fetch_history.sql',
      '003_system_proxy_columns.sql',
      '004_check_endpoint.sql',
      '005_route_failover.sql'
    ])

    const tables = handle.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
    const names = tables.map((t) => t.name)
    for (const required of [
      'proxies', 'proxy_groups', 'proxy_sources', 'browser_instances', 'proxy_routes',
      'system_proxy_settings', 'proxy_check_history', 'traffic_statistics', 'proxy_sessions',
      'automation_tasks', 'network_events', 'app_settings', 'schema_migrations',
      'source_fetch_history'
    ]) {
      expect(names).toContain(required)
    }
    expect(handle.db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 })
    expect(handle.db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' })
    expect(handle.db.prepare('PRAGMA busy_timeout').get()).toMatchObject({ timeout: 5000 })
    handle.db.close()
  })

  it('重复初始化幂等，不重复应用迁移', () => {
    const dbPath = join(dir, 'proxy_manager.db')
    const first = initializeDatabase({ dbPath, migrationsDir: sourceMigrations })
    first.db.close()
    const second = initializeDatabase({ dbPath, migrationsDir: sourceMigrations })
    expect(second.applied).toEqual([])
    expect(getSchemaVersion(second.db)).toBe(5)
    expect(getAppliedMigrations(second.db)).toHaveLength(5)
    second.db.close()
  })

  it('新增迁移文件按顺序应用', () => {
    const customDir = join(dir, 'migrations')
    mkdirSync(customDir)
    writeFileSync(join(customDir, '001_a.sql'), 'CREATE TABLE t1 (a INTEGER);')
    writeFileSync(join(customDir, '002_b.sql'), 'CREATE TABLE t2 (b INTEGER);')
    const db = openDatabase(join(dir, 'test.db'))
    expect(runMigrations(db, customDir)).toHaveLength(2)
    expect(getSchemaVersion(db)).toBe(2)
    expect(runMigrations(db, customDir)).toHaveLength(0)
    db.close()
  })

  it('失败的迁移整体回滚且不记录版本', () => {
    const customDir = join(dir, 'migrations')
    mkdirSync(customDir)
    writeFileSync(join(customDir, '001_ok.sql'), 'CREATE TABLE t1 (a INTEGER);')
    writeFileSync(join(customDir, '002_bad.sql'), 'THIS IS NOT SQL;')
    const db = openDatabase(join(dir, 'test.db'))
    expect(() => runMigrations(db, customDir)).toThrow(/002_bad.sql failed/)
    expect(getAppliedMigrations(db).map((m) => m.name)).toEqual(['001_ok.sql'])
    db.close()
    expect(readFileSync(join(customDir, '002_bad.sql'), 'utf8')).toContain('NOT SQL')
  })
})
