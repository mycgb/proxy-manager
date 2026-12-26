/** 数据库验收脚本：检查 db 文件、迁移记录、表与 PRAGMA。 */
import { createRequire } from 'node:module'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, platform } from 'node:os'

const require = createRequire(import.meta.url)
const argDir = process.argv[2]
const dataDir =
  argDir ||
  process.env.PROXY_MANAGER_DATA_DIR ||
  (platform() === 'win32'
    ? join(homedir(), 'AppData', 'Roaming', 'proxy-manager')
    : join(homedir(), '.config', 'proxy-manager'))
const dbPath = join(dataDir, 'proxy_manager.db')

if (!existsSync(dbPath)) {
  console.error('[db:check] 未找到数据库：', dbPath)
  console.error('请先运行 npm run dev 启动应用。')
  process.exit(1)
}

const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(dbPath)
const migrations = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all()
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
const fk = db.prepare('PRAGMA foreign_keys').get()
const journal = db.prepare('PRAGMA journal_mode').get()
const busytimeout = db.prepare('PRAGMA busy_timeout').get()

console.log('[db:check] 数据库:', dbPath)
console.log('[db:check] 迁移:', migrations.map((m) => `${m.version}:${m.name}`).join(', ') || '(无)')
console.log('[db:check] 表数量:', tables.length)
console.log('[db:check] 表:', tables.map((t) => t.name).join(', '))
console.log('[db:check] PRAGMA foreign_keys =', fk?.foreign_keys)
console.log('[db:check] PRAGMA journal_mode =', journal?.journal_mode)
console.log('[db:check] PRAGMA busy_timeout =', busytimeout?.timeout)
console.log('[db:check] 日志目录:', join(dataDir, 'logs'))
console.log('[db:check] 日志文件:', existsSync(join(dataDir, 'logs')) ? readdirSync(join(dataDir, 'logs')).join(', ') : '(无)')

const ok = migrations.length > 0 && tables.length >= 13 && Number(fk?.foreign_keys) === 1
db.close()
if (!ok) {
  console.error('[db:check] 验收失败：迁移或表结构不完整')
  process.exit(1)
}
console.log('[db:check] PASS')
