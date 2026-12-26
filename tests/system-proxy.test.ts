/**
 * TASK 07 测试：系统代理命令层 + 平台适配层。
 *
 * - Fake 平台：走通 enable/disable/switch/backup/restore/drift/恢复检测状态机。
 * - Windows 真实注册表：在 HKCU 临时键上跑真实 reg.exe 读写恢复（不碰用户真实设置）。
 * - macOS / Linux 解析器：注入 Fake runner 验证。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Logger } from '../electron/logging/setup'
import { AppState } from '../electron/app/state'
import { CommandRegistry } from '../electron/ipc/registry'
import { registerBaseCommands } from '../electron/ipc/commands/settings'
import { registerProxyCommands } from '../electron/ipc/commands/proxies'
import {
  registerSystemProxyCommands,
  restoreSystemProxyOnExit,
  type SystemProxyStatus
} from '../electron/ipc/commands/systemproxy'
import { initializeDatabase } from '../electron/database/migrations'
import { InMemoryCredentialStore } from '../electron/security/credentials'
import {
  WindowsSystemProxyPlatform,
  MacOsSystemProxyPlatform,
  GnomeSystemProxyPlatform,
  setPlatformForTest,
  PlatformWriteError,
  formatWindowsProxyServer,
  DEFAULT_BYPASS,
  type SystemProxySnapshot,
  type SystemProxyTarget
} from '../electron/systemproxy/platform'

const SILENT = new Logger({ sink: { write: () => {} } })

/* ------------------------------------------------------------------ */
/* Fake 平台：可编程的内存实现                                          */
/* ------------------------------------------------------------------ */

class FakePlatform {
  readonly platform = 'windows' as const
  readonly capabilities = 'Fake 平台（测试用）'
  supported = true
  unsupportedReasonValue: string | null = null
  permissionDenied = false
  /** 模拟用户在启用期间手动改动（下次 read 返回与写入值不一致的状态）。 */
  externalDrift: string | null = null

  proxyEnabled: string | null = null
  pacUrl: string | null = null
  readCount = 0

  unsupportedReason(): string | null {
    return this.supported ? null : (this.unsupportedReasonValue ?? '测试用不可用')
  }

  isSupported(): boolean {
    return this.supported
  }

  read(): SystemProxySnapshot {
    this.readCount += 1
    const server = this.externalDrift !== null ? this.externalDrift : (this.proxyEnabled ?? null)
    return {
      platform: 'windows',
      service_id: 'fake',
      raw: {
        ProxyEnable: this.proxyEnabled !== null ? '1' : '0',
        ProxyServer: server,
        ProxyOverride: this.proxyEnabled !== null ? 'fake-bypass' : null,
        AutoConfigURL: this.pacUrl
      },
      summary: `fake ${this.proxyEnabled !== null ? 'enabled' : 'disabled'}`
    }
  }

  write(target: SystemProxyTarget): void {
    if (this.permissionDenied) {
      throw new PlatformWriteError('Access is denied.', true)
    }
    this.proxyEnabled = `${target.host}:${target.port}`
    this.pacUrl = null
    this.externalDrift = null
  }

  restore(snapshot: SystemProxySnapshot): void {
    this.proxyEnabled = snapshot.raw.ProxyEnable === '1' ? (snapshot.raw.ProxyServer ?? '') : null
    this.pacUrl = snapshot.raw.AutoConfigURL ?? null
    this.externalDrift = null
  }
}

/* ------------------------------------------------------------------ */
/* 命令层测试（Fake 平台 + 真实 SQLite）                                */
/* ------------------------------------------------------------------ */

function buildContext() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pm-syspx-test-'))
  const handle = initializeDatabase({ dbPath: ':memory:' })
  const state = new AppState({
    userDataDir: dataDir,
    dbPath: handle.path,
    schemaVersion: handle.version,
    logger: SILENT
  })
  state.setDatabase(handle.db)
  state.setCredentialStore(new InMemoryCredentialStore())
  const registry = new CommandRegistry(state)
  registerBaseCommands(registry)
  registerProxyCommands(registry)
  registerSystemProxyCommands(registry)
  return { state, registry, db: handle.db, dataDir }
}

