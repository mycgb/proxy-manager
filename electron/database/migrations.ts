/**
 * SQLite 初始化与迁移执行器（对应规格 §8 / TASK 01）。
 * 使用 Electron 内嵌 Node 的 node:sqlite（零原生模块）。
 * 所有 schema 变更必须通过 migrations/*.sql，禁止运行时拼接 DDL。
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AppError, ErrorCode } from '../shared/errors'

export interface MigrationRecord {
  version: number
  name: string
  applied_at: string
}

export interface DatabaseHandle {
  db: DatabaseSync
  path: string
  version: number
  applied: MigrationRecord[]
}

const MIGRATION_TABLE = 'schema_migrations'

/** 解析迁移目录：兼容编译输出、开发源码和测试环境。 */
export function resolveMigrationsDir(explicit?: string): string {
  if (explicit) return explicit
  const candidates = [
    join(__dirname, 'database', 'migrations'),
    join(__dirname, 'migrations'),
    join(__dirname, '..', 'database', 'migrations'),
    join(process.cwd(), 'electron', 'database', 'migrations')
  ]
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  throw new AppError(ErrorCode.DB_ERROR, 'migrations directory not found')
}

export function openDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA busy_timeout = 5000;')
  return db
}

export function listMigrationFiles(migrationsDir: string): Array<{ version: number; name: string; path: string }> {
  if (!existsSync(migrationsDir)) {
    throw new AppError(ErrorCode.DB_ERROR, `migrations directory missing: ${migrationsDir}`)
  }
  return readdirSync(migrationsDir)
    .filter((name) => /^\d+_.+\.sql$/.test(name))
    .sort()
    .map((name) => ({
      version: Number.parseInt(name.slice(0, name.indexOf('_')), 10),
      name,
      path: join(migrationsDir, name)
    }))
}

export function getAppliedMigrations(db: DatabaseSync): MigrationRecord[] {
  db.exec(
    `CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`
  )
  return db
    .prepare(`SELECT version, name, applied_at FROM ${MIGRATION_TABLE} ORDER BY version`)
    .all() as unknown as MigrationRecord[]
}

export function runMigrations(db: DatabaseSync, migrationsDir: string): MigrationRecord[] {
  const applied = getAppliedMigrations(db)
  const appliedVersions = new Set(applied.map((row) => row.version))
  const newlyApplied: MigrationRecord[] = []

  for (const file of listMigrationFiles(migrationsDir)) {
    if (appliedVersions.has(file.version)) continue
    const sql = readFileSync(file.path, 'utf8')
    const appliedAt = new Date().toISOString()
    db.exec('BEGIN;')
    try {
      db.exec(sql)
      db.prepare(
        `INSERT INTO ${MIGRATION_TABLE} (version, name, applied_at) VALUES (?, ?, ?)`
      ).run(file.version, file.name, appliedAt)
      db.exec('COMMIT;')
    } catch {
      db.exec('ROLLBACK;')
      throw new AppError(
        ErrorCode.DB_ERROR,
        `migration ${file.name} failed`,
        { migration: file.name }
      )
    }
    newlyApplied.push({ version: file.version, name: file.name, applied_at: appliedAt })
  }
  return newlyApplied
}

export function getSchemaVersion(db: DatabaseSync): number {
  const applied = getAppliedMigrations(db)
  return applied.length > 0 ? applied[applied.length - 1].version : 0
}

export function initializeDatabase(options: {
  dbPath: string
  migrationsDir?: string
}): DatabaseHandle {
  const dir = resolveMigrationsDir(options.migrationsDir)
  const db = openDatabase(options.dbPath)
  const applied = runMigrations(db, dir)
  return { db, path: options.dbPath, version: getSchemaVersion(db), applied }
}
