/** 本地代理服务类型（TASK 04，规格 §4）。 */

/** 资源上限（规格 §4.7，全部可配置并有合理默认值）。 */
export interface LocalProxyLimits {
  /** 每个实例最大并发连接数，默认 64。 */
  maxConnectionsPerInstance: number
  /** 全局最大并发连接数，默认 256。 */
  maxConnectionsGlobal: number
  /** 请求头最大字节数，默认 32KB。 */
  headerMaxBytes: number
  /** 连接建立（含上游握手）超时毫秒，默认 15000。 */
  connectTimeoutMs: number
  /** 空闲超时毫秒（双向无任何字节），默认 120000。 */
  idleTimeoutMs: number
}

export const DEFAULT_LIMITS: LocalProxyLimits = {
  maxConnectionsPerInstance: 64,
  maxConnectionsGlobal: 256,
  headerMaxBytes: 32 * 1024,
  connectTimeoutMs: 15_000,
  idleTimeoutMs: 120_000
}

export interface LimitOverrides {
  maxConnectionsPerInstance?: number
  maxConnectionsGlobal?: number
  headerMaxBytes?: number
  connectTimeoutMs?: number
  idleTimeoutMs?: number
}

export function resolveLimits(overrides?: LimitOverrides | null): LocalProxyLimits {
  const raw = overrides ?? {}
  const clamp = (value: number | undefined, min: number, max: number, fallback: number): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    return Math.min(max, Math.max(min, Math.floor(value)))
  }
  return {
    maxConnectionsPerInstance: clamp(raw.maxConnectionsPerInstance, 1, 1024, DEFAULT_LIMITS.maxConnectionsPerInstance),
    maxConnectionsGlobal: clamp(raw.maxConnectionsGlobal, 1, 4096, DEFAULT_LIMITS.maxConnectionsGlobal),
    headerMaxBytes: clamp(raw.headerMaxBytes, 1024, 1024 * 1024, DEFAULT_LIMITS.headerMaxBytes),
    connectTimeoutMs: clamp(raw.connectTimeoutMs, 1000, 60_000, DEFAULT_LIMITS.connectTimeoutMs),
    idleTimeoutMs: clamp(raw.idleTimeoutMs, 5000, 3600_000, DEFAULT_LIMITS.idleTimeoutMs)
  }
}

/** 一次转发会话的实时状态（对外展示用）。 */
export interface ConnectionSnapshot {
  sessionId: string
  remoteHost: string
  remotePort: number
  bytesUp: number
  bytesDown: number
  startedAt: string
}

export interface LocalProxyStatusData {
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

/** 可注入的直连拨号器（测试用；生产走 net.createConnection）。 */
export type DirectDialer = (host: string, port: number) => Promise<import('node:net').Socket>

/** 可注入的 TCP 连接器（透传给上游握手层，测试用）。 */
export type UpstreamTcpConnect = (host: string, port: number) => Promise<import('node:net').Socket>
