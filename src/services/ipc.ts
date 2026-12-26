/** 所有 IPC 命令统一通过 service 层调用（规格 §15.2）。 */
import type { ApiResult } from '@shared/api'

export class IpcError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'IpcError'
    this.code = code
    this.details = details
  }
}

export async function invoke<T>(
  command: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  if (!window.api) {
    throw new IpcError('IPC_UNAVAILABLE', 'IPC bridge is not available')
  }
  const result: ApiResult<T> = await window.api.invoke<T>(command, args)
  if (!result.ok) {
    throw new IpcError(result.error.code, result.error.message, result.error.details)
  }
  return result.data
}

export interface AppInfo {
  name: string
  version: string
  platform: string
  arch: string
  electronVersion: string
  nodeVersion: string
  userDataDir: string
  logDir: string
  dbPath: string
  schemaVersion: number
  startedAt: string
  commands: string[]
  uptimeSeconds: number
}

export interface SettingItem {
  key: string
  value: unknown
  updated_at: string
}

export const appService = {
  info: () => invoke<AppInfo>('app_info')
}

export const settingsService = {
  get: (key: string) => invoke<{ key: string; value: unknown }>('settings_get', { key }),
  set: (key: string, value: unknown) =>
    invoke<{ key: string; value: unknown; updated_at: string }>('settings_set', { key, value }),
  list: () => invoke<SettingItem[]>('settings_list')
}

/* ---------------- TASK 02：代理数据管理 ---------------- */

export const PROTOCOLS = ['http', 'https', 'socks4', 'socks4a', 'socks5'] as const
export type ProxyProtocol = (typeof PROTOCOLS)[number]

export interface ProxyRecord {
  id: string
  name: string
  protocol: ProxyProtocol
  host: string
  port: number
  credential_ref: string | null
  country: string | null
  region: string | null
  status: 'unknown' | 'alive' | 'dead' | 'checking'
  latency_ms: number | null
  exit_ip: string | null
  source_id: string | null
  group_id: string | null
  remark: string | null
  created_at: string
  updated_at: string
  last_checked_at: string | null
  group_name?: string | null
  has_credentials?: boolean
}

export interface ProxyPage {
  items: ProxyRecord[]
  total: number
  page: number
  pageSize: number
}

export interface ProxyListFilter {
  protocol?: string
  status?: string
  group_id?: string
  country?: string
  keyword?: string
}

export type ProxySortField =
  | 'name' | 'protocol' | 'host' | 'port' | 'has_credentials'
  | 'status' | 'latency_ms' | 'exit_ip' | 'group_name' | 'country'
  | 'remark' | 'created_at' | 'last_checked_at'

export interface ProxySort {
  field: ProxySortField
  direction: 'asc' | 'desc'
}

export interface ProxyGroup {
  id: string
  name: string
  color: string | null
  sort_order: number
  created_at: string
  proxy_count: number
}

export interface ProxyImportSummary {
  total: number
  created: number
  skipped: number
  issues: Array<{ line: number; message: string }>
  created_ids: string[]
}

export interface ProxyExportResult {
  filename: string
  mime: string
  content: string
  count: number
}

/** 代理检测结果（TASK 03）。 */
export interface ProxyCheckResult {
  proxyId: string
  status: 'alive' | 'dead'
  latencyMs: number | null
  targetRttMs: number | null
  exitIp: string | null
  exitIpEndpoint: string | null
  /** 本次实际访问校验的网站地址；未设置则为 null。 */
  verifyUrl?: string | null
  /** 检测网站返回的真实 HTTP 状态码；未做网站校验或请求失败时为 null。 */
  verifyStatusCode?: number | null
  errorCode: string | null
  errorMessage: string | null
  checkedAt: string
}

export interface ProxyBatchCheckResult {
  results: ProxyCheckResult[]
  summary: { total: number; alive: number; dead: number }
}

export interface ProxyTestOptions {
  timeout_ms?: number
  detect_exit_ip?: boolean
  exit_ip_endpoint?: string
  /** 检测目标网站（http/https）；设置后必须真实访问成功才标为可用。 */
  verify_url?: string
  /** 检测网站响应体必须包含的预期关键字（可选）。 */
  verify_keyword?: string
}