async function dispatch<T>(registry: CommandRegistry, command: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await registry.dispatch(command, args)
  if (!result.ok) {
    const error = new Error(`${result.error.code}: ${result.error.message}`)
    error.name = result.error.code
    throw error
  }
  return result.data as T
}

let ctx: ReturnType<typeof buildContext>
let fake: FakePlatform
let httpProxyId: string
let socksProxyId: string
let authProxyId: string
let httpsProxyId: string

beforeAll(() => {
  ctx = buildContext()
  fake = new FakePlatform()
  setPlatformForTest(fake as never)
  // 准备各类上游代理
  const created = [
    dispatch<{ id: string }>(ctx.registry, 'proxy_create', {
      input: { name: 'HTTP 测试', protocol: 'http', host: '203.0.113.10', port: 8080 }
    }),
    dispatch<{ id: string }>(ctx.registry, 'proxy_create', {
      input: { name: 'SOCKS 测试', protocol: 'socks5', host: '203.0.113.11', port: 1080 }
    }),
    dispatch<{ id: string }>(ctx.registry, 'proxy_create', {
      input: {
        name: '带认证',
        protocol: 'http',
        host: '203.0.113.12',
        port: 8080,
        username: 'user',
        password: 'pass'
      }
    }),
    dispatch<{ id: string }>(ctx.registry, 'proxy_create', {
      input: { name: 'HTTPS 上游', protocol: 'https', host: '203.0.113.13', port: 443 }
    })
  ]
  return Promise.all(created).then((ids) => {
    ;[httpProxyId, socksProxyId, authProxyId, httpsProxyId] = ids.map((item) => item.id)
  })
})

afterAll(() => {
  setPlatformForTest(null)
  ctx.state.close()
})

describe('system_proxy_get（平台状态读取）', () => {
  it('返回平台支持信息、当前配置快照与记录状态', async () => {
    const status = await dispatch<SystemProxyStatus>(ctx.registry, 'system_proxy_get')
    expect(status.platform).toBe('windows')
    expect(status.supported).toBe(true)
    expect(status.current).not.toBeNull()
    expect(status.current?.raw.ProxyEnable).toBe('0')
    expect(status.record.enabled).toBe(false)
    expect(status.record.has_backup).toBe(false)
    expect(status.recovery_required).toBe(false)
  })

  it('平台不支持时返回原因且 current 为空', async () => {
    fake.supported = false
    const status = await dispatch<SystemProxyStatus>(ctx.registry, 'system_proxy_get')
    expect(status.supported).toBe(false)
    expect(status.current).toBeNull()
    expect(status.unsupported_reason).toContain('不可用')
    fake.supported = true
  })
})

