/**
 * 统一命令注册与分发（对应规格 §9 Tauri Commands）。
 * 所有命令统一返回 ApiResult<T>；异常转换为稳定错误码，且错误信息脱敏。
 */
import type { ApiResult } from '../shared/api'
import { fail, ok } from '../shared/api'
import { AppError, ErrorCode } from '../shared/errors'
import { redactError } from '../security/redact'
import type { AppState } from '../app/state'

export type CommandHandler = (
  args: Record<string, unknown>,
  state: AppState
) => unknown | Promise<unknown>

export class CommandRegistry {
  private readonly handlers = new Map<string, CommandHandler>()
  private readonly state: AppState

  constructor(state: AppState) {
    this.state = state
  }

  register(name: string, handler: CommandHandler): void {
    if (this.handlers.has(name)) {
      throw new AppError(ErrorCode.INTERNAL_ERROR, `duplicate command: ${name}`)
    }
    this.handlers.set(name, handler)
  }

  list(): string[] {
    return [...this.handlers.keys()].sort()
  }

  has(name: string): boolean {
    return this.handlers.has(name)
  }

  async dispatch(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<ApiResult<unknown>> {
    const handler = this.handlers.get(name)
    if (!handler) {
      return fail(ErrorCode.INVALID_ARGUMENT, `unknown command: ${name}`)
    }
    try {
      const data = await handler(args, this.state)
      return ok(data ?? null)
    } catch (error) {
      const code = error instanceof AppError ? error.code : ErrorCode.INTERNAL_ERROR
      const details = error instanceof AppError ? error.details : undefined
      this.state.logger.error(
        { module: 'ipc', event: 'command_failed', command: name },
        error
      )
      return fail(code, redactError(error), details)
    }
  }
}
