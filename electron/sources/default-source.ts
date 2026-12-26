/**
 * 内置默认代理来源：ProxyScrape 官方 GitHub 镜像 CSV（每 5 分钟刷新一次）。
 *
 * 来源页面隐藏后，仍复用 TASK 08 的采集 / SSRF / 去重 / 历史 / 调度管线，
 * 只是由主进程在启动时幂等写入一条固定 ID 的来源记录，不需要用户手工配置。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { Logger } from '../logging/setup'

export const DEFAULT_SOURCE_ID = 'builtin-proxyscrape-csv'
export const DEFAULT_SOURCE_NAME = 'ProxyScrape 官方镜像 CSV（内置）'
export const DEFAULT_SOURCE_URL =
  'https://cdn.jsdelivr.net/gh/proxyscrape/free-proxy-list@main/proxies/all/data.csv'
export const DEFAULT_SOURCE_TYPE = 'api'
export const DEFAULT_INTERVAL_MINUTES = 5
export const DEFAULT_PARSER_CONFIG = JSON.stringify({ mode: 'csv' })
export const DEFAULT_SCHEDULE_CONFIG = JSON.stringify({
  type: 'interval',
  interval_minutes: DEFAULT_INTERVAL_MINUTES
})

export interface DefaultSourceResult {
  id: string
  created: boolean
  repaired: boolean
  /** 首次建源或从未成功运行过时，启动时立即补采一次。 */
  needsInitialRun: boolean
}

interface DefaultSourceRow {
  id: string
  url: string | null
  source_type: string
  parser_config_json: string
  schedule_json: string | null
  enabled: number
  last_run_at: string | null
}

/** 幂等确保内置来源存在且配置正确；不触碰用户自建来源。 */
export function ensureDefaultSource(db: DatabaseSync, logger?: Logger): DefaultSourceResult {
  const now = new Date().toISOString()
  const existing = db
    .prepare(
      `SELECT id, url, source_type, parser_config_json, schedule_json, enabled, last_run_at
       FROM proxy_sources WHERE id = ?`
    )
    .get(DEFAULT_SOURCE_ID) as unknown as DefaultSourceRow | undefined

  if (!existing) {
    db.prepare(
      `INSERT INTO proxy_sources (
        id, name, source_type, url, method, headers_json, body_template,
        parser_config_json, schedule_json, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'GET', NULL, NULL, ?, ?, 1, ?, ?)`
    ).run(
      DEFAULT_SOURCE_ID,
      DEFAULT_SOURCE_NAME,
      DEFAULT_SOURCE_TYPE,
      DEFAULT_SOURCE_URL,
      DEFAULT_PARSER_CONFIG,
      DEFAULT_SCHEDULE_CONFIG,
      now,
      now
    )
    logger?.info({
      module: 'sources',
      event: 'default_source_seeded',
      source_id: DEFAULT_SOURCE_ID,
      url: DEFAULT_SOURCE_URL,
      interval_minutes: DEFAULT_INTERVAL_MINUTES
    })
    return { id: DEFAULT_SOURCE_ID, created: true, repaired: false, needsInitialRun: true }
  }

  const repaired =
    existing.url !== DEFAULT_SOURCE_URL ||
    existing.source_type !== DEFAULT_SOURCE_TYPE ||
    existing.parser_config_json !== DEFAULT_PARSER_CONFIG ||
    existing.schedule_json !== DEFAULT_SCHEDULE_CONFIG ||
    existing.enabled !== 1

  if (repaired) {
    db.prepare(
      `UPDATE proxy_sources
       SET name = ?, source_type = ?, url = ?, parser_config_json = ?, schedule_json = ?,
           enabled = 1, updated_at = ?
       WHERE id = ?`
    ).run(
      DEFAULT_SOURCE_NAME,
      DEFAULT_SOURCE_TYPE,
      DEFAULT_SOURCE_URL,
      DEFAULT_PARSER_CONFIG,
      DEFAULT_SCHEDULE_CONFIG,
      now,
      DEFAULT_SOURCE_ID
    )
    logger?.info({
      module: 'sources',
      event: 'default_source_repaired',
      source_id: DEFAULT_SOURCE_ID,
      interval_minutes: DEFAULT_INTERVAL_MINUTES
    })
  }

  return {
    id: DEFAULT_SOURCE_ID,
    created: false,
    repaired,
    needsInitialRun: !existing.last_run_at
  }
}