describe('system_proxy_enable（启用前强制备份）', () => {
  it('启用：写入平台、备份原始配置、路由 generation=1', async () => {
    const result = await dispatch<{ record: { enabled: boolean; generation: number }; backup_summary: string }>(
      ctx.registry,
      'system_proxy_enable',
      { proxy_id: httpProxyId }
    )
    expect(result.record.enabled).toBe(true)
    expect(result.record.generation).toBe(1)
    expect(result.backup_summary).toContain('disabled')
    expect(fake.read().raw.ProxyEnable).toBe('1')
    expect(fake.read().raw.ProxyServer).toBe('203.0.113.10:8080')

    const status = await dispatch<SystemProxyStatus>(ctx.registry, 'system_proxy_get')
    expect(status.record.has_backup).toBe(true)
    expect(status.record.backup_taken_at).toBeTruthy()
    expect(status.record.upstream?.id).toBe(httpProxyId)
    expect(status.drift).toBe(false)
  })

  it('重复启用报错', async () => {
    await expect(dispatch(ctx.registry, 'system_proxy_enable', { proxy_id: socksProxyId })).rejects.toMatchObject({
      name: 'INVALID_ARGUMENT'
    })
  })

  it('代理不存在 → PROXY_NOT_FOUND', async () => {
    // 启用检查在代理校验之前，先回到未启用状态
    await dispatch(ctx.registry, 'system_proxy_disable')
    await expect(
      dispatch(ctx.registry, 'system_proxy_enable', { proxy_id: randomUUID() })
    ).rejects.toMatchObject({ name: 'PROXY_NOT_FOUND' })
  })

  it('带认证代理 / https 上游 → INVALID_PROXY_CONFIG（系统代理层无法处理）', async () => {
    await expect(dispatch(ctx.registry, 'system_proxy_enable', { proxy_id: authProxyId })).rejects.toMatchObject({
      name: 'INVALID_PROXY_CONFIG'
    })
    await expect(dispatch(ctx.registry, 'system_proxy_enable', { proxy_id: httpsProxyId })).rejects.toMatchObject({
      name: 'INVALID_PROXY_CONFIG'
    })
    // 恢复启用状态给后续用例
    await dispatch(ctx.registry, 'system_proxy_enable', { proxy_id: httpProxyId })
  })

  it('平台写入权限不足 → SYSTEM_PROXY_PERMISSION_DENIED，且不改动任何状态', async () => {
    // 先回到未启用状态
    await dispatch(ctx.registry, 'system_proxy_disable')
    expect(fake.read().raw.ProxyEnable).toBe('0')
    fake.permissionDenied = true
    await expect(
      dispatch(ctx.registry, 'system_proxy_enable', { proxy_id: socksProxyId })
    ).rejects.toMatchObject({ name: 'SYSTEM_PROXY_PERMISSION_DENIED' })
    fake.permissionDenied = false
    const status = await dispatch<SystemProxyStatus>(ctx.registry, 'system_proxy_get')
    expect(status.record.enabled).toBe(false)
    expect(status.record.has_backup).toBe(false)
  })
})

describe('system_proxy_switch（切换上游）', () => {
  it('切换到 SOCKS 上游：平台写入更新，generation 递增', async () => {
    // 先恢复启用状态
    await dispatch(ctx.registry, 'system_proxy_enable', { proxy_id: httpProxyId })
    const before = await dispatch<SystemProxyStatus>(ctx.registry, 'system_proxy_get')
    const result = await dispatch<{ record: { generation: number; upstream: { id: string } } }>(
      ctx.registry,
      'system_proxy_switch',
      { proxy_id: socksProxyId }
    )
    expect(result.record.generation).toBe(before.record.generation + 1)
    expect(result.record.upstream.id).toBe(socksProxyId)
    expect(fake.read().raw.ProxyServer).toBe('203.0.113.11:1080')
  })

  it('generation 冲突 → ROUTE_VERSION_CONFLICT', async () => {
    await expect(
      dispatch(ctx.registry, 'system_proxy_switch', { proxy_id: httpProxyId, expected_generation: 0 })
    ).rejects.toMatchObject({ name: 'ROUTE_VERSION_CONFLICT' })
  })

  it('未启用时切换报错', async () => {
    // 先禁用再测
    await dispatch(ctx.registry, 'system_proxy_disable')
    await expect(
      dispatch(ctx.registry, 'system_proxy_switch', { proxy_id: httpProxyId })
    ).rejects.toMatchObject({ name: 'INVALID_ARGUMENT' })
    // 恢复启用状态给后续用例
    await dispatch(ctx.registry, 'system_proxy_enable', { proxy_id: httpProxyId })
  })
})

