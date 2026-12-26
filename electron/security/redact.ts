/**
 * 日志脱敏（规格 §11.2 / §12）。
 * 密码、认证头、密钥库内容、敏感查询参数不得进入日志、事件和错误信息。
 */

const SENSITIVE_KEY = /^(?:password|passwd|pwd|secret|token|access_token|refresh_token|api_key|apikey|authorization|proxy-authorization|proxy_authorization|cookie|set-cookie|credential|credentials|credential_ref|private_key|client_secret)$/i

const SENSITIVE_VALUE_PATTERNS: RegExp[] = [
  /(proxy-authorization\s*:\s*)([^\r\n,;]+)/gi,
  /(authorization\s*:\s*)([^\r\n,;]+)/gi,
  /(\bbasic\s+)([A-Za-z0-9+/=]+)/gi,
  /(\bbearer\s+)([A-Za-z0-9._\-]+)/gi,
  /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
  /([?&](?:token|password|passwd|secret|key|api_key|access_token|signature|sign)=)([^&\s]+)/gi
]

const REDACTED = '[REDACTED]'

export function redactText(input: string): string {
  let out = input
  for (const pattern of SENSITIVE_VALUE_PATTERNS) {
    out = out.replace(pattern, (_match, prefix: string, _value: string, extra?: unknown) => {
      // URL user:pass@ 形式有第三个捕获组（字符串），其余情况第三个参数是数字 offset
      if (typeof extra === 'string') return `${prefix}${REDACTED}:${REDACTED}@`
      return `${prefix}${REDACTED}`
    })
  }
  return out
}

/** 递归脱敏普通对象，返回新对象，不修改入参。 */
export function redactObject<T>(value: T, depth = 0): T {
  if (depth > 12) return REDACTED as unknown as T
  if (typeof value === 'string') return redactText(value) as unknown as T
  if (Array.isArray(value)) return value.map((item) => redactObject(item, depth + 1)) as unknown as T
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SENSITIVE_KEY.test(key)
        ? REDACTED
        : redactObject(item, depth + 1)
    }
    return result as T
  }
  return value
}

/** 错误信息脱敏：只保留简短、无凭据的描述。 */
export function redactError(error: unknown): string {
  const raw =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? '')
  return redactText(raw).slice(0, 500)
}
