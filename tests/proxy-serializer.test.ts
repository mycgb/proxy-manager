/** TASK 02 测试：导出序列化（凭据永不泄露密码）。 */
import { describe, expect, it } from 'vitest'
import { serializeProxies, exportFileName, type ExportRecord } from '../electron/proxies/serializer'

function makeRecord(overrides: Partial<ExportRecord> = {}): ExportRecord {
  return {
    id: 'p1',
    name: '节点A',
    protocol: 'socks5',
    host: '1.2.3.4',
    port: 1080,
    credential_ref: 'cred:x',
    country: 'CN',
    region: '上海',
    status: 'alive',
    latency_ms: 120,
    exit_ip: '5.6.7.8',
    source_id: null,
    group_id: null,
    remark: '备注',
    created_at: '2026-12-20T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:00.000Z',
    last_checked_at: null,
    username: 'alice',
    ...overrides
  }
}

const SECRET = 'super-secret-password'

describe('serializer: 默认不含任何凭据', () => {
  it('TXT 只有 protocol://host:port', () => {
    const result = serializeProxies([makeRecord()], 'txt', { includeCredentials: false })
    expect(result.content).toBe('socks5://1.2.3.4:1080')
    expect(result.content).not.toContain('alice')
    expect(result.mime).toContain('text/plain')
  })

  it('CSV 无 username 列，JSON 无 username 字段', () => {
    const csv = serializeProxies([makeRecord()], 'csv', {})
    expect(csv.content.split('\n')[0]).toBe('protocol,host,port,name,country,region,remark')
    expect(csv.content).not.toContain('alice')
    expect(csv.content).not.toContain(SECRET)

    const json = serializeProxies([makeRecord()], 'json', {})
    const parsed = JSON.parse(json.content) as Array<Record<string, unknown>>
    expect(parsed[0].username).toBeUndefined()
    expect(JSON.stringify(parsed)).not.toContain('credential_ref')
    expect(JSON.stringify(parsed)).not.toContain(SECRET)
  })
})

describe('serializer: include_credentials 只含用户名，永不包含密码', () => {
  it('CSV 含 username 列', () => {
    const csv = serializeProxies([makeRecord()], 'csv', { includeCredentials: true })
    expect(csv.content.split('\n')[0]).toBe('protocol,host,port,username,name,country,region,remark')
    expect(csv.content).toContain('alice')
    expect(csv.content).not.toContain(SECRET)
  })

  it('JSON 含 username 字段', () => {
    const json = serializeProxies([makeRecord()], 'json', { includeCredentials: true })
    const parsed = JSON.parse(json.content) as Array<Record<string, unknown>>
    expect(parsed[0].username).toBe('alice')
    expect(JSON.stringify(parsed)).not.toContain(SECRET)
  })
})

describe('serializer: 其他', () => {
  it('CSV 转义逗号与引号', () => {
    const csv = serializeProxies([makeRecord({ remark: '含,逗号"引号"' })], 'csv', {})
    expect(csv.content).toContain('"含,逗号""引号"""')
  })

  it('文件名格式与扩展名', () => {
    expect(exportFileName('json')).toMatch(/^proxies-\d{4}-\d{2}-\d{2}-[a-z0-9]+\.json$/)
    const json = serializeProxies([], 'json', {})
    expect(json.ext).toBe('json')
    expect(json.content).toBe('[]')
  })
})