export const proxyService = {
  list: (
    filter?: ProxyListFilter,
    pagination?: { page?: number; pageSize?: number },
    sort?: ProxySort
  ) => invoke<ProxyPage>('proxy_list', { filter: filter ?? {}, pagination: pagination ?? {}, sort }),
  get: (id: string) => invoke<ProxyRecord>('proxy_get', { id }),
  create: (input: Partial<ProxyRecord> & { username?: string; password?: string }) =>
    invoke<ProxyRecord>('proxy_create', { input }),
  update: (id: string, input: Partial<ProxyRecord> & { username?: string; password?: string | null }) =>
    invoke<ProxyRecord>('proxy_update', { id, input }),
  remove: (id: string) => invoke<{ deleted: string }>('proxy_delete', { id }),
  batchRemove: (ids: string[]) =>
    invoke<{ deleted: number; skipped: Array<{ id: string; code: string; message: string }> }>(
      'proxy_batch_delete', { ids }
    ),
  import: (format: 'txt' | 'csv' | 'json', content: string, groupId?: string | null) =>
    invoke<ProxyImportSummary>('proxy_import', { format, content, group_id: groupId ?? null }),
  export: (ids: string[], format: 'txt' | 'csv' | 'json', includeCredentials = false) =>
    invoke<ProxyExportResult>('proxy_export', { ids, format, include_credentials: includeCredentials }),
  /** 单条真实检测：握手 + 可选出口 IP（TASK 03）。 */
  test: (id: string, options?: ProxyTestOptions) =>
    invoke<{ result: ProxyCheckResult }>('proxy_test', { proxy_id: id, options: options ?? {} }),
  /** 批量真实检测，concurrency 默认 5。 */
  batchTest: (ids: string[], options?: ProxyTestOptions, concurrency?: number) =>
    invoke<ProxyBatchCheckResult>('proxy_batch_test', {
      ids,
      options: options ?? {},
      concurrency: concurrency ?? 5
    })
}

export const groupService = {
  list: () => invoke<ProxyGroup[]>('proxy_group_list'),
  create: (name: string, color?: string | null) =>
    invoke<ProxyGroup>('proxy_group_create', { name, color: color ?? null }),
  update: (id: string, input: { name?: string; color?: string | null; sort_order?: number }) =>
    invoke<ProxyGroup>('proxy_group_update', { id, ...input }),
  remove: (id: string) =>
    invoke<{ deleted: string; unbound_proxies: number }>('proxy_group_delete', { id })
}

/** 采集来源（TASK 08）。 */
export interface SourceFetchSummary {
  source_id: string
  trigger: string
  status: 'success' | 'partial' | 'failed' | 'blocked'
  http_status: number | null
  bytes: number | null
  redirect_count: number | null
  final_url: string | null
  items_found: number
  items_imported: number
  items_duplicate: number
  items_invalid: number
  items_removed?: number
  issues: number
  error_code: string | null
  error_message: string | null
  duration_ms: number
  history_id: string
}

export interface SourceFetchHistory {
  id: string
  source_id: string
  trigger: string
  status: string
  http_status: number | null
  bytes: number | null
  redirect_count: number | null
  final_url: string | null
  items_found: number
  items_imported: number
  items_duplicate: number
  items_invalid: number
  error_code: string | null
  error_message: string | null
  duration_ms: number
  started_at: string
  finished_at: string
}

export interface SourceRecord {
  id: string
  name: string
  source_type: 'website' | 'api' | 'file'
  url: string | null
  method: string
  headers: Record<string, string> | null
  body_template: string | null
  parser_config: { mode?: string; pattern?: string }
  schedule: { type: 'interval'; intervalMinutes: number } | null
  next_run_at: string | null
  enabled: boolean
  last_run_at: string | null
  last_status: string | null
  created_at: string
  updated_at: string
}

export interface SourceFileImportSummary {
  total: number
  imported: number
  duplicate: number
  invalid: number
  issues: Array<{ line: number; message: string }>
}

export const sourceService = {
  list: () => invoke<SourceRecord[]>('source_list'),
  create: (input: Record<string, unknown>) => invoke<SourceRecord>('source_create', input),
  update: (id: string, input: Record<string, unknown>) =>
    invoke<SourceRecord>('source_update', { id, ...input }),
  remove: (id: string) => invoke<{ id: string; deleted: boolean }>('source_delete', { id }),
  test: (id: string) => invoke<SourceFetchSummary>('source_test', { id }),
  run: (id: string, cacheBust = false, syncMode?: 'append' | 'dedup_replace') =>
    invoke<SourceFetchSummary>('source_run', { id, cache_bust: cacheBust, sync_mode: syncMode }),
  stop: (id: string) => invoke<{ id: string; stopped: boolean }>('source_stop', { id }),
  history: (id: string, page = 1, pageSize = 50) =>
    invoke<{ total: number; items: SourceFetchHistory[] }>('source_history', {
      id,
      pagination: { page, pageSize }
    }),
  importFile: (path: string, format: string) =>
    invoke<SourceFileImportSummary>('source_import_file', { path, format })
}