describe('system_proxy_backup / restore（备份与恢复 + 漂移确认）', () => {
  it('启用期间重新备份被拒绝（防止覆盖原始快照）', async () => {
    await expect(dispatch(ctx.registry, 'system_proxy_backup')).rejects.toMatchObject({
      name: 'INVALID_ARGUMENT'
    })
  })

  it('用户运行期间手动改动 → restore 返回 needs_confirm，不覆盖；force 后恢复', async () => {
    // 模拟用户手动改了 ProxyServer
    fake.externalDrift = '1.2.3.4:9999'
    const status = await dispatch<SystemProxyStatus>(ctx.registry, 'system_proxy_get')
    expect(status.drift).toBe(true)

    const confirm = await dispatch<{ needs_confirm: true; drift_fields: string[]; backup_summary: string }>(
      ctx.registry,
      'system_proxy_restore',
      {}
    )
    expect(confirm.needs_confirm).toBe(true)
    expect(confirm.drift_fields).toContain('ProxyServer')
    // 未确认前状态不变
    expect(fake.read().raw.ProxyServer).toBe('1.2.3.4:9999')

    const restored = await dispatch<{ restored: boolean; was_enabled: boolean; drift: boolean }>(
      ctx.registry,
      'system_proxy_restore',
      { force: true }
    )
    expect(restored.restored).toBe(true)
    expect(restored.was_enabled).toBe(true)
    expect(restored.drift).toBe(true)
    // 恢复后回到备份时状态（ProxyEnable=0）
    expect(fake.read().raw.ProxyEnable).toBe('0')
    const statusAfter = await dispatch<SystemProxyStatus>(ctx.registry, 'system_proxy_get')
    expect(statusAfter.record.enabled).toBe(false)
    expect(statusAfter.record.has_backup).toBe(false)
  })

  it('无备份时 restore → SYSTEM_PROXY_BACKUP_MISSING', async () => {
    await expect(dispatch(ctx.registry, 'system_proxy_restore', {})).rejects.toMatchObject({
      name: 'SYSTEM_PROXY_BACKUP_MISSING'
    })
  })

  it('禁用状态下重新备份更新 taken_at', async () => {
    const result = await dispatch<{ taken_at: string; snapshot: { summary: string } }>(
      ctx.registry,
      'system_proxy_backup'
    )
    expect(result.taken_at).toBeTruthy()
    const after = await dispatch<SystemProxyStatus>(ctx.registry, 'system_proxy_get')
    expect(after.record.backup_taken_at).toBe(result.taken_at)
    // 清理备份，避免污染后续用例
    ctx.db
      .prepare('UPDATE system_proxy_settings SET backup_json = NULL WHERE id = ?')
      .run('system')
  })
})

describe('异常退出恢复检测（enable_session_id）', () => {
  it('启用后模拟换会话（清空 session）→ recovery_required=true', async () => {
    // 重置 Fake 平台到干净的未代理状态
    fake.proxyEnabled = null
    fake.externalDrift = null
    fake.pacUrl = null
    ctx.db
      .prepare(
        'UPDATE system_proxy_settings SET enabled = 0, backup_json = NULL, written_json = NULL, enable_session_id = NULL WHERE id = ?'
      )
      .run('system')
    ctx.db.prepare('UPDATE proxy_routes SET proxy_id = NULL WHERE instance_id = ?').run('system')
    await dispatch(ctx.registry, 'system_proxy_enable', { proxy_id: httpProxyId })
    ctx.db
      .prepare('UPDATE system_proxy_settings SET enable_session_id = ? WHERE id = ?')
      .run('previous-session', 'system')
    const status = await dispatch<SystemProxyStatus>(ctx.registry, 'system_proxy_get')
    expect(status.recovery_required).toBe(true)
    expect(status.recovery_message).toContain('恢复')

    // 恢复后清理
    await dispatch(ctx.registry, 'system_proxy_restore', { force: true })
    const clean = await dispatch<SystemProxyStatus>(ctx.registry, 'system_proxy_get')
    expect(clean.recovery_required).toBe(false)
  })

  it('restoreSystemProxyOnExit：正常退出自动恢复并清理启用态', async () => {
    await dispatch(ctx.registry, 'system_proxy_enable', { proxy_id: socksProxyId })
    expect(fake.read().raw.ProxyEnable).toBe('1')
    restoreSystemProxyOnExit(ctx.state)
    expect(fake.read().raw.ProxyEnable).toBe('0')
    const row = ctx.db
      .prepare('SELECT enabled, backup_json FROM system_proxy_settings WHERE id = ?')
      .get('system') as unknown as { enabled: number; backup_json: string | null }
    expect(row.enabled).toBe(0)
    expect(row.backup_json).toBeNull()
  })

  it('restoreSystemProxyOnExit：备份缺失时不抛错、不破坏状态', async () => {
    ctx.db
      .prepare('UPDATE system_proxy_settings SET enabled = 1, backup_json = NULL WHERE id = ?')
      .run('system')
    expect(() => restoreSystemProxyOnExit(ctx.state)).not.toThrow()
    const row = ctx.db
      .prepare('SELECT enabled FROM system_proxy_settings WHERE id = ?')
      .get('system') as unknown as { enabled: number }
    expect(row.enabled).toBe(1)
    ctx.db.prepare('UPDATE system_proxy_settings SET enabled = 0 WHERE id = ?').run('system')
  })
})

