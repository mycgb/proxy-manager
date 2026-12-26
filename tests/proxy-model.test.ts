/** TASK 02 测试：代理模型校验。 */
import { describe, expect, it } from 'vitest'
import {
  LIMITS,
  clampString,
  defaultProxyName,
  isValidHost,
  isValidPort,
  normalizeProtocol,
  validateProxyInput,
  type ProxyProtocol
} from '../electron/proxies/model'

describe('proxy model: isValidPort', () => {
  it('接受 1-65535 的整数', () => {
    expect(isValidPort(1)).toBe(true)
    expect(isValidPort(8080)).toBe(true)
    expect(isValidPort(65535)).toBe(true)
  })

  it('拒绝非法端口', () => {
    expect(isValidPort(0)).toBe(false)
    expect(isValidPort(65536)).toBe(false)
    expect(isValidPort(8080.5)).toBe(false)
    expect(isValidPort('8080')).toBe(false)
    expect(isValidPort(NaN)).toBe(false)
  })
})

describe('proxy model: isValidHost', () => {
  it('接受 IPv4 / 域名 / IPv6', () => {
    expect(isValidHost('127.0.0.1')).toBe(true)
    expect(isValidHost('255.255.255.255')).toBe(true)
    expect(isValidHost('proxy.example.com')).toBe(true)
    expect(isValidHost('::1')).toBe(true)
    expect(isValidHost('[::1]')).toBe(true)
    expect(isValidHost('2001:db8::1')).toBe(true)
  })

  it('拒绝非法主机', () => {
    expect(isValidHost('')).toBe(false)
    expect(isValidHost('256.1.1.1')).toBe(false)
    expect(isValidHost('not a host')).toBe(false)
    expect(isValidHost('-bad-.host')).toBe(false)
    expect(isValidHost(123)).toBe(false)
  })
})

describe('proxy model: normalizeProtocol', () => {
  it('大小写与空白容错', () => {
    expect(normalizeProtocol(' SOCKS5 ')).toBe('socks5')
    expect(normalizeProtocol('HTTP')).toBe('http')
    expect(normalizeProtocol('socks4a')).toBe('socks4a')
  })

  it('未知协议返回 null', () => {
    expect(normalizeProtocol('ftp')).toBeNull()
    expect(normalizeProtocol(42)).toBeNull()
  })
})

describe('proxy model: validateProxyInput', () => {
  it('合法输入返回规范化结果', () => {
    const result = validateProxyInput({
      name: '  测试节点  ',
      // 故意传大写形式，验证运行时归一化（类型上按入参宽容处理）
      protocol: 'SOCKS5' as ProxyProtocol,
      host: 'Proxy.Example.COM',
      port: 1080,
      username: ' alice ',
      password: ' secret ',
      country: ' CN '
    })
    expect(result.valid).toBe(true)
    expect(result.normalized?.protocol).toBe('socks5')
    expect(result.normalized?.name).toBe('测试节点')
    expect(result.normalized?.username).toBe('alice')
    expect(result.normalized?.password).toBe('secret')
    expect(result.normalized?.country).toBe('CN')
  })

  it('缺少必填字段报 INVALID_PROXY_CONFIG 类错误集合', () => {
    const result = validateProxyInput({ port: 70000 })
    expect(result.valid).toBe(false)
    expect(result.errors.length).toBeGreaterThanOrEqual(2)
  })

  it('空白字段规范化为 null', () => {
    const result = validateProxyInput({
      protocol: 'http',
      host: '1.2.3.4',
      port: 80,
      name: '   ',
      remark: ''
    })
    expect(result.valid).toBe(true)
    expect(result.normalized?.name).toBeNull()
    expect(result.normalized?.remark).toBeNull()
  })
})

describe('proxy model: 工具函数', () => {
  it('clampString 截断与空白处理', () => {
    expect(clampString('  abc  ', 2)).toBe('ab')
    expect(clampString('', 10)).toBeNull()
    expect(clampString(undefined, 10)).toBeNull()
    expect(clampString(123, 10)).toBe('123')
  })

  it('defaultProxyName 格式', () => {
    expect(defaultProxyName('socks5', '1.2.3.4', 1080)).toBe('socks5://1.2.3.4:1080')
  })

  it('LIMITS 约束存在', () => {
    expect(LIMITS.maxBatch).toBeGreaterThan(0)
  })
})