/** 浏览器管理（TASK 06）。 */
export interface BrowserScanCandidate {
  browser_type: 'chrome' | 'edge' | 'firefox' | 'brave'
  name: string
  executable_path: string
}

export interface BrowserInstance {
  id: string
  name: string
  browser_type: 'chrome' | 'edge' | 'firefox' | 'brave'
  executable_path: string
  profile_path: string
  local_host: string
  local_port: number
  proxy_mode: 'direct' | 'manual' | 'auto'
  require_proxy: boolean
  enabled: boolean
  created_at: string
  updated_at: string
  bound_proxy: { id: string; name: string; protocol: string; host: string; port: number } | null
  route_generation: number
  running: boolean
  pid: number | null
  started_at: string | null
  uptime_seconds: number | null
}

export interface BrowserStartResult {
  instance_id: string
  pid: number
  started_at: string
  proxy_used: boolean
  degraded?: boolean
  warning: string | null
}

export const browserService = {
  scan: () => invoke<BrowserScanCandidate[]>('browser_scan'),
  list: () => invoke<BrowserInstance[]>('browser_list'),
  add: (input: Record<string, unknown>) => invoke<BrowserInstance>('browser_add', input),
  update: (id: string, input: Record<string, unknown>) =>
    invoke<BrowserInstance>('browser_update', { id, ...input }),
  remove: (id: string) => invoke<{ id: string; deleted: boolean }>('browser_delete', { id }),
  createProfile: (browserId: string, name: string) =>
    invoke<BrowserInstance>('browser_profile_create', { browser_id: browserId, input: { name } }),
  deleteProfile: (instanceId: string) =>
    invoke<{ id: string; deleted: boolean }>('browser_profile_delete', { instance_id: instanceId }),
  start: (instanceId: string, url?: string) =>
    invoke<BrowserStartResult>('browser_start', { instance_id: instanceId, ...(url ? { url } : {}) }),
  stop: (instanceId: string) =>
    invoke<{ instance_id: string; stopped: boolean; uptime_seconds: number }>('browser_stop', {
      instance_id: instanceId
    }),
  bindProxy: (instanceId: string, proxyId: string, expectedGeneration: number) =>
    invoke<BrowserInstance>('browser_bind_proxy', {
      instance_id: instanceId,
      proxy_id: proxyId,
      expected_generation: expectedGeneration
    }),
  unbindProxy: (instanceId: string, expectedGeneration: number) =>
    invoke<BrowserInstance>('browser_unbind_proxy', {
      instance_id: instanceId,
      expected_generation: expectedGeneration
    }),
  getStatus: (instanceId: string) => invoke<BrowserInstance>('browser_get_status', { instance_id: instanceId })
}

/* ---------------- TASK 07：系统代理 ---------------- */

export interface SystemProxySnapshot {
  platform: 'windows' | 'macos' | 'linux'
  service_id: string
  raw: Record<string, string | null>
  summary: string
}

export interface SystemProxyRecord {
  enabled: boolean
  generation: number
  upstream: { id: string; name: string; protocol: string; host: string; port: number } | null
  has_backup: boolean
  backup_taken_at: string | null
  local_port: number
  updated_at: string
}

export interface SystemProxyStatus {
  platform: 'windows' | 'macos' | 'linux'
  supported: boolean
  unsupported_reason: string | null
  capabilities: string
  current: SystemProxySnapshot | null
  record: SystemProxyRecord
  recovery_required: boolean
  recovery_message: string | null
  drift: boolean | null
}

export interface SystemProxyRestoreConfirm {
  needs_confirm: true
  drift_fields: string[]
  backup_summary: string
  message: string
}

export interface SystemProxyRestoreResult {
  restored: true
  was_enabled: boolean
  drift: boolean
  drift_fields: string[]
  backup_summary: string
  status: SystemProxyStatus
}

