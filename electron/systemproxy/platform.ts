/**
 * 系统代理平台适配层（规格 §7 / TASK 07）。
 *
 * 平台支持范围（如实声明，不夸大）：
 * - Windows：WinINET 用户级代理（HKCU\...\Internet Settings），对读取系统代理的
 *   应用生效（Chrome/Edge/IE/多数 Win32 应用）。UWP 部分应用与 Firefox 独立配置不受影响。
 * - macOS：networksetup 按网络服务维度读写 Web/安全 Web/SOCKS/PAC（需要管理员组用户）。
 * - Linux：仅 GNOME 家族（gsettings org.gnome.system.proxy），不宣称兼容所有桌面环境。
 *
 * 所有实现接收可注入的命令执行器（默认 execFileSync），便于测试与退出钩子同步调用。
 */
import { execFileSync, spawn } from 'node:child_process'

export type SystemProxyProtocol = 'http' | 'https' | 'socks4' | 'socks4a' | 'socks5'

/** 平台原始代理配置快照（启用前备份 / 恢复依据）。 */
export interface SystemProxySnapshot {
  platform: 'windows' | 'macos' | 'linux'
  /** 平台网络服务标识（Windows=注册表键，macOS=服务名列表，Linux=DE 标识）。 */
  service_id: string
  /** 各受管字段的原始值（恢复时只写回这些字段，不碰其他设置）。 */
  raw: Record<string, string | null>
  /** 人类可读摘要，用于 UI 核验。 */
  summary: string
}

/** 需要写入的系统代理目标。 */
export interface SystemProxyTarget {
  protocol: SystemProxyProtocol
  host: string
  port: number
  /** 绕过列表（Windows ProxyOverride / Linux ignore-hosts）。 */
  bypass: string[]
}

export interface SystemProxyPlatform {
  readonly platform: 'windows' | 'macos' | 'linux'
  /** 支持范围说明（UI 展示，如实声明）。 */
  readonly capabilities: string
  /** 当前是否可用（工具存在 + 桌面环境匹配）。 */
  isSupported(): boolean
  /** 不可用原因（isSupported()=false 时有值）。 */
  unsupportedReason(): string | null
  read(): SystemProxySnapshot
  /** 启用/切换：写入代理目标。 */
  write(target: SystemProxyTarget): void
  /** 恢复：只写回快照记录的字段。 */
  restore(snapshot: SystemProxySnapshot): void
  /** 可选：一次执行完成写入并回读真实状态，避免额外 read 子进程。 */
  writeAndRead?(target: SystemProxyTarget): Record<string, string | null>
  /** 可选：一次执行完成恢复并回读真实状态。 */
  restoreAndRead?(snapshot: SystemProxySnapshot): Record<string, string | null>
  /** 可选：由原始字段生成人类可读摘要。 */
  describeRaw?(raw: Record<string, string | null>): string
}

export class PlatformWriteError extends Error {
  readonly permissionDenied: boolean
  constructor(message: string, permissionDenied = false) {
    super(message)
    this.name = 'PlatformWriteError'
    this.permissionDenied = permissionDenied
  }
}

type Runner = (cmd: string[], options?: { allowFailure?: boolean }) => string

function defaultRunner(cmd: string[]): string {
  return execFileSync(cmd[0], cmd.slice(1), {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true
  })
}

function makeRunner(run?: Runner): Runner {
  return run ?? defaultRunner
}

/* ------------------------------------------------------------------ */
/* Windows：HKCU\...\Internet Settings（reg.exe 读写）                  */
/* ------------------------------------------------------------------ */

export const WINDOWS_PROXY_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

/** 默认绕过列表：本机与常见内网段（可被 enable 参数覆盖）。 */
export const DEFAULT_BYPASS = [
  '<local>',
  'localhost',
  '127.*',
  '[::1]',
  '10.*',
  '172.16.*',
  '172.17.*',
  '172.18.*',
  '172.19.*',
  '172.20.*',
  '172.21.*',
  '172.22.*',
  '172.23.*',
  '172.24.*',
  '172.25.*',
  '172.26.*',
  '172.27.*',
  '172.28.*',
  '172.29.*',
  '172.30.*',
  '172.31.*',
  '192.168.*'
]

