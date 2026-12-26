/**
 * 结构化日志（规格 §12）。
 * 字段：timestamp / level / module / event / instance_id / proxy_id / generation 等。
 * 所有字段在写入前经过脱敏。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { redactObject, redactError } from '../security/redact'

export type LogLevel = 'ERROR' | 'WARN' | 'INFO' | 'DEBUG'

const LEVEL_ORDER: Record<LogLevel, number> = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 }

export interface LogFields {
  module: string
  event: string
  instance_id?: string
  proxy_id?: string
  generation?: number
  [key: string]: unknown
}

export interface LogRecord extends LogFields {
  timestamp: string
  level: LogLevel
}

export interface LoggerSink {
  write(line: string): void
}

function fileSink(logDir: string): LoggerSink {
  mkdirSync(logDir, { recursive: true })
  return {
    write(line: string): void {
      const day = new Date().toISOString().slice(0, 10)
      appendFileSync(join(logDir, `app-${day}.log`), `${line}\n`, 'utf8')
    }
  }
}

function consoleSink(): LoggerSink {
  return {
    write(line: string): void {
      // eslint-disable-next-line no-console
      process.stdout.write(`${line}\n`)
    }
  }
}

export interface LoggerOptions {
  logDir?: string
  minLevel?: LogLevel
  sink?: LoggerSink
}

export class Logger {
  private readonly sink: LoggerSink
  private readonly minLevel: LogLevel

  constructor(options: LoggerOptions = {}) {
    this.minLevel = options.minLevel ?? 'INFO'
    this.sink =
      options.sink ??
      (options.logDir
        ? fileSink(options.logDir)
        : { write: (line: string) => consoleSink().write(line) })
  }

  static forApp(userDataDir: string, minLevel: LogLevel = 'INFO'): Logger {
    return new Logger({ logDir: join(userDataDir, 'logs'), minLevel })
  }

  log(level: LogLevel, fields: LogFields): LogRecord {
    const record: LogRecord = {
      timestamp: new Date().toISOString(),
      level,
      ...(redactObject(fields) as LogFields)
    }
    if (LEVEL_ORDER[level] <= LEVEL_ORDER[this.minLevel]) {
      this.sink.write(JSON.stringify(record))
    }
    return record
  }

  info(fields: LogFields): LogRecord {
    return this.log('INFO', fields)
  }

  warn(fields: LogFields): LogRecord {
    return this.log('WARN', fields)
  }

  error(fields: LogFields, error?: unknown): LogRecord {
    return this.log('ERROR', {
      ...fields,
      ...(error !== undefined ? { error: redactError(error) } : {})
    })
  }

  debug(fields: LogFields): LogRecord {
    return this.log('DEBUG', fields)
  }
}

/** 事件 ID 生成器（规格 §10 要求事件带稳定时间戳与 ID）。 */
export function newEventId(): string {
  return randomUUID()
}

/** 判断日志目录是否已产生日志（供验收脚本使用）。 */
export function hasLogFiles(logDir: string): boolean {
  if (!existsSync(logDir)) return false
  return readdirSync(logDir).some((name) => name.startsWith('app-') && name.endsWith('.log'))
}