export const systemProxyService = {
  get: () => invoke<SystemProxyStatus>('system_proxy_get'),
  enable: (proxyId: string, expectedGeneration: number, bypass?: string[]) =>
    invoke<{ record: SystemProxyRecord; backup_summary: string; status: SystemProxyStatus }>(
      'system_proxy_enable',
      {
        proxy_id: proxyId,
        expected_generation: expectedGeneration,
        ...(bypass ? { bypass } : {})
      }
    ),
  disable: (expectedGeneration: number) =>
    invoke<{ record: SystemProxyRecord; restored_summary: string; status: SystemProxyStatus }>(
      'system_proxy_disable',
      {
        expected_generation: expectedGeneration
      }
    ),
  switchProxy: (proxyId: string, expectedGeneration: number) =>
    invoke<{ record: SystemProxyRecord; status: SystemProxyStatus }>('system_proxy_switch', {
      proxy_id: proxyId,
      expected_generation: expectedGeneration
    }),
  backup: () =>
    invoke<{ snapshot: SystemProxySnapshot; taken_at: string }>('system_proxy_backup'),
  restore: (force: boolean, expectedGeneration: number) =>
    invoke<SystemProxyRestoreConfirm | SystemProxyRestoreResult>('system_proxy_restore', {
      force,
      expected_generation: expectedGeneration
    })
}

// ===== TASK 09：监控中心 =====

export interface NetworkEventRow {
  id: string
  instance_id: string | null
  proxy_id: string | null
  event_type: string
  severity: string
  message: string
  details: Record<string, unknown> | null
  created_at: string
}

export interface MonitorOverview {
  proxies: { total: number; alive: number; dead: number; unchecked: number }
  browsers: { total: number; running: number; running_ids: string[] }
  system_proxy: { enabled: boolean; upstream: string | null; generation: number | null }
  traffic: { bytes_up: number; bytes_down: number; connections: number; has_data: boolean; note: string }
  active_sessions: number
  latency: { avg_ms: number | null; last_ms: number | null; sample_count: number; basis: string }
  recent_events: NetworkEventRow[]
  checked_at: string
}

export interface TrafficRow {
  key: string | null
  bytes_up: number
  bytes_down: number
  connections: number
  first_at: string | null
  last_at: string | null
}

export interface LatencyPoint {
  checked_at: string
  latency_ms: number
  check_type: string
}

export interface ExitIpRow {
  checked_at: string
  exit_ip: string | null
  exit_ip_endpoint: string | null
  latency_ms: number | null
  status: string
}

export interface DnsCheckItem {
  host: string
  ok: boolean
  ipv4: string[]
  ipv6: string[]
  cnames: string[]
  latency_ms: number
  error_code: string | null
  error_message: string | null
  resolver: string
  checked_at: string
}

export interface WebRtcCheckResult {
  ok: boolean
  public_ips: string[]
  host_mdns_count: number
  local_ips: string[]
  stun_server: string
  browser: string
  latency_ms: number
  error_code: string | null
  error_message: string | null
  checked_at: string
}

export const monitorService = {
  overview: () => invoke<MonitorOverview>('monitor_overview'),
  traffic: (range: string, groupBy: 'instance' | 'proxy' | 'time') =>
    invoke<{ rows: TrafficRow[]; note: string; range: string; group_by: string }>('monitor_traffic', {
      range,
      group_by: groupBy
    }),
  proxyStats: (proxyId: string, range: string) =>
    invoke<{ rows: TrafficRow[]; note: string }>('monitor_proxy_stats', { proxy_id: proxyId, range }),
  browserStats: (instanceId: string, range: string) =>
    invoke<{ rows: TrafficRow[]; note: string }>('monitor_browser_stats', { instance_id: instanceId, range }),
  latency: (proxyId: string, range: string) =>
    invoke<{
      rows: LatencyPoint[]
      summary: { sample_count: number; avg_ms: number | null; min_ms: number | null; max_ms: number | null }
      basis: string
    }>('monitor_latency', { proxy_id: proxyId, range }),
  exitIp: (proxyId: string) =>
    invoke<{ rows: ExitIpRow[] }>('monitor_exit_ip', { proxy_id: proxyId }),
  dnsCheck: (hosts: string[]) =>
    invoke<{ items: DnsCheckItem[]; checked_at: string }>('monitor_dns_check', { hosts }),
  webrtcCheck: () => invoke<WebRtcCheckResult>('monitor_webrtc_check'),
  history: (
    filter: { severity?: string; event_type?: string; instance_id?: string; proxy_id?: string },
    pagination: { page?: number; pageSize?: number }
  ) =>
    invoke<{ rows: NetworkEventRow[]; total: number; page: number; pageSize: number }>('monitor_history', {
      filter,
      pagination
    })
}

// ===== TASK 04/05：本地代理服务 =====

