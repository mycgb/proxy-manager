/** Proxy Manager V2.0 — Electron 主进程入口。 */
import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { initializeDatabase, type DatabaseHandle } from './database/migrations'
import { Logger } from './logging/setup'
import { AppState } from './app/state'
import { CommandRegistry } from './ipc/registry'
import { registerBaseCommands } from './ipc/commands/settings'
import { registerProxyCommands } from './ipc/commands/proxies'
import { registerProxyTestCommands } from './ipc/commands/proxytest'
import { registerMonitorCommands } from './ipc/commands/monitor'
import { registerSourceCommands } from './ipc/commands/sources'
import { ensureDefaultSource } from './sources/default-source'
import { registerBrowserCommands, disposeBrowserRuntime } from './ipc/commands/browsers'
import { registerLocalProxyCommands, disposeLocalProxyListeners } from './ipc/commands/localproxy'
import { registerAutomationCommands, disposeAutomationScheduler } from './ipc/commands/automation'
import {
  registerSystemProxyCommands,
  restoreSystemProxyOnExit
} from './ipc/commands/systemproxy'
import { createCredentialStore } from './security/credentials'
import { createLifecycle } from './app/lifecycle'

const APP_NAME = 'Proxy Manager'
const APP_VERSION = '2.0.0'

function resolveDataDir(): string {
  return process.env.PROXY_MANAGER_DATA_DIR || app.getPath('userData')
}

async function bootstrap(): Promise<void> {
  const dataDir = resolveDataDir()
  const logger = Logger.forApp(dataDir, app.isPackaged ? 'INFO' : 'DEBUG')
  const dbPath = join(dataDir, 'proxy_manager.db')

  let handle: DatabaseHandle
  try {
    handle = initializeDatabase({ dbPath })
  } catch (error) {
    logger.error({ module: 'database', event: 'init_failed' }, error)
    throw error
  }

  const state = new AppState({
    userDataDir: dataDir,
    dbPath,
    schemaVersion: handle.version,
    logger
  })
  state.setDatabase(handle.db)

  const registry = new CommandRegistry(state)
  registerBaseCommands(registry)
  // TASK 02：代理数据管理（CRUD / 分组 / 导入导出），凭据走系统密钥库
  state.setCredentialStore(createCredentialStore('auto', dataDir, logger))
  registerProxyCommands(registry)
  // TASK 08：代理来源采集（SSRF 防护 / 定时调度 / 采集历史）
  const sourceRuntime = registerSourceCommands(registry, state)
  // TASK 06：浏览器管理（扫描 / Profile / 启动器 / 代理绑定路由）
  registerBrowserCommands(registry)
  // TASK 07：系统代理（读取 / 备份 / 启用 / 禁用 / 恢复 / 异常退出检测）
  registerSystemProxyCommands(registry)
  // TASK 03：协议检测（proxy_test / proxy_batch_test，真实握手 + 出口 IP）
  registerProxyTestCommands(registry)
  // TASK 09：监控中心（overview / 流量 / 延迟 / 出口 IP / DNS / WebRTC / 事件历史）
  registerMonitorCommands(registry)
  // TASK 04/05：本地代理服务（HTTP Proxy + CONNECT 隧道 + 流量计数 + 热切换路由）
  registerLocalProxyCommands(registry)
  // TASK 10：自动化（定时检测 / 失效节点处理 / 自动切换规则）
  registerAutomationCommands(registry)

  // 退出钩子顺序很重要：先恢复系统代理（需要数据库），再由 lifecycle 关库。
  // 正常退出自动恢复原始配置；异常退出靠 enable_session_id 在下次启动时提示恢复。
  app.on('before-quit', () => {
    restoreSystemProxyOnExit(state)
  })

  const lifecycle = createLifecycle(state, registry)
  // 采集调度结果等事件经统一出口推给渲染层（规格 §10）
  state.setEventEmitter(lifecycle.emit)
  // 内置默认来源：每 5 分钟自动同步 ProxyScrape 官方镜像 CSV，首次启动立即补采
  const defaultSource = ensureDefaultSource(handle.db, logger)
  sourceRuntime.scheduler.syncFromDb()
  if (defaultSource.needsInitialRun) {
    void registry.dispatch('source_run', { id: defaultSource.id }).then((res) => {
      const status = res.ok
        ? ((res.data as { status?: string } | null)?.status ?? 'ok')
        : res.error.code
      logger.info({
        module: 'sources',
        event: 'default_source_initial_run',
        source_id: defaultSource.id,
        ok: res.ok,
        status
      })
    })
  }
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('before-quit', () => {
    // 退出时清掉全部采集 timer，防止进程挂住
    sourceRuntime.scheduler.clearAll()
    // TASK 10：清掉自动化任务 timer
    disposeAutomationScheduler()
    // 停掉由本应用启动的浏览器实例（用户自启动的不受影响）
    void disposeBrowserRuntime()
    // TASK 04：停掉全部本地代理 listener（受管浏览器已先行停止，无依赖）
    void disposeLocalProxyListeners()
  })
  app.on('activate', () => {
    // macOS 点击 Dock 图标时复用已有窗口
    if (BrowserWindow.getAllWindows().length === 0) {
      createLifecycle(state, registry)
    }
  })

  logger.info({
    module: 'app',
    event: 'app_started',
    version: APP_VERSION,
    platform: process.platform,
    schema_version: handle.version,
    migrations_applied: handle.applied.map((item) => item.name),
    commands: registry.list().length
  })
  lifecycle.emit('app:started', {
    name: APP_NAME,
    version: APP_VERSION,
    schemaVersion: handle.version
  })
}

void app.whenReady().then(bootstrap).catch((error: unknown) => {
  // 启动失败时仍输出可诊断的结构化日志
  const logger = new Logger()
  logger.error({ module: 'app', event: 'bootstrap_failed' }, error)
  app.quit()
})