const WIN_FIELDS = ['ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL'] as const

/** WinINET 刷新广播（settings-changed + refresh）；失败不影响写入结果。 */
const WININET_NOTIFY_PS =
  'try { ' +
  'Add-Type -Namespace Wininet -Name Native -MemberDefinition ' +
  '\'[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l);\' | Out-Null; ' +
  '[Wininet.Native]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null; ' +
  '[Wininet.Native]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null ' +
  '} catch {}'

/** 单次 PowerShell 进程回读四个受管字段，输出 JSON（供批量通道解析）。 */
const PS_READ_RAW =
  '$item = Get-ItemProperty -LiteralPath $p -ErrorAction SilentlyContinue; ' +
  '[pscustomobject]@{ ' +
  WIN_FIELDS.map(
    (field) =>
      `${field} = if ($null -ne $item.${field}) { [string]$item.${field} } else { $null }`
  ).join('; ') +
  ' } | ConvertTo-Json -Compress'

function emptyWinRaw(): Record<string, string | null> {
  return { ProxyEnable: null, ProxyServer: null, ProxyOverride: null, AutoConfigURL: null }
}

export class WindowsSystemProxyPlatform implements SystemProxyPlatform {
  readonly platform = 'windows' as const
  readonly capabilities =
    'Windows 用户级 WinINET 代理（注册表 HKCU\\...\\Internet Settings）。' +
    '影响读取系统代理的应用（Chrome/Edge/IE/多数桌面应用）；Firefox 独立配置与部分 UWP 应用不受影响。'
  private readonly runner: Runner

  constructor(options?: { runner?: Runner; registryKey?: string }) {
    this.runner = makeRunner(options?.runner)
    this.registryKey = options?.registryKey ?? WINDOWS_PROXY_KEY
  }

  readonly registryKey: string

  isSupported(): boolean {
    return process.platform === 'win32'
  }

  unsupportedReason(): string | null {
    return process.platform === 'win32' ? null : '仅 Windows 平台可用'
  }

  describeRaw(raw: Record<string, string | null>): string {
    return describeWindowsRaw(raw)
  }

  /**
   * 单进程读取全部受管字段：
   * - reg.exe 通道：一次 `reg query <key>` 取全键（1 个子进程，而非按字段 4 次）。
   * - PowerShell 通道：单次进程输出 JSON；EPERM 时自动切换到此通道，
   *   后续所有读/写/恢复/广播都合并为单进程批处理。
   */
  read(): SystemProxySnapshot {
    const raw = this.readRaw()
    return {
      platform: 'windows',
      service_id: this.registryKey,
      raw,
      summary: describeWindowsRaw(raw)
    }
  }

  write(target: SystemProxyTarget): void {
    this.writeAndRead(target)
  }

