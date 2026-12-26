/**
 * 统一命令返回结构（规格 §9）。
 * 所有 IPC / 命令层返回值必须使用此结构。
 */

export interface ApiError {
  code: string
  message: string
  /** 附加结构化信息，例如 ROUTE_VERSION_CONFLICT 的 current_generation */
  details?: Record<string, unknown>
}

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiError }

export function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data }
}

export function fail<T = never>(
  code: string,
  message: string,
  details?: Record<string, unknown>
): ApiResult<T> {
  return { ok: false, error: { code, message, ...(details ? { details } : {}) } }
}

export interface PageRequest {
  page?: number
  pageSize?: number
}

export interface PageResult<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}