/* ------------------------------------------------------------------ */
/* Windows 真实注册表（临时键，不碰用户真实设置）                        */
/* ------------------------------------------------------------------ */

describe.skipIf(process.platform !== 'win32')('WindowsSystemProxyPlatform（真实 reg.exe）', () => {
  let regAvailable = false
  try {
    execFileSync('reg', ['query', 'HKCU\\Environment'], { windowsHide: true, timeout: 10_000 })
    regAvailable = true
  } catch {
    // reg.exe 被安全策略拦截（EPERM）或不可用时跳过真实注册表用例
    regAvailable = false
  }

  it.skipIf(!regAvailable)('read → write → read → restore 往返核验', () => {
    const key = `HKCU\\Software\\ProxyManagerTest_${randomUUID().slice(0, 8)}`
    const platform = new WindowsSystemProxyPlatform({ registryKey: key })
    try {
      const before = platform.read()
      expect(before.raw.ProxyEnable).toBeNull() // 临时键不存在 → 值全空

      platform.write({ protocol: 'http', host: '198.51.100.7', port: 3128, bypass: ['<local>', '10.*'] })
      const written = platform.read()
      expect(written.raw.ProxyEnable).toBe('1')
      expect(written.raw.ProxyServer).toBe('198.51.100.7:3128')
      expect(written.raw.ProxyOverride).toBe('<local>;10.*')
      expect(written.raw.AutoConfigURL).toBeNull()

      // 修改一个值再恢复，验证 restore 只写回快照字段
      platform.write({ protocol: 'socks5', host: '198.51.100.8', port: 1080, bypass: DEFAULT_BYPASS })
      expect(platform.read().raw.ProxyServer).toBe('socks=198.51.100.8:1080')

    platform.restore(before)
    const after = platform.read()
    expect(after.raw.ProxyEnable).toBe('0')
    expect(after.raw.ProxyServer).toBeNull()
    expect(after.raw.ProxyOverride).toBeNull()    } finally {
      try {
        execFileSync('reg', ['delete', key, '/f'], { windowsHide: true, timeout: 10_000 })
      } catch {
        /* 键可能已不存在 */
      }
    }
  })

  it.skipIf(!regAvailable)('PAC 存在时启用会移除 AutoConfigURL，恢复时写回', () => {
    const key = `HKCU\\Software\\ProxyManagerTest_${randomUUID().slice(0, 8)}`
    const platform = new WindowsSystemProxyPlatform({ registryKey: key })
    try {
      // 预置 PAC
      execFileSync(
        'reg',
        ['add', key, '/v', 'AutoConfigURL', '/t', 'REG_SZ', '/d', 'http://pac.example/wpad.dat', '/f'],
        { windowsHide: true, timeout: 10_000 }
      )
      const before = platform.read()
      expect(before.raw.AutoConfigURL).toBe('http://pac.example/wpad.dat')

      platform.write({ protocol: 'http', host: '198.51.100.9', port: 8080, bypass: ['localhost'] })
      const written = platform.read()
      expect(written.raw.AutoConfigURL).toBeNull()
      expect(written.raw.ProxyEnable).toBe('1')

      platform.restore(before)
      expect(platform.read().raw.AutoConfigURL).toBe('http://pac.example/wpad.dat')
    } finally {
      try {
        execFileSync('reg', ['delete', key, '/f'], { windowsHide: true, timeout: 10_000 })
      } catch {
        /* 清理临时键 */
      }
    }
  })

  it('formatWindowsProxyServer：http 直填、socks 加前缀', () => {
    expect(formatWindowsProxyServer('http', '1.2.3.4', 8080)).toBe('1.2.3.4:8080')
    expect(formatWindowsProxyServer('socks5', '1.2.3.4', 1080)).toBe('socks=1.2.3.4:1080')
    expect(formatWindowsProxyServer('socks4', '1.2.3.4', 1080)).toBe('socks=1.2.3.4:1080')
  })
})