export interface LocalProxyStatus {
  instance_id: string
  host: string
  port: number
  running: boolean
  connections: number
  total_connections: number
  bytes_up: number
  bytes_down: number
  started_at: string | null
  last_error: string | null
}

export interface LocalProxyLimitOverrides {
  maxConnectionsPerInstance?: number
  maxConnectionsGlobal?: number
  headerMaxBytes?: number
  connectTimeoutMs?: number
  idleTimeoutMs?: number
}

export interface LocalProxyConnection {
  sessionId: string
  remoteHost: string
  remotePort: number
  bytesUp: number
  bytesDown: number
  startedAt: string
}

export interface RouteBinding {
  instance_id: string
  instance_name: string
  require_proxy: boolean
  route: {
    mode: 'direct' | 'manual' | 'auto'
    proxy_id: string | null
    generation: number
    auto_failover: boolean
    failover_candidates: string[]
    enabled: boolean
    updated_at: string
  } | null
  proxy: { id: string; name: string; protocol: string; host: string; port: number } | null
  listener: LocalProxyStatus | null
}

export const localProxyService = {
  start: (instanceId: string, limits?: LocalProxyLimitOverrides) =>
    invoke<LocalProxyStatus>('local_proxy_start', {
      instance_id: instanceId,
      ...(limits ? { limits } : {})
    }),
  stop: (instanceId: string) =>
    invoke<LocalProxyStatus>('local_proxy_stop', { instance_id: instanceId }),
  restart: (instanceId: string, limits?: LocalProxyLimitOverrides) =>
    invoke<LocalProxyStatus>('local_proxy_restart', {
      instance_id: instanceId,
      ...(limits ? { limits } : {})
    }),
  list: () => invoke<LocalProxyStatus[]>('local_proxy_list'),
  status: (instanceId: string) =>
    invoke<LocalProxyStatus>('local_proxy_status', { instance_id: instanceId }),
  /** 热切换上游代理（expected_generation 乐观并发）。 */
  switch: (instanceId: string, proxyId: string, expectedGeneration: number) =>
    invoke<RouteBinding>('local_proxy_switch', {
      instance_id: instanceId,
      proxy_id: proxyId,
      expected_generation: expectedGeneration
    }),
  /** 模式切换（direct/manual/auto）+ 可选故障转移配置。 */
  setMode: (
    instanceId: string,
    mode: 'direct' | 'manual' | 'auto',
    options?: {
      auto_failover?: boolean
      failover_candidates?: string[]
      expected_generation?: number
    }
  ) =>
    invoke<RouteBinding>('local_proxy_set_mode', {
      instance_id: instanceId,
      mode,
      ...(options ?? {})
    }),
  getBinding: (instanceId: string) =>
    invoke<RouteBinding>('local_proxy_get_binding', { instance_id: instanceId }),
  connections: (instanceId: string) =>
    invoke<{ connections: LocalProxyConnection[] }>('local_proxy_connections', {
      instance_id: instanceId
    })
}

// ===== TASK 10：自动化 =====

export interface AutomationTask {
  id: string
  name: string
  task_type: 'periodic_check'
  config: {
    scope: 'all' | 'group' | 'ids'
    group_id?: string
    proxy_ids?: string[]
    interval_minutes: number
    detect_exit_ip: boolean
    timeout_ms: number
    failover_dead: boolean
  }
  enabled: boolean
  next_run_at: string | null
  last_run_at: string | null
  last_status: string | null
}

export interface AutomationRunSummary {
  task_id: string
  trigger: 'schedule' | 'manual'
  started_at: string
  finished_at: string
  duration_ms: number
  checked: number
  alive: number
  dead: number
  failover_applied: Array<{ instance_id: string; from_proxy: string; to_proxy: string | null }>
  failover_blocked: Array<{ instance_id: string; reason: string }>
  error_code: string | null
  error_message: string | null
}

export const automationService = {
  list: () => invoke<AutomationTask[]>('automation_task_list'),
  create: (name: string, config: Record<string, unknown>, enabled = true) =>
    invoke<AutomationTask>('automation_task_create', { name, config, enabled }),
  update: (id: string, input: { name?: string; config?: Record<string, unknown>; enabled?: boolean }) =>
    invoke<AutomationTask>('automation_task_update', { id, ...input }),
  remove: (id: string) => invoke<{ id: string; deleted: boolean }>('automation_task_delete', { id }),
  runNow: (id: string) => invoke<AutomationRunSummary>('automation_task_run_now', { id })
}
