/** TASK 02 测试：导入解析器（TXT / CSV / JSON）。 */
import { describe, expect, it } from 'vitest'
import { parseCsv, parseJson, parseTxt, parseImportContent } from '../electron/proxies/parser'

describe('parser: TXT', () => {
  it('解析 protocol://user:pass@host:port', () => {
    const { entries, issues } = parseTxt('socks5://alice:secret@1.2.3.4:1080')
    expect(issues).toHaveLength(0)
    expect(entries[0]).toMatchObject({
      protocol: 'socks5', host: '1.2.3.4', port: 1080,
      username: 'alice', password: 'secret'
    })
  })

  it('解析裸 host:port:user:pass（默认 http）', () => {
    const { entries } = parseTxt('5.6.7.8:3128:bob:pass2')
    expect(entries[0]).toMatchObject({
      protocol: 'http', host: '5.6.7.8', port: 3128,
      username: 'bob', password: 'pass2'
    })
  })

  it('解析 protocol://host:port 与 host:port', () => {
    const { entries } = parseTxt('https://9.9.9.9:8443\n10.0.0.1:80')
    expect(entries[0]).toMatchObject({ protocol: 'https', host: '9.9.9.9', port: 8443, username: null })
    expect(entries[1]).toMatchObject({ protocol: 'http', host: '10.0.0.1', port: 80 })
  })

  it('跳过注释与空行，报告坏行', () => {
    const { entries, issues } = parseTxt('# 注释\n\n// 斜杠注释\n1.1.1.1:80\nbad-line\nftp://2.2.2.2:21')
    expect(entries).toHaveLength(1)
    expect(issues).toHaveLength(2)
  })

  it('支持 IPv6 方括号', () => {
    const { entries } = parseTxt('socks5://[::1]:1080')
    expect(entries[0]).toMatchObject({ protocol: 'socks5', host: '::1', port: 1080 })
  })

  it('密码中含 @ 只按第一个 @ 拆分', () => {
    const { entries } = parseTxt('http://user:p@ss@3.3.3.3:80')
    expect(entries[0]).toMatchObject({ username: 'user', password: 'p@ss', host: '3.3.3.3' })
  })
})

describe('parser: CSV', () => {
  it('按表头解析（大小写与别名容错）', () => {
    const content = [
      'Scheme,Server,Port,User,Pass,Title,Country',
      'socks5,1.2.3.4,1080,alice,secret,节点A,CN',
      'http,5.6.7.8,3128,,,节点B,US'
    ].join('\n')
    const { entries, issues } = parseCsv(content)
    expect(issues).toHaveLength(0)
    expect(entries[0]).toMatchObject({
      protocol: 'socks5', host: '1.2.3.4', port: 1080,
      username: 'alice', password: 'secret', name: '节点A', country: 'CN'
    })
    expect(entries[1]).toMatchObject({ protocol: 'http', username: null, password: null })
  })

  it('支持双引号内逗号', () => {
    const content = 'protocol,host,port,remark\nhttp,1.2.3.4,80,"含,逗号"'
    const { entries } = parseCsv(content)
    expect(entries[0].remark).toBe('含,逗号')
  })

  it('缺 host/port 列时报表头错误', () => {
    const { entries, issues } = parseCsv('name\nfoo')
    expect(entries).toHaveLength(0)
    expect(issues[0].message).toContain('host')
  })
})

describe('parser: JSON', () => {
  it('解析对象数组', () => {
    const content = JSON.stringify([
      { protocol: 'socks5', host: '1.2.3.4', port: 1080, username: 'a', password: 'b', name: 'N1' },
      { host: '5.6.7.8', port: '3128' }
    ])
    const { entries, issues } = parseJson(content)
    expect(issues).toHaveLength(0)
    expect(entries[0]).toMatchObject({ protocol: 'socks5', port: 1080, username: 'a' })
    expect(entries[1]).toMatchObject({ protocol: 'http', port: 3128 })
  })

  it('单个对象也能解析；非法 JSON 报错', () => {
    expect(parseJson(JSON.stringify({ host: '1.1.1.1', port: 80 })).entries).toHaveLength(1)
    expect(parseJson('not json').issues[0].message).toContain('JSON')
  })

  it('host/port 无效时逐条报告', () => {
    const { entries, issues } = parseJson('[{"host":"1.1.1.1","port":70000}]')
    expect(entries).toHaveLength(0)
    expect(issues).toHaveLength(1)
  })
})

describe('parser: parseImportContent', () => {
  it('按 format 分发', () => {
    expect(parseImportContent('txt', '1.1.1.1:80').entries).toHaveLength(1)
    expect(parseImportContent('json', '[]').entries).toHaveLength(0)
    expect(parseImportContent('csv', 'host,port\n1.1.1.1,80').entries).toHaveLength(1)
  })
})
