/**
 * 凭据密钥库抽象（规格 §8.3 / TASK 02）。
 *
 * 硬性约束：
 * - 代理密码不得明文写入 SQLite，SQLite 仅存 credential_ref。
 * - Windows 使用 DPAPI（CurrentUser 作用域，PowerShell ProtectedData）。
 * - macOS 使用 Keychain（security CLI），Linux 使用 Secret Service（secret-tool CLI）。
 * - 日志、错误信息、导出文件不得包含密码。
 *
 * DPAPI 实现细节：vault 文件（JSON，ref → base64 DPAPI blob）存放在
 * userData/vault/ 下，逐条加密；解密结果按 ref 缓存在进程内存，
 * 避免/每次连接都启动 PowerShell 子进程。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AppError, ErrorCode } from '../shared/errors'
import type { Logger } from '../logging/setup'

export interface CredentialSecret {
  username: string
  password: string
}

export interface CredentialStore {
  /** 写入或覆盖一条凭据，返回 credential_ref。 */
  set(secret: CredentialSecret, ref?: string): string
  /** 读取凭据；引用不存在返回 null。 */
  get(ref: string): CredentialSecret | null
  /** 删除凭据；不存在时静默成功。 */
  delete(ref: string): void
  /** 引用是否存在。 */
  has(ref: string): boolean
}

const CRED_PREFIX = 'cred:'

export function newCredentialRef(): string {
  return `${CRED_PREFIX}${randomUUID()}`
}

export function isCredentialRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(CRED_PREFIX)
}

/* ------------------------------------------------------------------ */
/* 测试 / 降级用：进程内存实现                                          */
/* ------------------------------------------------------------------ */

export class InMemoryCredentialStore implements CredentialStore {
  private readonly map = new Map<string, CredentialSecret>()

  set(secret: CredentialSecret, ref?: string): string {
    const key = ref ?? newCredentialRef()
    this.map.set(key, { ...secret })
    return key
  }

  get(ref: string): CredentialSecret | null {
    const found = this.map.get(ref)
    return found ? { ...found } : null
  }

  delete(ref: string): void {
    this.map.delete(ref)
  }

  has(ref: string): boolean {
    return this.map.has(ref)
  }
}

/* ------------------------------------------------------------------ */
/* Windows：DPAPI vault 文件                                            */
/* ------------------------------------------------------------------ */

const PS_ENCRYPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$in = [Console]::In.ReadToEnd()',
  '[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect(',
  "  [Text.Encoding]::UTF8.GetBytes($in), $null,",
  "  [System.Security.Cryptography.DataProtectionScope]::CurrentUser))"
].join('\n')

const PS_DECRYPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$in = [Console]::In.ReadToEnd()',
  '$bytes = [Convert]::FromBase64String($in.Trim())',
  '[Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect(',
  '  $bytes, $null,',
  "  [System.Security.Cryptography.DataProtectionScope]::CurrentUser))"
].join('\n')

function dpapiProtect(plaintext: string): string {
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', PS_ENCRYPT],
    { input: plaintext, encoding: 'utf8', timeout: 20000, windowsHide: true }
  )
  if (result.error || result.status !== 0) {
    throw new AppError(ErrorCode.CREDENTIAL_STORE_ERROR, 'DPAPI encrypt failed')
  }
  return (result.stdout as string).trim()
}

function dpapiUnprotect(base64: string): string {
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', PS_DECRYPT],
    { input: base64, encoding: 'utf8', timeout: 20000, windowsHide: true }
  )
  if (result.error || result.status !== 0) {
    throw new AppError(ErrorCode.CREDENTIAL_STORE_ERROR, 'DPAPI decrypt failed')
  }
  return (result.stdout as string).trim()
}

interface VaultFile {
  version: 1
  entries: Record<string, string> // ref → base64 DPAPI blob
}

export class DpapiCredentialStore implements CredentialStore {
  private readonly vaultPath: string
  private readonly cache = new Map<string, CredentialSecret>()
  private vault: VaultFile

  constructor(dataDir: string, private readonly logger?: Logger) {
    const dir = join(dataDir, 'vault')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    this.vaultPath = join(dir, 'credentials.vault.json')
    this.vault = this.loadVault()
  }

  private loadVault(): VaultFile {
    if (!existsSync(this.vaultPath)) return { version: 1, entries: {} }
    try {
      const raw = JSON.parse(readFileSync(this.vaultPath, 'utf8')) as VaultFile
      if (raw && raw.version === 1 && typeof raw.entries === 'object') return raw
    } catch {
      this.logger?.warn?.({ module: 'credentials', event: 'vault_corrupt_reset' })
    }
    return { version: 1, entries: {} }
  }

  private saveVault(): void {
    const tmp = `${this.vaultPath}.tmp`
    // 原子写入：先写临时文件再改名，避免进程崩溃留下半截 vault
    writeFileSync(tmp, JSON.stringify(this.vault), 'utf8')
    renameSync(tmp, this.vaultPath)
  }

  set(secret: CredentialSecret, ref?: string): string {
    const key = ref ?? newCredentialRef()
    const blob = dpapiProtect(JSON.stringify(secret))
    this.vault.entries[key] = blob
    this.saveVault()
    this.cache.set(key, { ...secret })
    return key
  }

  get(ref: string): CredentialSecret | null {
    const cached = this.cache.get(ref)
    if (cached) return { ...cached }
    const blob = this.vault.entries[ref]
    if (!blob) return null
    try {
      const parsed = JSON.parse(dpapiUnprotect(blob)) as CredentialSecret
      this.cache.set(ref, parsed)
      return { ...parsed }
    } catch (error) {
      // 解密失败（例如换用户/换机器）不把原始错误（可能含内容）透传
      this.logger?.error({ module: 'credentials', event: 'decrypt_failed', ref }, error)
      throw new AppError(ErrorCode.CREDENTIAL_STORE_ERROR, 'credential decrypt failed', { ref })
    }
  }

