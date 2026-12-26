/**
 * 代理检测命令（规格 §9.1 proxy_test / proxy_batch_test / TASK 03）。
 * 真实握手检测 + 出口 IP 检测；结果落 proxy_check_history 并更新 proxies 状态字段。
 * 凭据从密钥库解出后只在内存使用，日志与错误信息永不包含凭据。
 */
import { randomUUID } from 'node:crypto'
import type { CommandRegistry } from '../registry'
import { AppError, ErrorCode } from '../../shared/errors'
import type { AppState } from '../../app/state'
import { LIMITS } from '../../proxies/model'
import { checkProxy, DEFAULT_EXIT_IP_ENDPOINT, type CheckOptions, type ProxyCheckResult } from '../../proxies/checker/checker'
import type { UpstreamEndpoint } from '../../proxies/checker/handshake'
import { buildUpstreamEndpoint, requireDb } from '../../proxies/endpoint'
import type * as net from 'node:net'
import { recordNetworkEvent } from '../../monitor/events'

/**
 * 测试钩子（与 setPlatformForTest 同模式）：
 * 注入后 proxy_test / proxy_batch_test 的 TCP 建连走该工厂（内存流，不碰真实 socket）。
 * 生产环境不调用即走真实网络。
 */
type CheckConnectFactory = (host: string, port: number) => Promise<net.Socket>
let testConnectFactory: CheckConnectFactory | null = null

export function setProxyCheckConnectFactoryForTest(factory: CheckConnectFactory | null): void {
  testConnectFactory = factory
}

/** 读取当前测试连接工厂（自动化调度器等复用同一注入点；生产为 null）。 */
export function getProxyCheckConnectFactoryForTest(): CheckConnectFactory | null {
  return testConnectFactory
}

function checkOptionsFromParsed(options: CheckOptions & { detectExitIp: boolean }): CheckOptions {
  const factory = testConnectFactory
  return factory
    ? { ...options, handshakeOptions: { tcpConnect: (host, port) => factory(host, port) } }
    : options
}

interface ProxyRowForCheck {
  id: string
  protocol: string
  host: string
  port: number
  credential_ref: string | null
}

export interface ProxyTestOptions {
  /** 单阶段超时毫秒，默认 10000，上限 60000。 */
  timeout_ms?: number
  /** 是否检测出口 IP，默认 true。 */
  detect_exit_ip?: boolean
  /** 出口 IP 回显端点，默认 http://api.ipify.org/。 */
  exit_ip_endpoint?: string
  /** 检测目标网站（http/https）；设置后必须真实访问成功（HTTP 2xx/3xx）才标为可用。 */
  verify_url?: string
  /** 检测网站响应体必须包含的预期关键字（可选，拦截代理伪造的 200 页面）。 */
  verify_keyword?: string
}

export interface ProxyTestResultData {
  result: ProxyCheckResult
}

export interface ProxyBatchTestResultData {
  results: ProxyCheckResult[]
  summary: { total: number; alive: number; dead: number }
}

