/** 统一开发入口：启动 Vite，再启动 Electron（规格 §16 统一脚本要求）。 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import http from 'node:http'

const require = createRequire(import.meta.url)
const root = process.cwd()
const electronPath = require('electron')
const mainEntry = join(root, 'dist-electron', 'main.js')
const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js')
const devUrl = process.env.PROXY_MANAGER_DEV_URL ?? 'http://127.0.0.1:5173'

const children = []
function cleanup() {
  for (const child of children) {
    if (!child.killed) child.kill()
  }
}
process.on('SIGINT', () => { cleanup(); process.exit(0) })
process.on('SIGTERM', () => { cleanup(); process.exit(0) })
process.on('exit', cleanup)

function run(cmd, args, options = {}) {
  const child = spawn(cmd, args, { cwd: root, stdio: 'inherit', ...options })
  children.push(child)
  return child
}

function needsMainBuild() {
  if (!existsSync(mainEntry)) return true
  const entryTime = statSync(mainEntry).mtimeMs
  const sources = [join(root, 'electron', 'main.ts')]
  return sources.some((file) => existsSync(file) && statSync(file).mtimeMs > entryTime)
}

async function waitForServer(url, timeoutMs = 30000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const req = http.get(url, (res) => {
        res.resume()
        resolve(res.statusCode !== undefined && res.statusCode < 500)
      })
      req.on('error', () => resolve(false))
      req.setTimeout(1000, () => { req.destroy(); resolve(false) })
    })
    if (ok) return true
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return false
}

async function main() {
  if (needsMainBuild()) {
    console.log('[dev] 构建主进程…')
    await new Promise((resolve) => {
      const tsc = run(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['tsc', '-p', 'tsconfig.main.json'])
      tsc.on('exit', resolve)
    })
    await import('./copy-assets.mjs')
  }

  console.log('[dev] 启动 Vite…')
  run(process.execPath, [viteBin])

  const ready = await waitForServer(devUrl.replace('localhost', '127.0.0.1'))
  if (!ready) {
    console.error('[dev] Vite 未在 30 秒内就绪')
    cleanup()
    process.exit(1)
  }

  console.log(`[dev] 启动 Electron → ${devUrl}`)
  // 宿主 IDE（Electron 桌面）可能注入 ELECTRON_RUN_AS_NODE=1，会让本应用退化为纯 Node 模式
  const electronEnv = { ...process.env, PROXY_MANAGER_DEV_URL: devUrl }
  delete electronEnv.ELECTRON_RUN_AS_NODE
  // 以管理员权限运行时 Chromium 沙箱无法初始化（本机环境），仅开发模式附加 --no-sandbox
  const electronArgs = ['.']
  if (process.env.PROXY_MANAGER_NO_SANDBOX !== '0') electronArgs.push('--no-sandbox')
  if (process.env.PROXY_MANAGER_REMOTE_DEBUG) {
    electronArgs.push(`--remote-debugging-port=${process.env.PROXY_MANAGER_REMOTE_DEBUG}`)
  }
  const electron = spawn(electronPath, electronArgs, {
    cwd: root,
    stdio: 'inherit',
    env: electronEnv
  })
  children.push(electron)
  electron.on('exit', (code) => {
    cleanup()
    process.exit(code ?? 0)
  })
}

main().catch((error) => {
  console.error('[dev]', error)
  cleanup()
  process.exit(1)
})
