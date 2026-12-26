import { describe, expect, it } from 'vitest'
import { redactObject, redactText, redactError } from '../electron/security/redact'

describe('日志脱敏', () => {
  it('敏感 key 递归替换为 [REDACTED]', () => {
    const input = {
      host: '1.2.3.4',
      password: 'hunter2',
      nested: { proxy_authorization: 'Basic abc', remark: 'ok' },
      list: [{ token: 'xyz' }, { port: 1080 }]
    }
    const out = redactObject(input)
    expect(out.password).toBe('[REDACTED]')
    expect(out.nested.proxy_authorization).toBe('[REDACTED]')
    expect(out.list[0].token).toBe('[REDACTED]')
    expect(out.host).toBe('1.2.3.4')
    expect(out.list[1].port).toBe(1080)
    expect(input.password).toBe('hunter2')
  })

  it('脱敏 Proxy-Authorization 与 Basic/Bearer 值', () => {
    expect(redactText('Proxy-Authorization: Basic dXNlcjpwYXNz')).toContain('[REDACTED]')
    expect(redactText('Authorization: Bearer abc.def-ghi')).not.toContain('abc.def')
  })

  it('脱敏 URL 中的 user:pass@ 与敏感查询参数', () => {
    expect(redactText('http://admin:s3cr3t@proxy.example.com:8080')).toBe(
      'http://[REDACTED]:[REDACTED]@proxy.example.com:8080'
    )
    expect(redactText('https://api.test/x?token=abcdef&a=1')).not.toContain('abcdef')
  })

  it('错误信息截断到 500 字符并脱敏', () => {
    expect(redactError(new Error('connect failed password=s3cr3t'))).toContain('connect failed')
    expect(redactError('Bearer abcdef123')).not.toContain('abcdef123')
  })
})