function parseOptions(raw: unknown): CheckOptions & { detectExitIp: boolean } {
  const options = (raw ?? {}) as ProxyTestOptions
  const timeoutMs = options.timeout_ms ?? 10_000
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 200 || timeoutMs > 60_000) {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'timeout_ms 必须在 200-60000 之间')
  }
  const detectExitIp = options.detect_exit_ip ?? true
  if (typeof detectExitIp !== 'boolean') {
    throw new AppError(ErrorCode.INVALID_ARGUMENT, 'detect_exit_ip 必须是布尔值')
  }
  let exitIpEndpoint: string | undefined
  if (options.exit_ip_endpoint !== undefined) {
    if (typeof options.exit_ip_endpoint !== 'string' || options.exit_ip_endpoint.length === 0) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'exit_ip_endpoint 必须是非空字符串')
    }
    exitIpEndpoint = options.exit_ip_endpoint
  }
  let verifyUrl: string | undefined
  if (options.verify_url !== undefined && options.verify_url !== null && options.verify_url !== '') {
    if (typeof options.verify_url !== 'string') {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'verify_url 必须是字符串')
    }
    let parsed: URL
    try {
      parsed = new URL(options.verify_url)
    } catch {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, `verify_url 不是合法 URL：${options.verify_url}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'verify_url 仅支持 http/https')
    }
    verifyUrl = options.verify_url
  }
  let verifyKeyword: string | undefined
  if (options.verify_keyword !== undefined && options.verify_keyword !== null && options.verify_keyword !== '') {
    if (typeof options.verify_keyword !== 'string') {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'verify_keyword 必须是字符串')
    }
    verifyKeyword = options.verify_keyword.trim()
  }
  return {
    timeoutMs,
    detectExitIp,
    exitIpEndpoint: exitIpEndpoint ?? DEFAULT_EXIT_IP_ENDPOINT,
    ...(verifyUrl ? { verifyUrl } : {}),
    ...(verifyKeyword ? { verifyKeyword } : {})
  }
}

/** 网站校验模式下不单独查询出口 IP（避免重复连接与假阴性历史）。 */
function shouldPersistExitIp(options: CheckOptions & { detectExitIp: boolean }): boolean {
  return options.detectExitIp && !options.verifyUrl
}

/** 从数据库行 + 密钥库组装检测端点（共享实现见 electron/proxies/endpoint.ts）。 */
function buildEndpoint(state: AppState, row: ProxyRowForCheck): UpstreamEndpoint {
  return buildUpstreamEndpoint(state, row)
}

/** 把检测结果落库：proxy_check_history 多行 + proxies 状态字段（自动化任务复用）。 */
export function persistResult(state: AppState, result: ProxyCheckResult, detectExitIp: boolean): void {
  const db = requireDb(state)
  const now = result.checkedAt
  const insertHistory = db.prepare(
    `INSERT INTO proxy_check_history
       (id, proxy_id, check_type, status, latency_ms, exit_ip, error_code, error_message, checked_at, exit_ip_endpoint)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )

  const rows: Array<{
    check_type: string
    status: string
    latency_ms: number | null
    exit_ip: string | null
    error_code: string | null
    error_message: string | null
    exit_ip_endpoint?: string | null
  }> = [
    {
      check_type: 'protocol',
      status: result.status,
      latency_ms: result.latencyMs,
      exit_ip: null,
      error_code: result.errorCode,
      error_message: result.errorMessage
    }
  ]
  if (detectExitIp && result.status === 'alive') {
    rows.push({
      check_type: 'latency',
      status: 'alive',
      latency_ms: result.latencyMs,
      exit_ip: null,
      error_code: null,
      error_message: null
    })
    rows.push({
      check_type: 'exit_ip',
      status: result.exitIp !== null ? 'alive' : 'dead',
      latency_ms: result.targetRttMs,
      exit_ip: result.exitIp,
      error_code: result.exitIp === null ? result.errorCode : null,
      error_message: result.exitIp === null ? result.errorMessage : null,
      exit_ip_endpoint: result.exitIpEndpoint
    })
  }

  db.exec('BEGIN;')
  try {
    for (const row of rows) {
      insertHistory.run(
        randomUUID(),
        result.proxyId,
        row.check_type,
        row.status,
        row.latency_ms,
        row.exit_ip,
        row.error_code,
        row.error_message,
        now,
        row.exit_ip_endpoint ?? null
      )
    }
    if (result.status === 'alive') {
      db.prepare(
        `UPDATE proxies
         SET status = 'alive',
             latency_ms = ?,
             exit_ip = ?,
             last_checked_at = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(
        result.latencyMs,
        result.exitIp,
        now,
        now,
        result.proxyId
      )
    } else {
      // 死亡即如实清空最近延迟与出口 IP（历史表仍可追溯）
      db.prepare(
        `UPDATE proxies
         SET status = 'dead',
             latency_ms = NULL,
             exit_ip = NULL,
             last_checked_at = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(now, now, result.proxyId)
    }
    db.exec('COMMIT;')
  } catch (error) {
    db.exec('ROLLBACK;')
    throw error
  }
}

