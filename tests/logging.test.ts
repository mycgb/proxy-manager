import { describe, expect, it } from 'vitest'
import { Logger, newEventId, type LogLevel, type LogRecord } from '../electron/logging/setup'

function capture(minLevel: LogLevel = 'DEBUG'): { logger: Logger; lines: string[] } {
  const lines: string[] = []
  const logger = new Logger({ minLevel, sink: { write: (line) => lines.push(line) } })
  return { logger, lines }
}

describe('结构化日志', () => {
  it('写入 RFC3339 时间戳、级别、模块与事件字段', () => {
    const { logger, lines } = capture()
    const record = logger.info({
      module: 'router',
      event: 'route_changed',
      instance_id: 'browser-chrome-default',
      proxy_id: 'p1',
      generation: 8
    })
    expect(record.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(record.level).toBe('INFO')
    expect(record.generation).toBe(8)
    expect(JSON.parse(lines[0])).toEqual(record)
  })

  it('按级别过滤', () => {
    const { logger, lines } = capture('WARN')
    logger.debug({ module: 'x', event: 'd' })
    logger.info({ module: 'x', event: 'i' })
    logger.warn({ module: 'x', event: 'w' })
    logger.error({ module: 'x', event: 'e' })
    expect(lines.length).toBe(2)
  })

  it('日志字段与错误信息脱敏', () => {
    const { logger, lines } = capture()
    logger.error({ module: 'proxy', event: 'auth_failed', password: 'hunter2' }, new Error('Bearer abc.def'))
    const record = JSON.parse(lines[0]) as LogRecord & { password: string; error: string }
    expect(record.password).toBe('[REDACTED]')
    expect(record.error).not.toContain('abc.def')
  })

  it('事件 ID 唯一', () => {
    expect(newEventId()).not.toBe(newEventId())
  })
})