/* ------------------------------------------------------------------ */
/* Windows 单进程批处理（优化：避免每个字段起一个 PowerShell 子进程）     */
/* ------------------------------------------------------------------ */

describe('WindowsSystemProxyPlatform（单进程批处理）', () => {
  it('reg.exe 可用时：read 一次 reg query 取全键，不按字段拆 4 次', () => {
    const calls: string[][] = []
    const platform = new WindowsSystemProxyPlatform({
      registryKey: 'HKCU\\Software\\ProxyManagerTest_Batch',
      runner: (cmd) => {
        calls.push(cmd)
        return [
          'HKEY_CURRENT_USER\\Software\\ProxyManagerTest_Batch',
          '    ProxyEnable    REG_DWORD    0x1',
          '    ProxyServer    REG_SZ    127.0.0.1:7890',
          '    ProxyOverride    REG_SZ    <local>;10.*',
          ''
        ].join('\r\n')
      }
    })
    const snap = platform.read()
    expect(calls).toHaveLength(1)
    expect(calls[0].slice(0, 3)).toEqual(['reg', 'query', 'HKCU\\Software\\ProxyManagerTest_Batch'])
    expect(snap.raw).toEqual({
      ProxyEnable: '1',
      ProxyServer: '127.0.0.1:7890',
      ProxyOverride: '<local>;10.*',
      AutoConfigURL: null
    })
    expect(snap.summary).toContain('服务器 127.0.0.1:7890')
  })

  it('reg.exe EPERM 降级 PS：read / writeAndRead / restoreAndRead 各只起 1 个 PowerShell 进程', () => {
    const calls: string[][] = []
    const raw = {
      ProxyEnable: '1',
      ProxyServer: '127.0.0.1:7890',
      ProxyOverride: '<local>;10.*',
      AutoConfigURL: null
    }
    const platform = new WindowsSystemProxyPlatform({
      registryKey: 'HKCU\\Software\\ProxyManagerTest_PsBatch',
      runner: (cmd) => {
        calls.push(cmd)
        if (cmd[0] === 'reg') {
          const error: NodeJS.ErrnoException = new Error('EPERM: operation not permitted')
          error.code = 'EPERM'
          throw error
        }
        return JSON.stringify(raw)
      }
    })

    // 1) read：EPERM 探测 + 批量读，共 1 个 PS 进程
    const snap = platform.read()
    expect(snap.raw).toEqual(raw)
    expect(calls.filter((c) => c[0] === 'powershell.exe')).toHaveLength(1)
    expect(calls[1][4]).toContain('ConvertTo-Json -Compress')

    // 2) writeAndRead：写 4 字段 + WinINET 广播 + 回读同进程
    calls.length = 0
    const written = platform.writeAndRead({
      protocol: 'http',
      host: '198.51.100.7',
      port: 3128,
      bypass: ['<local>', '10.*']
    })
    expect(written).toEqual(raw)
    expect(calls).toHaveLength(1)
    expect(calls[0][0]).toBe('powershell.exe')
    const body = calls[0][4]
    expect(body).toContain("New-ItemProperty -LiteralPath $p -Name 'ProxyServer'")
    expect(body).toContain("New-ItemProperty -LiteralPath $p -Name 'ProxyOverride'")
    expect(body).toContain("Remove-ItemProperty -LiteralPath $p -Name 'AutoConfigURL'")
    expect(body).toContain('InternetSetOption([IntPtr]::Zero, 39')
    expect(body).toContain('ConvertTo-Json -Compress')

    // 3) restoreAndRead：写回快照 + 广播 + 回读同进程
    calls.length = 0
    const restored = platform.restoreAndRead({
      platform: 'windows',
      service_id: 'HKCU\\Software\\ProxyManagerTest_PsBatch',
      raw: { ...raw, ProxyEnable: '0', ProxyServer: null },
      summary: ''
    })
    expect(restored).toEqual(raw)
    expect(calls).toHaveLength(1)
    expect(calls[0][0]).toBe('powershell.exe')
    expect(calls[0][4]).toContain("Remove-ItemProperty -LiteralPath $p -Name 'ProxyServer'")
    expect(calls[0][4]).toContain('InternetSetOption([IntPtr]::Zero, 39')
  })
})

