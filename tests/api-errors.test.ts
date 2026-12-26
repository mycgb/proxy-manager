import { describe, expect, it } from 'vitest'
import { ok, fail } from '../electron/shared/api'
import { AppError, ErrorCode, isAppError } from '../electron/shared/errors'

describe('ApiResult', () => {
  it('ok 返回带数据的成功结构', () => {
    expect(ok({ id: 'p1' })).toEqual({ ok: true, data: { id: 'p1' } })
  })

  it('fail 返回稳定错误码与消息', () => {
    expect(fail(ErrorCode.PROXY_NOT_FOUND, '代理不存在')).toEqual({
      ok: false,
      error: { code: 'PROXY_NOT_FOUND', message: '代理不存在' }
    })
  })

  it('fail 可携带版本冲突的结构化 details', () => {
    const result = fail(ErrorCode.ROUTE_VERSION_CONFLICT, 'Route has changed', {
      current_generation: 8
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.details).toEqual({ current_generation: 8 })
  })
})

describe('AppError', () => {
  it('携带稳定错误码而非裸字符串', () => {
    const error = new AppError(ErrorCode.PORT_IN_USE, '端口被占用', { port: 10801 })
    expect(isAppError(error)).toBe(true)
    expect(error.code).toBe('PORT_IN_USE')
    expect(error.details).toEqual({ port: 10801 })
    expect(error.message).toBe('端口被占用')
  })

  it('错误码集合覆盖规格 §9.7', () => {
    const required = [
      'PROXY_NOT_FOUND', 'INSTANCE_NOT_FOUND', 'PORT_IN_USE', 'INVALID_PROXY_CONFIG',
      'AUTH_FAILED', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNREACHABLE', 'ROUTE_VERSION_CONFLICT',
      'CREDENTIAL_STORE_ERROR', 'SSRF_BLOCKED', 'SYSTEM_PROXY_PERMISSION_DENIED',
      'SYSTEM_PROXY_BACKUP_MISSING'
    ]
    for (const code of required) expect(ErrorCode).toHaveProperty(code)
  })
})
