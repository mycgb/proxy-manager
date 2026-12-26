/**
 * 轻量 CDP 端到端校验（零依赖，Node 22 内置 WebSocket/fetch）。
 * 需以 PROXY_MANAGER_REMOTE_DEBUG=9222 npm run dev 启动。
 * 验证渲染进程确实渲染了页面，且 IPC 命令返回真实主进程数据。
 */
const port = process.env.PROXY_MANAGER_REMOTE_DEBUG || '9222'

async function getTarget() {
  for (let i = 0; i < 20; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await res.json()
      const page = targets.find(
        (t) => t.type === 'page' && (t.url.includes('5173') || t.url.includes('index.html'))
      )
      if (page) return page
    } catch {
      // 调试端口尚未就绪
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error('CDP page target not found')
}

function evaluate(ws, expression, awaitPromise = false) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 100000)
    const onMessage = (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id !== id) return
      ws.removeEventListener('message', onMessage)
      if (msg.error) reject(new Error(JSON.stringify(msg.error)))
      else resolve(msg.result?.result?.value ?? msg.result)
    }
    ws.addEventListener('message', onMessage)
    ws.send(JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: { expression, returnByValue: true, awaitPromise }
    }))
  })
}

function asJson(value) {
  return typeof value === 'string' ? JSON.parse(value) : value
}

async function main() {
  const target = await getTarget()
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })

  const domExpr = 'JSON.stringify({ title: document.title, url: location.href, api: typeof window.api, keys: Object.keys(window).filter(k => /api|bridge|electron/i.test(k)), text: document.body.innerText.slice(0, 800) })'
  let dom = asJson(await evaluate(ws, domExpr))
  for (let i = 0; i < 10 && (!dom.text || dom.api !== 'object'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    dom = asJson(await evaluate(ws, domExpr))
  }
  const apiResult = asJson(await evaluate(ws, '(async () => JSON.stringify(await window.api.invoke("app_info")))()', true))
  const settings = asJson(await evaluate(ws, '(async () => JSON.stringify(await window.api.invoke("settings_list")))()', true))
  ws.close()

  console.log('[cdp] 页面标题:', dom.title)
  console.log('[cdp] window.api:', dom.api, '| url:', dom.url, '| 相关全局:', dom.keys?.join(',') || '(无)')
  console.log('[cdp] 页面文本片段:\n' + dom.text.split('\n').filter(Boolean).slice(0, 20).map((l) => '   ' + l).join('\n'))
  console.log('[cdp] app_info:', apiResult.ok ? `ok, schema v${apiResult.data.schemaVersion}, ${apiResult.data.commands.length} 命令` : apiResult)
  console.log('[cdp] settings_list:', settings.ok ? `ok, ${settings.data.length} 项` : settings)

  const pass = dom.api === 'object' && dom.text.includes('仪表盘') && apiResult.ok === true && settings.ok === true
  if (!pass) {
    console.error('[cdp] FAIL')
    process.exit(1)
  }
  console.log('[cdp] PASS')
}

main().catch((error) => {
  console.error('[cdp]', error)
  process.exit(1)
})
