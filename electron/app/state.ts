/** 应用级共享状态（对应规格 §3.3 app/state.rs）。 */
import { DatabaseSync } from 'node:sqlite'
import { Logger, type LogLevel } from '../logging/setup'
import type { CredentialStore } from '../security/credentials'

export interface AppInfo {
  name: string
  version: string
  platform: NodeJS.Platform
  arch: string
  electronVersion: string
  nodeVersion: string
  userDataDir: string
  logDir: string
  dbPath: string
  schemaVersion: number
  startedAt: string
}

export interface AppStateOptions {
  userDataDir: string
  dbPath: string
  schemaVersion: number
  logLevel?: LogLevel
  logger?: Logger
  info?: Partial<AppInfo>
}

/** 应用事件出口类型：由 lifecycle 注册（规格 §10）。 */
export type AppEventSink = (name: string, data: unknown, instanceId?: string) => unknown

export class AppState {
  readonly logger: Logger
  readonly info: AppInfo

  private dbRef: DatabaseSync | null = null
  private credentialRef: CredentialStore | null = null
  private eventSink: AppEventSink | null = null

  constructor(options: AppStateOptions) {
    this.logger = options.logger ?? Logger.forApp(options.userDataDir, options.logLevel)
    const base: AppInfo = {
      name: 'Proxy Manager',
      version: '2.0.0',
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron ?? 'unknown',
      nodeVersion: process.versions.node,
      userDataDir: options.userDataDir,
      logDir: `${options.userDataDir}/logs`,
      dbPath: options.dbPath,
      schemaVersion: options.schemaVersion,
      startedAt: new Date().toISOString(),
      ...options.info
    }
    this.info = base
  }

  setDatabase(db: DatabaseSync): void {
    this.dbRef = db
  }

  get database(): DatabaseSync | null {
    return this.dbRef
  }

  setCredentialStore(store: CredentialStore): void {
    this.credentialRef = store
  }

  /** 未初始化时返回 null，由命令层决定抛出的错误码。 */
  get credentials(): CredentialStore | null {
    return this.credentialRef
  }

  setEventEmitter(sink: AppEventSink): void {
    this.eventSink = sink
  }

  /** 推送实时事件（窗口未就绪或未注册时静默跳过）。 */
  emitEvent<T>(name: string, data: T, instanceId?: string): void {
    this.eventSink?.(name, data, instanceId)
  }

  close(): void {
    if (this.dbRef) {
      try {
        this.dbRef.close()
      } catch {
        // 关闭失败不阻塞退出流程
      }
      this.dbRef = null
    }
  }
}
