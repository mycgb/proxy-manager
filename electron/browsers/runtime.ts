/** 浏览器运行时状态（TASK 06）。内存态：应用重启后按进程探测尽力恢复。 */
import { isPidAlive, killProcessTree, type LaunchPlan } from './launcher'
import { prepareFirefoxProfile } from './launcher'
import { spawn } from 'node:child_process'
import { AppError, ErrorCode } from '../shared/errors'

interface RunningEntry {
  pid: number
  startedAt: string
  child: import('node:child_process').ChildProcess | null
  /** 应用重启后从 DB 恢复的 pid（无 child 句柄）。 */
  recovered: boolean
  /** 进程自行退出时记录退出码（正常 stop 不会记录）。 */
  exitCode?: number | null
}

export interface RunningStatus {
  running: boolean
  pid: number | null
  started_at: string | null
  uptime_seconds: number | null
}

export class BrowserRuntime {
  private readonly running = new Map<string, RunningEntry>()
  private readonly lastExitCode = new Map<string, number | null>()

  /** 启动进程并登记。 */
  start(instanceId: string, plan: LaunchPlan, prepareProfile: boolean): { pid: number; startedAt: string } {
    if (this.running.has(instanceId)) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '该实例已在运行中')
    }
    if (prepareProfile && plan.firefoxPrefs !== null) {
      prepareFirefoxProfile(extractProfileDir(plan), plan.firefoxPrefs)
    }
    const child = spawn(plan.executablePath, plan.args, {
      detached: false,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: false
    })
    // 收集 stderr 前 2KB 用于启动失败诊断（Chrome/Edge 启动报错会写 stderr）
    let stderrTail = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrTail.length < 2048) stderrTail += chunk.toString('utf8')
    })
    // spawn 失败（exe 不存在等）：Windows 下 spawn 异步报错，监听 error 防崩溃
    const startedAt = new Date().toISOString()
    let failed = false
    child.once('error', () => {
      failed = true
      this.running.delete(instanceId)
    })
    child.once('exit', (code) => {
      // 只在仍登记时清理（正常 stop 会先移除登记）
      const entry = this.running.get(instanceId)
      this.lastExitCode.set(instanceId, code ?? null)
      if (entry && entry.pid === child.pid) {
        this.running.delete(instanceId)
        entry.exitCode = code ?? null
      }
    })
    if (child.pid === undefined) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '浏览器可执行文件无法启动（路径无效或权限不足）')
    }
    if (failed) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '浏览器启动失败')
    }
    this.running.set(instanceId, { pid: child.pid, startedAt, child, recovered: false })
    return { pid: child.pid, startedAt }
  }

  /** 停止实例：结束进程树。未运行抛 BROWSER_NOT_RUNNING。 */
  async stop(instanceId: string): Promise<{ pid: number; uptime_seconds: number }> {
    const entry = this.running.get(instanceId)
    if (!entry) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, '该实例未在运行')
    }
    const uptime = Math.max(0, Math.floor((Date.now() - Date.parse(entry.startedAt)) / 1000))
    await killProcessTree(entry.pid)
    entry.child?.removeAllListeners()
    this.running.delete(instanceId)
    return { pid: entry.pid, uptime_seconds: uptime }
  }

  /** 查询状态：内存登记 + pid 存活探测双确认。 */
  status(instanceId: string): RunningStatus {
    const entry = this.running.get(instanceId)
    if (!entry) {
      return { running: false, pid: null, started_at: null, uptime_seconds: null }
    }
    if (!isPidAlive(entry.pid)) {
      // 进程已自行退出，清理登记
      this.running.delete(instanceId)
      return { running: false, pid: null, started_at: null, uptime_seconds: null }
    }
    const uptime = Math.max(0, Math.floor((Date.now() - Date.parse(entry.startedAt)) / 1000))
    return { running: true, pid: entry.pid, started_at: entry.startedAt, uptime_seconds: uptime }
  }

  isRunning(instanceId: string): boolean {
    return this.status(instanceId).running
  }

  /** 清理登记（进程已自行退出或需要丢弃句柄时不杀进程）。 */
  discard(instanceId: string): void {
    const entry = this.running.get(instanceId)
    entry?.child?.removeAllListeners()
    this.running.delete(instanceId)
  }

  /** 等待稳定运行或捕获快速退出（沙箱崩溃降级判定用）。 */
  async waitForStable(instanceId: string, stableMs: number): Promise<{ stable: boolean; exitCode: number | null }> {
    const deadline = Date.now() + stableMs
    for (;;) {
      if (!this.running.has(instanceId)) {
        return { stable: false, exitCode: this.lastExitCode.get(instanceId) ?? null }
      }
      if (Date.now() >= deadline) {
        return { stable: true, exitCode: null }
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }

  /** 应用退出时停止所有由本进程启动的浏览器（恢复来的除外——非本进程启动不越权）。 */
  async stopAllOwned(): Promise<void> {
    const owned = [...this.running.entries()].filter(([, entry]) => !entry.recovered)
    for (const [id, entry] of owned) {
      await killProcessTree(entry.pid)
      entry.child?.removeAllListeners()
      this.running.delete(id)
    }
  }
}

/** 从 --user-data-dir 参数里取回 profile 目录。 */
function extractProfileDir(plan: LaunchPlan): string {
  const flag = plan.args.find((arg) => arg.startsWith('--user-data-dir='))
  if (!flag) throw new AppError(ErrorCode.INVALID_ARGUMENT, '启动计划缺少 --user-data-dir')
  return flag.slice('--user-data-dir='.length)
}