/* ------------------------------------------------------------------ */
/* macOS / Linux 解析器（Fake runner）                                  */
/* ------------------------------------------------------------------ */

describe('MacOsSystemProxyPlatform（Fake runner）', () => {
  it('listServices 跳过说明行与禁用服务星号', () => {
    let calls = 0
    const platform = new MacOsSystemProxyPlatform((cmd) => {
      if (cmd[1] === '-listallnetworkservices') {
        calls += 1
        return 'An asterisk (*) denotes that a network service is disabled.\nWi-Fi\n*Thunderbolt Bridge\nEthernet'
      }
      return ''
    })
    expect(platform.listServices()).toEqual(['Wi-Fi', 'Thunderbolt Bridge', 'Ethernet'])
    expect(calls).toBe(1)
  })

  it('read 快照覆盖 web/secureweb/socks/pac；restore 写回原状态', () => {
    const commands: string[][] = []
    const platform = new MacOsSystemProxyPlatform((cmd) => {
      commands.push(cmd)
      const flag = cmd[1]
      if (flag === '-listallnetworkservices') return 'Wi-Fi\n'
      if (flag === '-getwebproxy') return 'Enabled: No\nServer: \nPort: 0\n'
      if (flag === '-getsecurewebproxy') return 'Enabled: Yes\nServer: 10.0.0.5\nPort: 8443\n'
      if (flag === '-getsocksfirewallproxy') return 'Enabled: No\nServer: \nPort: 0\n'
      if (flag === '-getautoproxyurl') return 'URL: http://pac.local/proxy.pac\nEnabled: No\n'
      return ''
    })
    const snapshot = platform.read()
    expect(snapshot.platform).toBe('macos')
    expect(snapshot.raw['Wi-Fi|secureweb']).toBe('1|10.0.0.5|8443')
    expect(snapshot.raw['Wi-Fi|pac']).toBe('0|http://pac.local/proxy.pac')

    platform.restore(snapshot)
    // 原状态：secureweb 启用（10.0.0.5:8443）→ 恢复应写回启用值
    const secure = commands.find(
      (cmd) => cmd[1] === '-setsecurewebproxy' && cmd[2] === 'Wi-Fi' && cmd[3] === '10.0.0.5'
    )
    expect(secure).toBeTruthy()
    expect(secure?.[4]).toBe('8443')
    // web 原本禁用 → 恢复写 off
    expect(commands.some((cmd) => cmd[1] === '-setwebproxy' && cmd[2] === 'Wi-Fi' && cmd[3] === 'off')).toBe(true)
    const pac = commands.find((cmd) => cmd[1] === '-setautoproxyurl')
    expect(pac?.[3]).toBe('http://pac.local/proxy.pac')
  })

  it('write 按 http/socks 选择正确的 set 命令', () => {
    const commands: string[][] = []
    const platform = new MacOsSystemProxyPlatform((cmd) => {
      commands.push(cmd)
      if (cmd[1] === '-listallnetworkservices') return 'Wi-Fi\n'
      return ''
    })
    platform.write({ protocol: 'http', host: '10.0.0.1', port: 8888, bypass: [] })
    expect(commands.some((cmd) => cmd[1] === '-setwebproxy' && cmd[2] === 'Wi-Fi')).toBe(true)
    expect(commands.some((cmd) => cmd[1] === '-setsecurewebproxy' && cmd[2] === 'Wi-Fi')).toBe(true)
    expect(commands.some((cmd) => cmd[1] === '-setautoproxystate' && cmd[3] === 'off')).toBe(true)

    commands.length = 0
    platform.write({ protocol: 'socks5', host: '10.0.0.1', port: 1080, bypass: [] })
    expect(commands.some((cmd) => cmd[1] === '-setsocksfirewallproxy')).toBe(true)
    expect(commands.some((cmd) => cmd[1] === '-setwebproxy')).toBe(false)
  })
})

