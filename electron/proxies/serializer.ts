/**
 * 代理导出序列化（规格 §9.1 proxy_export / §8.3 凭据管理 / TASK 02）。
 *
 * 安全约束（规格 §8.3）：导出文件不得包含密码。
 * include_credentials=true 时仅包含用户名，密码永不导出。
 * 默认（false）不包含任何凭据字段。
 */
import type { ProxyRecord } from './model'
import type { ImportFormat } from './parser'

export interface ExportOptions {
  includeCredentials?: boolean
}

/**
 * 导出记录：ProxyRecord + 可选 username。
 * username 由命令层在 include_credentials=true 时从密钥库解出后合并；
 * 密码永远不出现在导出结果中（规格 §8.3）。
 */
export type ExportRecord = ProxyRecord & { username?: string | null }

function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

export interface ExportResult {
  content: string
  mime: string
  ext: string
}

export function serializeProxies(
  records: ExportRecord[],
  format: ImportFormat,
  options: ExportOptions = {}
): ExportResult {
  const includeUsername = options.includeCredentials === true

  switch (format) {
    case 'txt':
      // TXT 不携带任何凭据（最常用的机场格式不含认证信息）
      return {
        content: records.map((r) => `${r.protocol}://${r.host}:${r.port}`).join('\n'),
        mime: 'text/plain;charset=utf-8',
        ext: 'txt'
      }

    case 'csv': {
      const header = includeUsername
        ? 'protocol,host,port,username,name,country,region,remark'
        : 'protocol,host,port,name,country,region,remark'
      const lines = [header]
      for (const r of records) {
        const base = [
          r.protocol,
          r.host,
          String(r.port),
          ...(includeUsername ? [r.username ?? ''] : []),
          r.name ?? '',
          r.country ?? '',
          r.region ?? '',
          r.remark ?? ''
        ].map(csvEscape)
        lines.push(base.join(','))
      }
      return {
        content: `${lines.join('\n')}\n`,
        mime: 'text/csv;charset=utf-8',
        ext: 'csv'
      }
    }

    case 'json': {
      const body = records.map((r) => ({
        name: r.name,
        protocol: r.protocol,
        host: r.host,
        port: r.port,
        ...(includeUsername && r.username ? { username: r.username } : {}),
        country: r.country,
        region: r.region,
        group_id: r.group_id,
        remark: r.remark,
        status: r.status,
        latency_ms: r.latency_ms,
        exit_ip: r.exit_ip
      }))
      return {
        content: JSON.stringify(body, null, 2),
        mime: 'application/json;charset=utf-8',
        ext: 'json'
      }
    }
  }
}

/** 导出文件名：proxies-<日期>-<随机>.<ext> */
export function exportFileName(ext: string): string {
  const date = new Date().toISOString().slice(0, 10)
  const rand = Math.random().toString(36).slice(2, 8)
  return `proxies-${date}-${rand}.${ext}`
}
