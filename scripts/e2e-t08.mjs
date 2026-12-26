/**
 * TASK 08 端到端校验：通过 CDP 在真实渲染进程里调用 source_* 命令，
 * 验证采集来源 CRUD、SSRF 拦截（创建时）、真实抓取 + 历史追踪、文件导入。
 * 用后即删，不留 mock。
 */
const CDP_PORT = process.env.CDP_PORT ?? '9222'
const DEV_URL = process.env.PROXY_MANAGER_DEV_URL ?? 'http://127.0.0.1:5173'

let msgId = 0
const pending = new Map()

function send(ws, method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function connectPage() {
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
  const page = targets.find((t) => t.type === 'page' && t.url.startsWith(DEV_URL))
    ?? targets.find((t) => t.type === 'page')
  if (!page) throw new Error('未找到应用页面 target')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')), { once: true })
  })
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data))
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    }
  })
  return ws
}

async function evaluate(ws, expression) {
  const result = await send(ws, 'Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? 'evaluate failed')
  }
  return result.result.value
}

function asJson(value) {
  if (typeof value !== 'string') return value
  return JSON.parse(value)
}

async function main() {
  for (let i = 0; i < 30; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
      if (targets.some((t) => t.type === 'page')) break
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 500))
  }

  const ws = await connectPage()
  const dom = asJson(await evaluate(ws, `JSON.stringify({
    title: document.title,
    api: typeof window.api
  })`))
  console.log('[e2e] 页面:', dom.title, '| window.api:', dom.api)
  if (dom.api !== 'object') throw new Error('window.api 未暴露')

  const invoke = (cmd, args = {}) =>
    evaluate(ws, `window.api.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(r => JSON.stringify(r))`)

  // 1. 创建时 SSRF 拦截：私网 URL 拒绝
  const blocked = asJson(await invoke('source_create', {
    name: 'e2e-blocked',
    source_type: 'api',
    url: 'http://192.168.1.1/admin'
  }))
  if (blocked.ok || blocked.error?.code !== 'SSRF_BLOCKED') {
    throw new Error('私网 URL 未被拦截: ' + JSON.stringify(blocked))
  }
  console.log('[e2e] 创建时 SSRF 拦截 OK:', blocked.error.message)

  // 2. 创建正常来源（真实公网抓取：npmmirror ping 端点，200 但无可解析代理 → success/partial, found=0）
  const created = asJson(await invoke('source_create', {
    name: `e2e-采集-${Date.now()}`,
    source_type: 'website',
    url: 'https://registry.npmmirror.com/-/ping',
    parser_config: { mode: 'auto' }
  }))
  if (!created.ok) throw new Error('source_create 失败: ' + JSON.stringify(created))
  console.log('[e2e] 来源创建 OK:', created.data.name)

  // 3. 执行采集（真实 HTTPS 抓取）
  const run = asJson(await invoke('source_run', { id: created.data.id }))
  if (!run.ok) throw new Error('source_run 失败: ' + JSON.stringify(run))
  if (run.data.status === 'blocked' || run.data.status === 'failed') {
    throw new Error('抓取异常: ' + run.data.status + ' ' + run.data.error_message)
  }
  console.log('[e2e] 抓取 OK:', run.data.status, '| http:', run.data.http_status, '| final:', run.data.final_url, '|', run.data.duration_ms + 'ms')

  // 4. 历史可追踪
  const history = asJson(await invoke('source_history', { id: created.data.id, pagination: { page: 1, pageSize: 10 } }))
  if (!history.ok || history.data.total < 1) throw new Error('采集历史缺失')
  const h0 = history.data.items[0]
  console.log('[e2e] 历史 OK:', h0.status, '| bytes:', h0.bytes, '| found:', h0.items_found)

  // 5. 本地文件导入（Node 侧写真实临时文件 → 主进程读取入库）
  const fs = await import('node:fs')
  const path = 'D:/vue/代理刷站/.tmp-e2e-proxies.txt'
  fs.writeFileSync(path, '9.9.9.9:9000\n8.8.8.8:8080\n9.9.9.9:9000\n', 'utf8')
  const importRes = asJson(await invoke('source_import_file', { path, format: 'txt' }))
  if (!importRes.ok) throw new Error('source_import_file 失败: ' + JSON.stringify(importRes))
  if (importRes.data.imported !== 2 || importRes.data.duplicate !== 1) {
    throw new Error('文件导入计数异常: ' + JSON.stringify(importRes.data))
  }
  console.log('[e2e] 文件导入 OK: imported =', importRes.data.imported, '| duplicate =', importRes.data.duplicate)
  fs.unlinkSync(path)

  // 6. 清理：删除来源与导入的代理
  const delRes = asJson(await invoke('source_delete', { id: created.data.id }))
  if (!delRes.ok) throw new Error('清理失败')
  const list = asJson(await invoke('proxy_list', { filter: {} }))
  const e2eProxies = list.data.items.filter((p) => p.host === '9.9.9.9' || p.host === '8.8.8.8')
  for (const proxy of e2eProxies) {
    await invoke('proxy_delete', { id: proxy.id })
  }
  console.log('[e2e] 清理 OK（来源 + 导入代理已删除）')

  console.log('E2E_PASS')
  ws.close()
}

main().catch((error) => {
  console.error('E2E_FAIL:', error.message)
  process.exit(1)
})
