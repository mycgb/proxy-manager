/** TASK 08 测试：SSRF 防护（IP 分类与 URL 校验）。 */
import { describe, expect, it } from 'vitest'
import { assertSafeTarget, checkIp, SsrfBlockedError } from '../electron/sources/ssrf'

describe('checkIp（IPv4）', () => {
  it.each([
    ['10.0.0.1', '私网'],
    ['172.16.0.1', '私网'],
    ['172.31.255.255', '私网'],
    ['192.168.1.1', '私网'],
    ['127.0.0.1', '回环'],
    ['0.0.0.0', '本网络'],
    ['169.254.169.254', '元数据'],
    ['100.64.1.1', 'CGNAT'],
    ['224.0.0.1', '组播'],
    ['240.0.0.1', '保留'],
    ['192.0.2.1', '文档'],
    ['198.18.0.1', '基准测试']
  ])('拦截 %s', (ip, label) => {
    const reason = checkIp(ip)
    expect(reason).toBeTruthy()
    expect(reason).toContain(label === '元数据' ? '链路本地' : label === 'CGNAT' ? 'CGNAT' : label)
  })

  it.each([
    ['8.8.8.8'],
    ['1.1.1.1'],
    ['172.32.0.1'],
    ['192.167.255.255'],
    ['169.255.0.1']
  ])('放行公网 %s', (ip) => {
    expect(checkIp(ip)).toBeNull()
  })
})

describe('checkIp（IPv6）', () => {
  it('拦截回环 ::1', () => {
    expect(checkIp('::1')).toContain('回环')
  })

  it('拦截私网 fc00::/7', () => {
    expect(checkIp('fd00::1')).toContain('私网')
  })

  it('拦截链路本地 fe80::/10', () => {
    expect(checkIp('fe80::1')).toContain('链路本地')
  })

  it('拦截组播 ff02::1', () => {
    expect(checkIp('ff02::1')).toContain('组播')
  })

  it('拦截 IPv4-mapped IPv6 中的私网地址', () => {
    expect(checkIp('::ffff:10.0.0.1')).toContain('IPv4-mapped')
    expect(checkIp('::ffff:192.168.1.1')).toContain('IPv4-mapped')
  })

  it('放行 IPv4-mapped 公网地址', () => {
    expect(checkIp('::ffff:8.8.8.8')).toBeNull()
  })
})

describe('assertSafeTarget', () => {
  it('拒绝非 http/https 协议', async () => {
    await expect(assertSafeTarget('ftp://example.com/x')).rejects.toThrow(SsrfBlockedError)
    await expect(assertSafeTarget('file:///etc/passwd')).rejects.toThrow(SsrfBlockedError)
  })

  it('拒绝 localhost 与内部域名（不查 DNS）', async () => {
    await expect(assertSafeTarget('http://localhost/x')).rejects.toThrow('本地主机名')
    await expect(assertSafeTarget('http://api.localhost/x')).rejects.toThrow()
    await expect(assertSafeTarget('http://metadata.google.internal/computeMetadata/v1/')).rejects.toThrow('内部域名')
    await expect(assertSafeTarget('http://svc.internal/x')).rejects.toThrow()
  })

  it('拒绝裸私网 IP（无需 DNS）', async () => {
    await expect(assertSafeTarget('http://127.0.0.1:8080/')).rejects.toThrow('回环')
    await expect(assertSafeTarget('http://169.254.169.254/latest/meta-data/')).rejects.toThrow('链路本地')
    await expect(assertSafeTarget('http://[::1]/x')).rejects.toThrow()
  })

  it('放行公网 IP（DNS 对字面量直接返回）', async () => {
    const target = await assertSafeTarget('http://8.8.8.8/dns-query')
    expect(target.addresses).toEqual(['8.8.8.8'])
    expect(target.port).toBe(80)
  })
})
