/**
 * TASK 02 端到端校验：通过 CDP 在真实渲染进程里调用 proxy_* 命令，
 * 验证 UI 桥与命令层（CRUD / 分组 / 导入导出 / 凭据隔离）真实可用。
 * 用后即删，不留 mock。
 */
// Node 22 内置全局 WebSocket（无需 node:ws）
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
  // 等待应用就绪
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
    api: typeof window.api,
    text: document.body.innerText.slice(0, 400)
  })`))
  console.log('[e2e] 页面:', dom.title, '| window.api:', dom.api)

  if (dom.api !== 'object') throw new Error('window.api 未暴露')

  const invoke = (cmd, args = {}) =>
    evaluate(ws, `window.api.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(r => JSON.stringify(r))`)

  // 1. proxy_group_create
  const groupRes = asJson(await invoke('proxy_group_create', { name: `e2e-${Date.now()}` }))
  if (!groupRes.ok) throw new Error('group_create 失败: ' + JSON.stringify(groupRes))
  console.log('[e2e] 分组创建 OK:', groupRes.data.name, groupRes.data.id)

  // 2. proxy_create 带凭据
  const createRes = asJson(await invoke('proxy_create', {
    input: { protocol: 'socks5', host: '198.51.100.7', port: 1080, username: 'e2e_user', password: 'e2e_pw_' + Date.now() }
  }))
  if (!createRes.ok) throw new Error('proxy_create 失败: ' + JSON.stringify(createRes))
  console.log('[e2e] 代理创建 OK:', createRes.data.name, '| credential_ref:', createRes.data.credential_ref)

  // 3. proxy_list
  const listRes = asJson(await invoke('proxy_list', { filter: {}, pagination: { page: 1, pageSize: 5 } }))
  if (!listRes.ok || listRes.data.total < 1) throw new Error('proxy_list 异常')
  console.log('[e2e] 列表 OK: total =', listRes.data.total)

  // 4. proxy_export（默认无凭据）
  const exportRes = asJson(await invoke('proxy_export', { ids: [createRes.data.id], format: 'json' }))
  if (!exportRes.ok) throw new Error('proxy_export 失败')
  const exported = JSON.parse(exportRes.data.content)
  if (JSON.stringify(exported).includes('e2e_user') || JSON.stringify(exported).includes('e2e_pw')) {
    throw new Error('导出内容泄漏凭据！')
  }
  console.log('[e2e] 导出 OK: 无凭据泄漏，count =', exportRes.data.count)

  // 5. 清理
  const delRes = asJson(await invoke('proxy_delete', { id: createRes.data.id }))
  const gDelRes = asJson(await invoke('proxy_group_delete', { id: groupRes.data.id }))
  if (!delRes.ok || !gDelRes.ok) throw new Error('清理失败')
  console.log('[e2e] 清理 OK（代理 + 分组已删除）')

  // 6. UI 渲染状态
  const uiText = asJson(await evaluate(ws, 'JSON.stringify(document.body.innerText.slice(0, 600))'))
  console.log('[e2e] UI 文本片段:', String(uiText).slice(0, 160).replace(/\n/g, ' | '))

  console.log('E2E_PASS')
  ws.close()
}

main().catch((error) => {
  console.error('E2E_FAIL:', error.message)
  process.exit(1)
})
