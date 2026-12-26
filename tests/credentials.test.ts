/** TASK 02 测试：凭据密钥库（内存实现 + Windows DPAPI 实现）。 */
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DpapiCredentialStore,
  InMemoryCredentialStore,
  isCredentialRef,
  newCredentialRef
} from '../electron/security/credentials'

const SECRET = { username: 'alice', password: 'dpapi-test-secret-42' }

describe('InMemoryCredentialStore', () => {
  it('set/get/delete/has 往返', () => {
    const store = new InMemoryCredentialStore()
    const ref = store.set(SECRET)
    expect(isCredentialRef(ref)).toBe(true)
    expect(store.has(ref)).toBe(true)
    expect(store.get(ref)).toEqual(SECRET)
    store.delete(ref)
    expect(store.has(ref)).toBe(false)
    expect(store.get(ref)).toBeNull()
  })

  it('get 不存在的引用返回 null；delete 不存在静默成功', () => {
    const store = new InMemoryCredentialStore()
    expect(store.get('cred:nope')).toBeNull()
    expect(() => store.delete('cred:nope')).not.toThrow()
  })

  it('set 覆盖同 ref；get 返回副本（防外泄可变引用）', () => {
    const store = new InMemoryCredentialStore()
    const ref = store.set(SECRET)
    const first = store.get(ref)
    first?.password && (first.password = 'tampered')
    expect(store.get(ref)?.password).toBe(SECRET.password)
    store.set({ username: 'b', password: 'p2' }, ref)
    expect(store.get(ref)).toEqual({ username: 'b', password: 'p2' })
  })
})

describe('DpapiCredentialStore（仅 Windows）', () => {
  it.skipIf(process.platform !== 'win32')(
    '加密往返且 vault 文件无明文',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'pm-vault-'))
      const store = new DpapiCredentialStore(dir)
      const ref = store.set(SECRET)
      expect(isCredentialRef(ref)).toBe(true)

      // vault 文件存在且不含明文密码/用户名
      const vaultPath = join(dir, 'vault', 'credentials.vault.json')
      expect(existsSync(vaultPath)).toBe(true)
      const raw = readFileSync(vaultPath, 'utf8')
      expect(raw).not.toContain(SECRET.password)
      expect(raw).not.toContain(SECRET.username)
      expect(raw).toContain(ref)

      // 解密往返
      expect(store.get(ref)).toEqual(SECRET)

      // 第二个实例（无缓存）也能解密 → vault 持久化有效
      const store2 = new DpapiCredentialStore(dir)
      expect(store2.get(ref)).toEqual(SECRET)

      // 删除后不存在
      store2.delete(ref)
      expect(store2.has(ref)).toBe(false)
    },
    { timeout: 60000 }
  )

  it.skipIf(process.platform !== 'win32')(
    '覆盖同 ref 不产生重复条目',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'pm-vault-'))
      const store = new DpapiCredentialStore(dir)
      const ref = store.set(SECRET)
      store.set({ username: 'x', password: 'y' }, ref)
      const vault = JSON.parse(readFileSync(join(dir, 'vault', 'credentials.vault.json'), 'utf8')) as {
        entries: Record<string, string>
      }
      expect(Object.keys(vault.entries)).toHaveLength(1)
      expect(store.get(ref)).toEqual({ username: 'x', password: 'y' })
    },
    { timeout: 60000 }
  )
})

describe('newCredentialRef', () => {
  it('格式为 cred:<uuid> 且唯一', () => {
    const a = newCredentialRef()
    const b = newCredentialRef()
    expect(a).toMatch(/^cred:[0-9a-f-]{36}$/)
    expect(a).not.toBe(b)
  })
})
