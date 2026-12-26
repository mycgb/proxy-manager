/** 浏览器启动器（TASK 06）：Chromium 系命令行参数 / Firefox prefs.js 配置。 */
import { spawn, ChildProcess, execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:net'
import type { BrowserType } from './scanner'

/** 上游代理的连接参数（凭据由浏览器弹原生认证框处理，本层不落明文）。 */
export interface ProxyEndpoint {
  protocol: string
  host: string
  port: number
  hasCredentials: boolean
}
function chromiumScheme(protocol: string): string | null {
  switch (protocol) {
    case 'http':
      return 'http'
    case 'https':
      return 'https'
    case 'socks5':
      return 'socks5'
    case 'socks4':
    case 'socks4a':
      return 'socks4'
    default:
      return null
  }
}

export interface LaunchPlan {
  executablePath: string
  args: string[]
  /** Firefox：启动前需写入 profile 的 prefs.js 内容；Chromium 为 null。 */
  firefoxPrefs: string | null
  warning: string | null
}

/** Chromium 沙箱与宿主环境（管理员 + Electron 父进程）不兼容时的特征退出码（STATUS_BREAKPOINT）。 */
export const CHROMIUM_SANDBOX_CRASH_CODE = 2147483651

/** 生成启动计划（纯函数，便于测试）。 */
export function buildLaunchPlan(input: {
  browserType: BrowserType
  executablePath: string
  profilePath: string
  proxy: ProxyEndpoint | null
  /** 启动后打开的初始 URL（e2e / 便捷入口）。 */
  startUrl?: string
  /** 降级模式：Chromium 追加 --no-sandbox（仅检测到沙箱崩溃后使用）。 */
  noSandbox?: boolean
}): LaunchPlan {
  const { browserType, executablePath, profilePath, proxy, startUrl, noSandbox } = input
  const args: string[] = []
  let firefoxPrefs: string | null = null
  let warning: string | null = null

  if (browserType === 'firefox') {
    args.push('-profile', profilePath, '-no-remote', '-new-instance')
    if (proxy) {
      // Firefox 走 prefs.js 配置代理（新 profile 首次启动前写入）
      const prefs: string[] = [
        'user_pref("network.proxy.type", 1);',
        'user_pref("network.proxy.allow_hijacking_localhost", true);',
        'user_pref("network.proxy.no_proxies_on", "");',
        'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);'
      ]
      if (proxy.protocol === 'socks4' || proxy.protocol === 'socks4a' || proxy.protocol === 'socks5') {
        prefs.push(
          `user_pref("network.proxy.socks", "${proxy.host}");`,
          `user_pref("network.proxy.socks_port", ${proxy.port});`,
          `user_pref("network.proxy.socks_version", ${proxy.protocol === 'socks5' ? 5 : 4});`,
          // socks 上游时 DNS 也走代理，避免本地泄漏
          'user_pref("network.proxy.socks_remote_dns", true);'
        )
      } else {
        prefs.push(
          `user_pref("network.proxy.http", "${proxy.host}");`,
          `user_pref("network.proxy.http_port", ${proxy.port});`,
          `user_pref("network.proxy.ssl", "${proxy.host}");`,
          `user_pref("network.proxy.ssl_port", ${proxy.port});`
        )
      }
      if (proxy.hasCredentials) {
        warning = 'Firefox 原生不支持命令行代理凭据，首次请求会弹认证框'
      }
      firefoxPrefs = prefs.join('\n') + '\n'
    } else {
      // 显式直连
      firefoxPrefs = 'user_pref("network.proxy.type", 0);\n'
    }
    if (startUrl) args.push(startUrl)
    return { executablePath, args, firefoxPrefs, warning }
  }

  // Chromium 系（chrome / edge / brave）
  args.push(
    `--user-data-dir=${profilePath}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync'
  )
  if (noSandbox) {
    args.push('--no-sandbox')
  }
  if (proxy) {
    const scheme = chromiumScheme(proxy.protocol)
    if (!scheme) {
      throw new Error(`不支持的代理协议：${proxy.protocol}`)
    }
    args.push(`--proxy-server=${scheme}://${proxy.host}:${proxy.port}`)
    // <-loopback> 覆盖 Chromium 默认的回环绕行：让 127.0.0.1 目标也走代理（测试/本地上游都需要）
    args.push('--proxy-bypass-list=<-loopback>')
    if (proxy.hasCredentials) {
      warning = 'Chromium 无命令行代理凭据参数，首次请求会弹原生认证框'
    }
  } else {
    args.push('--no-proxy-server')
  }
  if (startUrl) args.push(startUrl)
  return { executablePath, args, firefoxPrefs, warning }
}

/** 启动浏览器进程。Firefox 的 prefs.js 由 prepareFirefoxProfile 在启动前写入。 */
export function launchBrowser(plan: LaunchPlan): ChildProcess {
  return spawn(plan.executablePath, plan.args, {
    detached: false,
    stdio: 'ignore',
    windowsHide: false
  })
}

/** 启动 Firefox 前准备 profile 目录与 prefs.js。 */
export function prepareFirefoxProfile(profilePath: string, prefsContent: string | null): void {
  if (prefsContent === null) return
  mkdirSync(profilePath, { recursive: true })
  writeFileSync(join(profilePath, 'prefs.js'), prefsContent, 'utf8')
}

/** 分配一个空闲的本地监听端口（21000 起顺序探测）。 */
export async function allocateFreePort(from = 21000, to = 21999): Promise<number> {
  for (let port = from; port <= to; port += 1) {
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer()
      server.once('error', () => resolve(false))
      server.once('listening', () => {
        server.close(() => resolve(true))
      })
      server.listen(port, '127.0.0.1')
    })
    if (free) return port
  }
  throw new Error(`范围 ${from}-${to} 内无空闲端口`)
}

/** 强制结束进程树（Windows 用 taskkill /T /F，其他平台 SIGKILL）。 */
export function killProcessTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000 }, () => resolve())
    } else {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          /* 进程已退出 */
        }
      }
      resolve()
    }
  })
}

/** 进程是否仍存活。 */
export function isPidAlive(pid: number | null): boolean {
  if (pid === null) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 上游代理记录 → ProxyEndpoint（不含凭据明文，只带是否需要认证的标记）。 */
export function toEndpoint(proxy: {
  protocol: string
  host: string
  port: number
  has_credentials?: boolean
}): ProxyEndpoint {
  return {
    protocol: proxy.protocol,
    host: proxy.host,
    port: proxy.port,
    hasCredentials: proxy.has_credentials === true
  }
}
