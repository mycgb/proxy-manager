/**
 * 采集源定时调度器（TASK 08）。
 *
 * - 每个启用且带 interval 计划的来源一个 timer，运行后自动重排。
 * - 启动时对齐：错过窗口的来源延迟数秒后补跑（避免开屏并发风暴）。
 * - clearAll 在退出时调用，防止进程挂住。
 */
import type { AppState } from '../app/state'

export interface SourceSchedule {
  type: 'interval'
  intervalMinutes: number
}

export function parseSchedule(json: string | null | undefined): SourceSchedule | null {
  if (!json) return null
  try {
    const value = JSON.parse(json) as { type?: string; interval_minutes?: number }
    if (value.type === 'interval' && typeof value.interval_minutes === 'number' && value.interval_minutes > 0) {
      return { type: 'interval', intervalMinutes: value.interval_minutes }
    }
  } catch {
    // 计划格式无效 → 视为无计划
  }
  return null
}

/** 计算下一次运行时间（ISO）。 */
export function nextRunAt(schedule: SourceSchedule, lastRunAt: string | null | undefined): string {
  const intervalMs = schedule.intervalMinutes * 60_000
  const base = lastRunAt ? Date.parse(lastRunAt) : 0
  const next = Number.isFinite(base) ? Math.max(base + intervalMs, Date.now()) : Date.now()
  return new Date(next).toISOString()
}

const MIN_DELAY_MS = 5_000
const MAX_DELAY_MS = 10 * 60_000

export class SourceScheduler {
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly state: AppState
  private readonly runOne: (sourceId: string, trigger: 'schedule') => Promise<void>

  constructor(state: AppState, runOne: (sourceId: string, trigger: 'schedule') => Promise<void>) {
    this.state = state
    this.runOne = runOne
  }

  /** 对齐所有启用来源的 timer（启动或来源变更后调用）。 */
  syncFromDb(): void {
    const db = this.state.database
    if (!db) return
    // 先清掉全部再重建，避免陈旧 timer
    this.clearAll()
    const rows = db
      .prepare(`SELECT id, schedule_json, last_run_at FROM proxy_sources WHERE enabled = 1`)
      .all() as unknown as Array<{ id: string; schedule_json: string | null; last_run_at: string | null }>
    for (const row of rows) {
      const schedule = parseSchedule(row.schedule_json)
      if (!schedule) continue
      this.arm(row.id, schedule, row.last_run_at)
    }
    this.state.logger.info({ module: 'sources', event: 'scheduler_synced', timers: this.timers.size })
  }

  private arm(sourceId: string, schedule: SourceSchedule, lastRunAt: string | null): void {
    const intervalMs = schedule.intervalMinutes * 60_000
    let delay = MIN_DELAY_MS
    if (lastRunAt) {
      const elapsed = Date.now() - Date.parse(lastRunAt)
      const remaining = intervalMs - elapsed
      delay = Number.isFinite(remaining) ? Math.max(MIN_DELAY_MS, Math.min(remaining, MAX_DELAY_MS)) : MIN_DELAY_MS
    } else {
      delay = Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, intervalMs))
    }
    const timer = setTimeout(() => {
      this.timers.delete(sourceId)
      void this.runOne(sourceId, 'schedule').finally(() => {
        // 运行后按最新 last_run_at 重排
        this.syncFromDb()
      })
    }, delay)
    timer.unref?.()
    this.timers.set(sourceId, timer)
  }

  clear(sourceId: string): void {
    const timer = this.timers.get(sourceId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(sourceId)
    }
  }

  clearAll(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  get size(): number {
    return this.timers.size
  }
}
