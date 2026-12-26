/** 构建后复制非 TS 资源（SQL 迁移）到 dist-electron。 */
import { copyFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const from = join(root, 'electron', 'database', 'migrations')
const to = join(root, 'dist-electron', 'database', 'migrations')

if (existsSync(from)) {
  mkdirSync(to, { recursive: true })
  let count = 0
  for (const name of readdirSync(from)) {
    if (!name.endsWith('.sql')) continue
    copyFileSync(join(from, name), join(to, name))
    count += 1
  }
  console.log(`[assets] ${count} 个迁移文件 → ${to}`)
}
