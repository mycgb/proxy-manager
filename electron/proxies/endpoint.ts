/**
 * 上游代理端点构建（TASK 03/04 共用）。
 * 凭据从密钥库解出后只在内存使用；日志与错误信息永不包含凭据。
 * credentials.ts 的 DPAPI 解密结果自带进程内缓存，转发热路径依赖该缓存，勿绕过。
 */
import type { DatabaseSync } from 'node:sqlite'
import { AppError, ErrorCode } from '../shared/errors'
import type { AppState } from '../app/state'
import { normalizeProtocol, type ProxyProtocol } from './model'
import type { UpstreamEndpoint } from './checker/handshake'
import { isCredentialRef } from '../security/credentials'

interface ProxyRowForEndpoint {
  id: string
  protocol: string
  host: string
  port: number
  credential_ref: string | null
}

export function requireDb(state: AppState): DatabaseSync {
  const db = state.database
  if (!db) throw new AppError(ErrorCode.DB_ERROR, '数据库未初始化')
  return db
}

export function requireCredentials(state: AppState) {
  const store = state.credentials
  if (!store) throw new AppError(ErrorCode.CREDENTIAL_STORE_ERROR, '凭据密钥库未初始化')
  return store
}

/** 从数据库行 + 密钥库组装上游端点（凭据仅在内存）。 */
export function buildUpstreamEndpoint(state: AppState, row: ProxyRowForEndpoint): UpstreamEndpoint {
  const protocol = normalizeProtocol(row.protocol)
  if (!protocol) {
    throw new AppError(ErrorCode.INVALID_PROXY_CONFIG, `代理协议非法：${row.protocol}`)
  }
  let username: string | null = null
  let password: string | null = null
  if (row.credential_ref && isCredentialRef(row.credential_ref)) {
    const secret = requireCredentials(state).get(row.credential_ref)
    if (secret === null) {
      throw new AppError(
        ErrorCode.CREDENTIAL_STORE_ERROR,
        '凭据引用在密钥库中不存在，无法使用该代理'
      )
    }
    username = secret.username
    password = secret.password
  }
  return { protocol: protocol as ProxyProtocol, host: row.host, port: row.port, username, password }
}