  writeAndRead(target: SystemProxyTarget): Record<string, string | null> {
    if (this.psFallback) return this.writeBatchPs(target)
    try {
      const before = this.readRaw()
      const server = formatWindowsProxyServer(target.protocol, target.host, target.port)
      this.execReg(['add', this.registryKey, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', server, '/f'])
      this.execReg([
        'add',
        this.registryKey,
        '/v',
        'ProxyOverride',
        '/t',
        'REG_SZ',
        '/d',
        target.bypass.join(';'),
        '/f'
      ])
      // PAC 优先级高于 ProxyServer：启用前删除（原始值已在快照中）
      if (rawHasValue(before.AutoConfigURL)) {
        this.execReg(['delete', this.registryKey, '/v', 'AutoConfigURL', '/f'], true)
      }
      this.execReg(['add', this.registryKey, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f'])
    } catch (error) {
      throw toWriteError(error)
    }
    this.notifyWininet()
    return this.readRaw()
  }

  restore(snapshot: SystemProxySnapshot): void {
    this.restoreAndRead(snapshot)
  }

  restoreAndRead(snapshot: SystemProxySnapshot): Record<string, string | null> {
    if (this.psFallback) return this.restoreBatchPs(snapshot)
    try {
      const raw = snapshot.raw
      const enable = raw.ProxyEnable === '1' ? '1' : '0'
      this.execReg(['add', this.registryKey, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', enable, '/f'])
      this.setOrDelete('ProxyServer', raw.ProxyServer)
      this.setOrDelete('ProxyOverride', raw.ProxyOverride)
      this.setOrDelete('AutoConfigURL', raw.AutoConfigURL)
    } catch (error) {
      throw toWriteError(error)
    }
    this.notifyWininet()
    return this.readRaw()
  }

  private setOrDelete(field: string, value: string | null): void {
    if (value === null || value === '') {
      try {
        this.execReg(['delete', this.registryKey, '/v', field, '/f'], true)
      } catch {
        // 值原本就不存在，忽略
      }
    } else {
      const type = field === 'ProxyEnable' ? 'REG_DWORD' : 'REG_SZ'
      this.execReg(['add', this.registryKey, '/v', field, '/t', type, '/d', value, '/f'])
    }
  }

  private psFallback = false

  /** reg.exe 键写法 HKCU\... → PowerShell 需要 PSDrive 写法 HKCU:\... */
  private get psPath(): string {
    return /^[A-Z]{3,4}\\/.test(this.registryKey)
      ? this.registryKey.replace(/\\/, ':\\')
      : this.registryKey
  }

  private psCommand(body: string): string[] {
    return ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', body]
  }

  private ensureKeyPs(): string {
    return `if (-not (Test-Path -LiteralPath $p)) { New-Item -Path $p -Force | Out-Null }`
  }

  /** 批量脚本：写 4 字段 + WinINET 广播 + 回读，全部在 1 个 PowerShell 进程内完成。 */
  private writeBatchPs(target: SystemProxyTarget): Record<string, string | null> {
    const server = formatWindowsProxyServer(target.protocol, target.host, target.port)
    const body = [
      '$ErrorActionPreference = "Stop"',
      `$p = '${psQuote(this.psPath)}'`,
      this.ensureKeyPs(),
      `New-ItemProperty -LiteralPath $p -Name 'ProxyServer' -PropertyType String -Value '${psQuote(server)}' -Force | Out-Null`,
      `New-ItemProperty -LiteralPath $p -Name 'ProxyOverride' -PropertyType String -Value '${psQuote(target.bypass.join(';'))}' -Force | Out-Null`,
      `if ($null -ne (Get-ItemProperty -LiteralPath $p -Name 'AutoConfigURL' -ErrorAction SilentlyContinue)) { Remove-ItemProperty -LiteralPath $p -Name 'AutoConfigURL' -ErrorAction Stop }`,
      `New-ItemProperty -LiteralPath $p -Name 'ProxyEnable' -PropertyType DWord -Value 1 -Force | Out-Null`,
      WININET_NOTIFY_PS,
      PS_READ_RAW
    ].join('\n')
    try {
      return parsePsJsonRaw(this.runner(this.psCommand(body)))
    } catch (error) {
      throw toWriteError(error)
    }
  }

  /** 批量脚本：按快照写回 + WinINET 广播 + 回读（1 个进程）。 */
  private restoreBatchPs(snapshot: SystemProxySnapshot): Record<string, string | null> {
    const raw = snapshot.raw
    const setLines = [
      `$p = '${psQuote(this.psPath)}'`,
      this.ensureKeyPs(),
      `New-ItemProperty -LiteralPath $p -Name 'ProxyEnable' -PropertyType DWord -Value ${raw.ProxyEnable === '1' ? 1 : 0} -Force | Out-Null`
    ]
    for (const field of ['ProxyServer', 'ProxyOverride', 'AutoConfigURL'] as const) {
      const value = raw[field]
      if (value === null || value === '') {
        setLines.push(`Remove-ItemProperty -LiteralPath $p -Name '${field}' -ErrorAction SilentlyContinue`)
      } else {
        setLines.push(
          `New-ItemProperty -LiteralPath $p -Name '${field}' -PropertyType String -Value '${psQuote(value)}' -Force | Out-Null`
        )
      }
    }
    const body = [
      '$ErrorActionPreference = "Stop"',
      ...setLines,
      WININET_NOTIFY_PS,
      PS_READ_RAW
    ].join('\n')
    try {
      return parsePsJsonRaw(this.runner(this.psCommand(body)))
    } catch (error) {
      throw toWriteError(error)
    }
  }

  /**
   * reg.exe 优先；遇到 EPERM（安全策略拦截 / 权限受限）时自动降级为
   * PowerShell 批量通道，后续操作固定走单进程 PS 脚本。
   */
  private execReg(args: string[], allowFailure = false): string {
    if (this.psFallback) return this.runPsReg(args, allowFailure)
    try {
      return this.runner(['reg', ...args], { allowFailure })
    } catch (error) {
      if (!isSpawnEperm(error)) throw error
      this.psFallback = true
      return this.runPsReg(args, allowFailure)
    }
  }

  /** 仅在降级后的中途兜底路径使用；正常批量路径不经过此处。 */
  private runPsReg(args: string[], allowFailure: boolean): string {
    const verb = args[0]
    const body = `$p = '${psQuote(this.psPath)}'; ${(() => {
      if (verb === 'query') {
        const field = args[3]
        return `(Get-ItemProperty -LiteralPath $p -Name '${psQuote(field)}' -ErrorAction Stop).${field}`
      }
      if (verb === 'add') {
        const name = args[3]
        const type = args[5]
        const value = args[7]
        const psType = type === 'REG_DWORD' ? 'DWord' : 'String'
        return this.ensureKeyPs() +
          `; New-ItemProperty -LiteralPath $p -Name '${psQuote(name)}' -PropertyType ${psType} -Value '${psQuote(value)}' -Force | Out-Null`
      }
      if (verb === 'delete') {
        const name = args[3]
        return `Remove-ItemProperty -LiteralPath $p -Name '${psQuote(name)}' -ErrorAction Stop`
      }
      throw new Error(`unsupported reg verb: ${String(verb)}`)
    })()}`
    try {
      return this.runner(this.psCommand(body))
    } catch (error) {
      if (allowFailure) return ''
      throw error
    }
  }

  private readRaw(): Record<string, string | null> {
    if (this.psFallback) {
      try {
        return parsePsJsonRaw(this.runner(this.psCommand(`$p = '${psQuote(this.psPath)}'; ${PS_READ_RAW}`)))
      } catch {
        return emptyWinRaw()
      }
    }
    try {
      // 不带 /v 一次取回该键下的全部值
      return parseRegQueryAll(this.runner(['reg', 'query', this.registryKey]))
    } catch (error) {
      if (isSpawnEperm(error)) {
        this.psFallback = true
        try {
          return parsePsJsonRaw(this.runner(this.psCommand(`$p = '${psQuote(this.psPath)}'; ${PS_READ_RAW}`)))
        } catch {
          return emptyWinRaw()
        }
      }
      // 键不存在 / 查询失败：按原语义视为全空
      return emptyWinRaw()
    }
  }

  /** WinINET 刷新广播（reg.exe 通道）：异步发出，不阻塞命令返回。 */
  private notifyWininet(): void {
    try {
      const child = spawn('powershell.exe', this.psCommand(WININET_NOTIFY_PS), {
        windowsHide: true,
        stdio: 'ignore',
        detached: true
      })
      child.on('error', () => {})
      child.unref()
    } catch {
      // 广播失败不视为写失败：设置已落盘，重启相关应用后生效
    }
  }
}

function psQuote(value: string): string {
  return value.replace(/'/g, "''")
}

function isSpawnEperm(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'EPERM') return true
  return /EPERM/.test(String((error as Error)?.message ?? ''))
}

function rawHasValue(value: string | null): boolean {
  return value !== null && value !== ''
}

/** 解析 `reg query <key>` 全键输出，形如 `    ProxyEnable    REG_DWORD    0x1`。 */
function parseRegQueryAll(output: string): Record<string, string | null> {
  const raw = emptyWinRaw()
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 3) continue
    const field = parts[0]
    if (!(WIN_FIELDS as readonly string[]).includes(field)) continue
    const type = parts[1]
    const value = parts.slice(2).join(' ')
    raw[field] =
      type === 'REG_DWORD' ? String(parseInt(value.replace(/^0x/i, ''), 16)) : value
  }
  return raw
}

function parsePsJsonRaw(output: string): Record<string, string | null> {
  const raw = emptyWinRaw()
  const line = output
    .trim()
    .split(/\r?\n/)
    .reverse()
    .find((item) => item.trim().startsWith('{'))
  if (!line) return raw
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>
    for (const field of WIN_FIELDS) {
      const value = parsed[field]
      raw[field] = value === null || value === undefined ? null : String(value)
    }
  } catch {
    // 输出非 JSON（例如异常文本）→ 保持空快照，交由调用方按失败处理
  }
  return raw
}

function describeWindowsRaw(raw: Record<string, string | null>): string {
  const enable = raw.ProxyEnable === '1' ? '启用' : '禁用'
  const server = raw.ProxyServer ?? '（未配置）'
  const pac = raw.AutoConfigURL ?? null
  const parts = [`代理${enable}`, `服务器 ${server}`]
  if (pac) parts.push(`PAC ${pac}`)
  return parts.join('，')
}

/** WinINET ProxyServer 值格式：http 直填 host:port；socks 用 socks=host:port。 */
export function formatWindowsProxyServer(
  protocol: SystemProxyProtocol,
  host: string,
  port: number
): string {
  if (protocol === 'http') return `${host}:${port}`
  return `socks=${host}:${port}`
}

/* ------------------------------------------------------------------ */
/* macOS：networksetup 按网络服务读写                                   */
/* ------------------------------------------------------------------ */

interface MacProxyState {
  enabled: boolean
  server: string
  port: string
}

export class MacOsSystemProxyPlatform implements SystemProxyPlatform {
  readonly platform = 'macos' as const
  readonly capabilities =
    'macOS networksetup 按网络服务读写 Web/安全 Web/SOCKS/PAC 代理。' +
    '作用于所有已列出的网络服务（Wi-Fi/以太网等）；需要管理员权限的用户执行。'
  private readonly runner: Runner

  constructor(runner?: Runner) {
    this.runner = makeRunner(runner)
  }

  isSupported(): boolean {
    if (process.platform !== 'darwin') return false
    try {
      this.runner(['networksetup', '-listallnetworkservices'])
      return true
    } catch {
      return false
    }
  }

  unsupportedReason(): string | null {
    if (process.platform !== 'darwin') return '仅 macOS 平台可用'
    try {
      this.runner(['networksetup', '-listallnetworkservices'])
      return null
    } catch {
      return 'networksetup 不可用'
    }
  }

  listServices(): string[] {
    const out = this.runner(['networksetup', '-listallnetworkservices'])
    return parseNetworkServices(out)
  }

  read(): SystemProxySnapshot {
    const services = this.listServices()
    const raw: Record<string, string | null> = {}
    for (const service of services) {
      raw[`${service}|web`] = serializeState(this.getState(service, '-getwebproxy'))
      raw[`${service}|secureweb`] = serializeState(this.getState(service, '-getsecurewebproxy'))
      raw[`${service}|socks`] = serializeState(this.getState(service, '-getsocksfirewallproxy'))
      raw[`${service}|pac`] = serializePac(this.getPac(service))
    }
    return {
      platform: 'macos',
      service_id: services.join(','),
      raw,
      summary: describeMacRaw(raw, services)
    }
  }

  write(target: SystemProxyTarget): void {
    for (const service of this.listServices()) {
      try {
        if (target.protocol === 'http') {
          this.setProxy(service, '-setwebproxy', target.host, target.port)
          this.setProxy(service, '-setsecurewebproxy', target.host, target.port)
        } else {
          this.setProxy(service, '-setsocksfirewallproxy', target.host, target.port)
        }
        // 与 Windows 行为一致：接管期间关闭 PAC（原值在快照中）
        try {
          this.runner(['networksetup', '-setautoproxystate', service, 'off'])
        } catch {
          /* 部分服务无 PAC 概念 */
        }
      } catch (error) {
        throw toWriteError(error)
      }
    }
  }

  restore(snapshot: SystemProxySnapshot): void {
    for (const [key, value] of Object.entries(snapshot.raw)) {
      const separator = key.indexOf('|')
      const service = key.slice(0, separator)
      const field = key.slice(separator + 1)
      try {
        if (field === 'pac') {
          const pac = value ? deserializePac(value) : { enabled: false, url: '' }
          if (pac.url) {
            this.runner(['networksetup', '-setautoproxyurl', service, pac.url])
          }
          this.runner([
            'networksetup',
            '-setautoproxystate',
            service,
            pac.enabled ? 'on' : 'off'
          ])
          continue
        }
        const flag =
          field === 'web'
            ? '-setwebproxy'
            : field === 'secureweb'
              ? '-setsecurewebproxy'
              : field === 'socks'
                ? '-setsocksfirewallproxy'
                : null
        if (!flag) continue
        const state = value ? deserializeState(value) : null
        if (state?.enabled) {
          this.runner(['networksetup', flag, service, state.server, state.port])
        } else {
          this.runner(['networksetup', flag, service, 'off'])
        }
      } catch (error) {
        throw toWriteError(error)
      }
    }
  }

  private getState(service: string, flag: string): MacProxyState {
    const out = this.runner(['networksetup', flag, service])
    return parseProxyState(out)
  }

  private getPac(service: string): { enabled: boolean; url: string } {
    const out = this.runner(['networksetup', '-getautoproxyurl', service])
    return parsePacState(out)
  }

  private setProxy(service: string, flag: string, host: string, port: number): void {
    this.runner(['networksetup', flag, service, host, String(port)])
  }
}

function parseNetworkServices(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.replace(/^\*/, '').trim())
    .filter(
      (line) =>
        line.length > 0 && !line.startsWith('An asterisk') && !line.startsWith('带星号')
    )
}

function parseProxyState(output: string): MacProxyState {
  const get = (key: string): string => {
    const line = output.split(/\r?\n/).find((item) => item.startsWith(key))
    return line ? line.slice(line.indexOf(':') + 1).trim() : ''
  }
  return {
    enabled: get('Enabled').toLowerCase() === 'yes',
    server: get('Server'),
    port: get('Port')
  }
}

function parsePacState(output: string): { enabled: boolean; url: string } {
  const urlLine = output.split(/\r?\n/).find((item) => item.startsWith('URL'))
  const enabledLine = output.split(/\r?\n/).find((item) => item.startsWith('Enabled'))
  return {
    url: urlLine ? urlLine.slice(urlLine.indexOf(':') + 1).trim() : '',
    enabled: enabledLine ? enabledLine.slice(enabledLine.indexOf(':') + 1).trim().toLowerCase() === 'yes' : false
  }
}

function serializeState(state: MacProxyState): string {
  return `${state.enabled ? 1 : 0}|${state.server}|${state.port}`
}

function deserializeState(value: string): MacProxyState {
  const [enabled, server, port] = value.split('|')
  return { enabled: enabled === '1', server: server ?? '', port: port ?? '' }
}

function serializePac(pac: { enabled: boolean; url: string }): string {
  return `${pac.enabled ? 1 : 0}|${pac.url}`
}

function deserializePac(value: string): { enabled: boolean; url: string } {
  const [enabled, url] = value.split('|')
  return { enabled: enabled === '1', url: url ?? '' }
}

function describeMacRaw(raw: Record<string, string | null>, services: string[]): string {
  const enabledCount = services.filter((service) => {
    const state = raw[`${service}|web`] ?? raw[`${service}|socks`]
    return state?.startsWith('1|')
  }).length
  return `服务 ${services.join('/')}，其中 ${enabledCount} 个已有代理配置`
}

/* ------------------------------------------------------------------ */
/* Linux：GNOME 家族 gsettings                                          */
/* ------------------------------------------------------------------ */

const GNOME_SCHEMA = 'org.gnome.system.proxy'

export class GnomeSystemProxyPlatform implements SystemProxyPlatform {
  readonly platform = 'linux' as const
  readonly capabilities =
    'Linux GNOME 桌面（gsettings org.gnome.system.proxy）读写 HTTP/HTTPS/SOCKS 代理与忽略主机列表。' +
    '不支持 KDE/XFCE 等其他桌面环境，不宣称兼容所有 Linux 桌面。'
  private readonly runner: Runner

  constructor(runner?: Runner) {
    this.runner = makeRunner(runner)
  }

  isSupported(): boolean {
    if (process.platform !== 'linux') return false
    const de = `${process.env.XDG_CURRENT_DESKTOP ?? ''}`.toLowerCase()
    const gnomeFamily = ['gnome', 'unity', 'cinnamon', 'mate', 'budgie'].some((name) =>
      de.includes(name)
    )
    if (!gnomeFamily) return false
    try {
      this.runner(['gsettings', 'get', GNOME_SCHEMA, 'mode'])
      return true
    } catch {
      return false
    }
  }

  unsupportedReason(): string | null {
    if (process.platform !== 'linux') return '仅 Linux 平台可用'
    const de = `${process.env.XDG_CURRENT_DESKTOP ?? ''}`.toLowerCase()
    const gnomeFamily = ['gnome', 'unity', 'cinnamon', 'mate', 'budgie'].some((name) =>
      de.includes(name)
    )
    if (!gnomeFamily) return `当前桌面环境（${de || '未知'}）不在支持范围，仅支持 GNOME 家族`
    try {
      this.runner(['gsettings', 'get', GNOME_SCHEMA, 'mode'])
      return null
    } catch {
      return 'gsettings 不可用'
    }
  }

  read(): SystemProxySnapshot {
    const get = (schema: string, key: string): string | null => {
      try {
        return this.runner(['gsettings', 'get', schema, key]).trim()
      } catch {
        return null
      }
    }
    const raw: Record<string, string | null> = {
      mode: get(GNOME_SCHEMA, 'mode'),
      'http host': get(`${GNOME_SCHEMA}.http`, 'host'),
      'http port': get(`${GNOME_SCHEMA}.http`, 'port'),
      'https host': get(`${GNOME_SCHEMA}.https`, 'host'),
      'https port': get(`${GNOME_SCHEMA}.https`, 'port'),
      'socks host': get(`${GNOME_SCHEMA}.socks`, 'host'),
      'socks port': get(`${GNOME_SCHEMA}.socks`, 'port'),
      'ignore-hosts': get(GNOME_SCHEMA, 'ignore-hosts')
    }
    return {
      platform: 'linux',
      service_id: 'gnome',
      raw,
      summary: `模式 ${raw.mode ?? '未知'}，HTTP ${raw['http host'] ?? '-'}:${raw['http port'] ?? '-'}`
    }
  }

  write(target: SystemProxyTarget): void {
    const set = (schema: string, key: string, value: string): void => {
      try {
        this.runner(['gsettings', 'set', schema, key, value])
      } catch (error) {
        throw toWriteError(error)
      }
    }
    set(GNOME_SCHEMA, 'mode', "'manual'")
    if (target.protocol === 'http') {
      set(`${GNOME_SCHEMA}.http`, 'host', `'${target.host}'`)
      set(`${GNOME_SCHEMA}.http`, 'port', String(target.port))
      set(`${GNOME_SCHEMA}.https`, 'host', `'${target.host}'`)
      set(`${GNOME_SCHEMA}.https`, 'port', String(target.port))
    } else {
      // socks 上游：只写 socks 子 schema，不动 http/https 条目
      set(`${GNOME_SCHEMA}.socks`, 'host', `'${target.host}'`)
      set(`${GNOME_SCHEMA}.socks`, 'port', String(target.port))
    }
    if (target.bypass.length > 0) {
      const ignoreList = target.bypass.map((item) => `'${item}'`).join(', ')
      set(GNOME_SCHEMA, 'ignore-hosts', `[${ignoreList}]`)
    }
  }

  restore(snapshot: SystemProxySnapshot): void {
    const set = (schema: string, key: string, value: string): void => {
      try {
        this.runner(['gsettings', 'set', schema, key, value])
      } catch (error) {
        throw toWriteError(error)
      }
    }
    for (const [key, value] of Object.entries(snapshot.raw)) {
      if (value === null) continue
      if (key === 'mode') {
        set(GNOME_SCHEMA, 'mode', value)
        continue
      }
      const space = key.indexOf(' ')
      if (space <= 0) continue
      const schema = `${GNOME_SCHEMA}.${key.slice(0, space)}`
      set(schema, key.slice(space + 1), value)
    }
  }
}

function toWriteError(error: unknown): PlatformWriteError {
  if (error instanceof PlatformWriteError) return error
  const message = error instanceof Error ? error.message : String(error)
  const permissionDenied =
    /denied|access|permission|管理员|权限|不允许|拒绝|访问权/i.test(message)
  return new PlatformWriteError(`系统代理写入失败：${message}`, permissionDenied)
}

/* ------------------------------------------------------------------ */

let sharedPlatform: SystemProxyPlatform | null = null

/** 平台实现单例（测试可通过 setPlatformForTest 注入 Fake）。 */
export function getSystemProxyPlatform(): SystemProxyPlatform {
  if (!sharedPlatform) sharedPlatform = createPlatformForOs()
  return sharedPlatform
}

export function setPlatformForTest(platform: SystemProxyPlatform | null): void {
  sharedPlatform = platform
}

/** e2e / 演示用内存平台：PROXY_MANAGER_SYSTEM_PROXY_FAKE=1 时启用。 */
class InMemorySystemProxyPlatform implements SystemProxyPlatform {
  readonly platform = 'windows' as const
  readonly capabilities = '内存模拟平台（仅用于端到端流程验证，不触碰真实系统设置）'
  private proxyServer: string | null = null
  private proxyOverride: string | null = null
  private proxyEnable = '0'
  private pacUrl: string | null = null

  isSupported(): boolean {
    return true
  }

  unsupportedReason(): string | null {
    return null
  }

  read(): SystemProxySnapshot {
    return {
      platform: 'windows',
      service_id: 'in-memory',
      raw: {
        ProxyEnable: this.proxyEnable,
        ProxyServer: this.proxyServer,
        ProxyOverride: this.proxyOverride,
        AutoConfigURL: this.pacUrl
      },
      summary: `代理${this.proxyEnable === '1' ? '启用' : '禁用'}，服务器 ${this.proxyServer ?? '（未配置）'}`
    }
  }

  write(target: SystemProxyTarget): void {
    this.proxyServer =
      target.protocol === 'http'
        ? `${target.host}:${target.port}`
        : `socks=${target.host}:${target.port}`
    this.proxyOverride = target.bypass.join(';')
    this.proxyEnable = '1'
    this.pacUrl = null
  }

  restore(snapshot: SystemProxySnapshot): void {
    this.proxyEnable = snapshot.raw.ProxyEnable ?? '0'
    this.proxyServer = snapshot.raw.ProxyServer ?? null
    this.proxyOverride = snapshot.raw.ProxyOverride ?? null
    this.pacUrl = snapshot.raw.AutoConfigURL ?? null
  }
}

function createPlatformForOs(): SystemProxyPlatform {
  // e2e 环境（本会话安全策略禁止子进程写注册表）可用内存平台验证完整命令流程
  if (process.env.PROXY_MANAGER_SYSTEM_PROXY_FAKE === '1') {
    return new InMemorySystemProxyPlatform()
  }
  if (process.platform === 'win32') {
    // 测试 / e2e 可通过环境变量指向临时注册表键（仍走真实 reg.exe/PowerShell 通道）
    const overrideKey = process.env.PROXY_MANAGER_SYSTEM_PROXY_KEY
    return new WindowsSystemProxyPlatform(overrideKey ? { registryKey: overrideKey } : undefined)
  }
  if (process.platform === 'darwin') return new MacOsSystemProxyPlatform()
  return new GnomeSystemProxyPlatform()
}