async function runSingle(
  state: AppState,
  proxyId: string,
  options: CheckOptions & { detectExitIp: boolean }
): Promise<ProxyCheckResult> {
  const db = requireDb(state)
  const row = db
    .prepare('SELECT id, protocol, host, port, credential_ref FROM proxies WHERE id = ?')
    .get(proxyId) as unknown as ProxyRowForCheck | undefined
  if (!row) {
    throw new AppError(ErrorCode.PROXY_NOT_FOUND, `proxy not found: ${proxyId}`, { id: proxyId })
  }
  const endpoint = buildEndpoint(state, row)
  const result = await checkProxy(proxyId, endpoint, checkOptionsFromParsed(options))
  persistResult(state, result, shouldPersistExitIp(options))
  if (result.status === 'alive') {
    recordNetworkEvent(state, {
      eventType: 'proxy_check_alive',
      severity: 'info',
      message: `代理检测通过（延迟 ${result.latencyMs ?? '未知'}ms${options.verifyUrl ? `，网站 HTTP ${result.verifyStatusCode ?? '—'}` : ''}）`,
      proxyId: result.proxyId,
      details: {
        latency_ms: result.latencyMs,
        exit_ip: result.exitIp,
        exit_ip_endpoint: result.exitIpEndpoint,
        verify_url: options.verifyUrl ?? null,
        verify_keyword: options.verifyKeyword ?? null,
        http_status: result.verifyStatusCode ?? null,
        check_basis: options.verifyUrl ? 'http_get_verify_url' : 'tcp_connect+proxy_handshake'
      }
    })
  } else {
    recordNetworkEvent(state, {
      eventType: 'proxy_check_failed',
      severity: 'warning',
      message: `代理检测失败：${result.errorMessage ?? result.errorCode ?? '未知原因'}`,
      proxyId: result.proxyId,
      details: {
        error_code: result.errorCode,
        verify_url: options.verifyUrl ?? null,
        http_status: result.verifyStatusCode ?? null
      }
    })
  }
  state.logger.info({
      module: 'proxycheck',
      event: 'proxy_tested',
      proxy_id: proxyId,
      status: result.status,
      latency_ms: result.latencyMs,
      exit_ip_detected: result.exitIp !== null,
      error_code: result.errorCode
    })
  return result
}

export function registerProxyTestCommands(registry: CommandRegistry): void {
  registry.register('proxy_test', async (args, state) => {
    const proxyId = args.proxy_id
    if (typeof proxyId !== 'string' || proxyId.length === 0) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'proxy_id 必须是非空字符串')
    }
    const options = parseOptions(args.options)
    return { result: await runSingle(state, proxyId, options) }
  })

  registry.register('proxy_batch_test', (args, state) => {
    const ids = args.ids
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.some((id) => typeof id !== 'string' || id.length === 0)
    ) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'ids 必须是非空字符串数组')
    }
    if (ids.length > LIMITS.maxBatch) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, `单次最多检测 ${LIMITS.maxBatch} 个代理`)
    }
    const options = parseOptions(args.options)
    const concurrencyRaw = args.concurrency ?? 5
    if (
      typeof concurrencyRaw !== 'number' ||
      !Number.isInteger(concurrencyRaw) ||
      concurrencyRaw < 1 ||
      concurrencyRaw > 50
    ) {
      throw new AppError(ErrorCode.INVALID_ARGUMENT, 'concurrency 必须是 1-50 的整数')
    }

    const db = requireDb(state)
    const uniqueIds = [...new Set(ids as string[])]
    const rows = uniqueIds.map((id) => {
      const row = db
        .prepare('SELECT id, protocol, host, port, credential_ref FROM proxies WHERE id = ?')
        .get(id) as unknown as ProxyRowForCheck | undefined
      if (!row) {
        throw new AppError(ErrorCode.PROXY_NOT_FOUND, `proxy not found: ${id}`, { id })
      }
      return row
    })

    // 有并发上限的真实批量检测
    const results: ProxyCheckResult[] = new Array(rows.length)
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < rows.length) {
        const index = cursor++
        const row = rows[index]
        try {
          const endpoint = buildEndpoint(state, row)
          const result = await checkProxy(row.id, endpoint, checkOptionsFromParsed(options))
          persistResult(state, result, shouldPersistExitIp(options))
          results[index] = result
        } catch (error) {
          // 单条准备失败（凭据缺失/协议非法）也按 dead 记录，不中断批次
          const result: ProxyCheckResult = {
            proxyId: row.id,
            status: 'dead',
            latencyMs: null,
            targetRttMs: null,
            exitIp: null,
            exitIpEndpoint: shouldPersistExitIp(options) ? (options.exitIpEndpoint ?? null) : null,
            verifyUrl: options.verifyUrl ?? null,
            verifyStatusCode: null,
            errorCode: error instanceof AppError ? error.code : 'INTERNAL_ERROR',
            errorMessage: error instanceof Error ? error.message : String(error),
            checkedAt: new Date().toISOString()
          }
          persistResult(state, result, shouldPersistExitIp(options))
          results[index] = result
        }
      }
    }
    const workers = Array.from({ length: Math.min(concurrencyRaw, rows.length) }, () => worker())
    return (async () => {
      await Promise.all(workers)
      const alive = results.filter((r) => r.status === 'alive').length
      state.logger.info({
        module: 'proxycheck',
        event: 'proxy_batch_tested',
        total: results.length,
        alive,
        dead: results.length - alive
      })
      const data: ProxyBatchTestResultData = {
        results,
        summary: { total: results.length, alive, dead: results.length - alive }
      }
      return data
    })()
  })
}
