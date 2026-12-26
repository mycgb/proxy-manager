/** 稳定错误码（规格 §9.7），不得只返回字符串。 */
export const ErrorCode = {
  PROXY_NOT_FOUND: 'PROXY_NOT_FOUND',
  INSTANCE_NOT_FOUND: 'INSTANCE_NOT_FOUND',
  PORT_IN_USE: 'PORT_IN_USE',
  INVALID_PROXY_CONFIG: 'INVALID_PROXY_CONFIG',
  AUTH_FAILED: 'AUTH_FAILED',
  UPSTREAM_TIMEOUT: 'UPSTREAM_TIMEOUT',
  UPSTREAM_UNREACHABLE: 'UPSTREAM_UNREACHABLE',
  ROUTE_VERSION_CONFLICT: 'ROUTE_VERSION_CONFLICT',
  CREDENTIAL_STORE_ERROR: 'CREDENTIAL_STORE_ERROR',
  SSRF_BLOCKED: 'SSRF_BLOCKED',
  SYSTEM_PROXY_PERMISSION_DENIED: 'SYSTEM_PROXY_PERMISSION_DENIED',
  SYSTEM_PROXY_BACKUP_MISSING: 'SYSTEM_PROXY_BACKUP_MISSING',
  DB_ERROR: 'DB_ERROR',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  // TASK 02 扩展码（在规格 §9.7 基础上追加，见 docs/API_SPEC.md）
  PROXY_IN_USE: 'PROXY_IN_USE',
  PROXY_GROUP_NOT_FOUND: 'PROXY_GROUP_NOT_FOUND',
  // TASK 08 扩展码
  SOURCE_NOT_FOUND: 'SOURCE_NOT_FOUND',
  SOURCE_ALREADY_RUNNING: 'SOURCE_ALREADY_RUNNING'
} as const

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode]

/** 带稳定错误码的应用异常。 */
export class AppError extends Error {
  readonly code: ErrorCodeValue
  readonly details?: Record<string, unknown>

  constructor(
    code: ErrorCodeValue,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.details = details
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError
}
