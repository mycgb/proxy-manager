/** TASK 08 测试：内容提取（格式识别 / HTML 剥离 / 自定义正则）。 */
import { describe, expect, it } from 'vitest'
import { detectFormat, extractProxies, stripHtml } from '../electron/sources/extract'

describe('detectFormat', () => {
  it('识别 JSON', () => {
    expect(detectFormat('[{"host":"1.1.1.1","port":8080}]')).toBe('json')
    expect(detectFormat('{"proxies":[]}')).toBe('json')
  })

  it('识别 CSV 表头', () => {
    expect(detectFormat('protocol,host,port\nhttp,1.1.1.1,8080')).toBe('csv')
  })

  it('默认 TXT', () => {
    expect(detectFormat('1.2.3.4:8080')).toBe('txt')
    expect(detectFormat('')).toBe('txt')
  })
})

describe('stripHtml', () => {
  it('剥离标签与脚本', () => {
    const html = '<html><body><script>var x=1;</script><table><tr><td>1.2.3.4:8080</td></tr></table></body></html>'
    const text = stripHtml(html)
    expect(text).not.toContain('<')
    expect(text).not.toContain('var x')
    expect(text).toContain('1.2.3.4:8080')
  })
})

describe('extractProxies', () => {
  it('auto：直接解析 txt 列表', () => {
    const result = extractProxies('1.2.3.4:8080\nsocks5://user:pass@5.6.7.8:1080')
    expect(result.entries).toHaveLength(2)
    expect(result.entries[0]).toMatchObject({ host: '1.2.3.4', port: 8080, protocol: 'http' })
    expect(result.entries[1]).toMatchObject({ host: '5.6.7.8', port: 1080, protocol: 'socks5' })
    expect(result.entries[1].password).toBe('pass')
  })

  it('auto：从网页剥离标签后提取', () => {
    const html = '<div><table><tr><td>节点</td></tr><tr><td>3.4.5.6:3128</td></tr></table></div>'
    const result = extractProxies(html, { mode: 'auto' })
    expect(result.entries.length).toBeGreaterThanOrEqual(1)
    expect(result.entries[0]).toMatchObject({ host: '3.4.5.6', port: 3128 })
  })

  it('html_regex：位置组提取', () => {
    const html = '<li>4.5.6.7:9999 socks5</li><li>7.7.7.7:80 http</li>'
    const result = extractProxies(html, {
      mode: 'html_regex',
      pattern: '(\\d+\\.\\d+\\.\\d+\\.\\d+):(\\d+) (socks5|http)'
    })
    expect(result.entries).toHaveLength(2)
    expect(result.entries[0]).toMatchObject({ host: '4.5.6.7', port: 9999, protocol: 'socks5' })
    expect(result.entries[1]).toMatchObject({ protocol: 'http' })
  })

  it('html_regex：命名组提取', () => {
    const html = '<span>1.1.1.1</span><span>8888</span>'
    const result = extractProxies(html, {
      mode: 'html_regex',
      pattern: '<span>(?<host>[\\d.]+)</span><span>(?<port>\\d+)</span>'
    })
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]).toMatchObject({ host: '1.1.1.1', port: 8888 })
  })

  it('html_regex：非法正则返回 issue', () => {
    const result = extractProxies('x', { mode: 'html_regex', pattern: '([unclosed' })
    expect(result.entries).toHaveLength(0)
    expect(result.issues[0].message).toContain('正则无效')
  })
})