describe('GnomeSystemProxyPlatform（Fake runner）', () => {
  const env = process.env.XDG_CURRENT_DESKTOP
  const originalPlatform = process.platform

  /** gsettings Fake runner：schema=cmd[2]、key=cmd[3]；get 返回值、set 写回状态。 */
  function makeGnomeRunner(state: Map<string, string>) {
    return (cmd: string[]): string => {
      const verb = cmd[1]
      const schema = cmd[2]
      const key = cmd[3]
      const mapKey =
        schema === 'org.gnome.system.proxy' ? key : `${schema.replace('org.gnome.system.proxy.', '')} ${key}`
      if (verb === 'set') {
        state.set(mapKey, cmd[4])
        return ''
      }
      return state.get(mapKey) ?? ''
    }
  }

  function stubPlatform(value: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value, configurable: true })
  }

  function stubDesktop(desktop: string): void {
    process.env.XDG_CURRENT_DESKTOP = desktop
  }

  afterAll(() => {
    stubPlatform(originalPlatform)
    process.env.XDG_CURRENT_DESKTOP = env
  })

  it('isSupported 只认 GNOME 家族桌面', () => {
    stubPlatform('linux')
    const state = new Map<string, string>([['mode', "'none'"]])
    stubDesktop('GNOME')
    const gnome = new GnomeSystemProxyPlatform(makeGnomeRunner(state))
    expect(gnome.isSupported()).toBe(true)

    stubDesktop('KDE')
    const kde = new GnomeSystemProxyPlatform(makeGnomeRunner(state))
    expect(kde.isSupported()).toBe(false)
    expect(kde.unsupportedReason()).toContain('仅支持 GNOME 家族')
    stubPlatform(originalPlatform)
  })

  it('read 快照与 restore 写回（含 mode 与子 schema）', () => {
    stubPlatform('linux')
    const state = new Map<string, string>([
      ['mode', "'manual'"],
      ['http host', "'10.0.0.2'"],
      ['http port', '8888'],
      ['https host', "''"],
      ['https port', '0'],
      ['socks host', "''"],
      ['socks port', '0'],
      ['ignore-hosts', "['localhost', '127.0.0.0/8']"]
    ])
    const platform = new GnomeSystemProxyPlatform(makeGnomeRunner(state))
    const snapshot = platform.read()
    expect(snapshot.raw.mode).toBe("'manual'")
    expect(snapshot.raw['http host']).toBe("'10.0.0.2'")

    state.set('mode', "'none'")
    state.set('http host', "''")
    platform.restore(snapshot)
    expect(state.get('mode')).toBe("'manual'")
    expect(state.get('http host')).toBe("'10.0.0.2'")
    stubPlatform(originalPlatform)
  })

  it('write 设置 manual 模式与对应子 schema', () => {
    const commands: string[][] = []
    const platform = new GnomeSystemProxyPlatform((cmd) => {
      commands.push(cmd)
      return ''
    })
    platform.write({ protocol: 'socks5', host: '10.0.0.3', port: 1080, bypass: ['localhost'] })
    const get = (schema: string, key: string): string[] | undefined =>
      commands.find((cmd) => cmd[2] === schema && cmd[3] === key)
    expect(get('org.gnome.system.proxy', 'mode')?.[4]).toBe("'manual'")
    expect(get('org.gnome.system.proxy.socks', 'host')?.[4]).toBe("'10.0.0.3'")
    expect(get('org.gnome.system.proxy.socks', 'port')?.[4]).toBe('1080')
    expect(get('org.gnome.system.proxy', 'ignore-hosts')?.[4]).toBe("['localhost']")
    expect(get('org.gnome.system.proxy.http', 'host')).toBeUndefined()
  })
})