  delete(ref: string): void {
    if (!(ref in this.vault.entries)) return
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete this.vault.entries[ref]
    this.saveVault()
    this.cache.delete(ref)
  }

  has(ref: string): boolean {
    return ref in this.vault.entries
  }
}

/* ------------------------------------------------------------------ */
/* macOS：Keychain（security CLI）                                      */
/* ------------------------------------------------------------------ */

export class MacosKeychainStore implements CredentialStore {
  private readonly serviceName = 'proxy-manager.credentials'
  private readonly cache = new Map<string, CredentialSecret>()

  constructor(private readonly logger?: Logger) {}

  private run(args: string[], input?: string): { status: number; stdout: string } {
    const result = spawnSync('security', args, {
      input,
      encoding: 'utf8',
      timeout: 10000
    })
    return { status: result.status ?? -1, stdout: (result.stdout as string) ?? '' }
  }

  set(secret: CredentialSecret, ref?: string): string {
    const key = ref ?? newCredentialRef()
    // 覆盖写：先尝试删除旧条目（不存在会返回非 0，忽略）
    this.run(['delete-generic-password', '-s', key, '-a', this.serviceName])
    const { status } = this.run(
      // -w 不带值时从 stdin 读取，避免密码出现在进程命令行
      ['add-generic-password', '-s', key, '-a', this.serviceName, '-w'],
      JSON.stringify(secret)
    )
    if (status !== 0) {
      throw new AppError(ErrorCode.CREDENTIAL_STORE_ERROR, 'keychain write failed', { ref: key })
    }
    this.cache.set(key, { ...secret })
    return key
  }

  get(ref: string): CredentialSecret | null {
    const cached = this.cache.get(ref)
    if (cached) return { ...cached }
    const { status, stdout } = this.run(['find-generic-password', '-s', ref, '-a', this.serviceName, '-w'])
    if (status !== 0) return null
    try {
      const parsed = JSON.parse(stdout.trim()) as CredentialSecret
      this.cache.set(ref, parsed)
      return { ...parsed }
    } catch (error) {
      this.logger?.error({ module: 'credentials', event: 'keychain_read_failed', ref }, error)
      return null
    }
  }

  delete(ref: string): void {
    this.run(['delete-generic-password', '-s', ref, '-a', this.serviceName])
    this.cache.delete(ref)
  }

  has(ref: string): boolean {
    return this.cache.has(ref) || this.run(['find-generic-password', '-s', ref, '-a', this.serviceName]).status === 0
  }
}

/* ------------------------------------------------------------------ */
/* Linux：Secret Service（secret-tool CLI，依赖 libsecret）              */
/* ------------------------------------------------------------------ */

export class LinuxSecretServiceStore implements CredentialStore {
  private readonly attributes = ['application', 'proxy-manager', 'schema', 'org.gnome.keyring.NetworkPassword']
  private readonly cache = new Map<string, CredentialSecret>()

  constructor(private readonly logger?: Logger) {}

  private run(args: string[], input?: string): { status: number; stdout: string } {
    const result = spawnSync('secret-tool', args, {
      input,
      encoding: 'utf8',
      timeout: 10000
    })
    return { status: result.status ?? -1, stdout: (result.stdout as string) ?? '' }
  }

  set(secret: CredentialSecret, ref?: string): string {
    const key = ref ?? newCredentialRef()
    const { status } = this.run(
      ['store', '--label=proxy-manager', ...this.attributes, 'ref', key],
      JSON.stringify(secret)
    )
    if (status !== 0) {
      throw new AppError(ErrorCode.CREDENTIAL_STORE_ERROR, 'secret-service write failed', { ref: key })
    }
    this.cache.set(key, { ...secret })
    return key
  }

  get(ref: string): CredentialSecret | null {
    const cached = this.cache.get(ref)
    if (cached) return { ...cached }
    const { status, stdout } = this.run(['lookup', ...this.attributes, 'ref', ref])
    if (status !== 0 || stdout.trim().length === 0) return null
    try {
      const parsed = JSON.parse(stdout.trim()) as CredentialSecret
      this.cache.set(ref, parsed)
      return { ...parsed }
    } catch (error) {
      this.logger?.error({ module: 'credentials', event: 'secret_service_read_failed', ref }, error)
      return null
    }
  }

  delete(ref: string): void {
    this.run(['clear', ...this.attributes, 'ref', ref])
    this.cache.delete(ref)
  }

  has(ref: string): boolean {
    return this.cache.has(ref)
  }
}

/* ------------------------------------------------------------------ */

export type CredentialStoreKind = 'dpapi' | 'keychain' | 'secret-service' | 'memory'

/** 按平台选择密钥库实现；memory 仅用于测试。 */
export function createCredentialStore(
  kind: CredentialStoreKind | 'auto',
  dataDir: string,
  logger?: Logger
): CredentialStore {
  const resolved: CredentialStoreKind =
    kind === 'auto'
      ? process.platform === 'win32'
        ? 'dpapi'
        : process.platform === 'darwin'
          ? 'keychain'
          : 'secret-service'
      : kind

  switch (resolved) {
    case 'dpapi':
      return new DpapiCredentialStore(dataDir, logger)
    case 'keychain':
      return new MacosKeychainStore(logger)
    case 'secret-service':
      return new LinuxSecretServiceStore(logger)
    case 'memory':
      return new InMemoryCredentialStore()
  }
}
