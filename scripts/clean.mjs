/** 清理构建产物（不触碰 node_modules、.workbuddy 与用户数据）。 */
import { rmSync } from 'node:fs'
import { join } from 'node:path'

for (const dir of ['dist', 'dist-electron', 'coverage', '.tmp-check']) {
  rmSync(join(process.cwd(), dir), { recursive: true, force: true })
}
console.log('[clean] 已清理构建产物')
