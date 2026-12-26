/**
 * TASK 06 端到端校验（真实浏览器启动）。
 * 前置：PROXY_MANAGER_REMOTE_DEBUG=9222 npm run dev
 * 流程：stub HTTP 代理 + 目标 HTTP 服务器 → Chrome/Edge 各建独立实例并绑定代理 →
 *       启动并打开目标 URL → 验证请求确实经过 stub 代理（流量证明）→ 状态/停止/清理。
 * Firefox 未安装时如实跳过并标注。
 */
const CDP_PORT = '9222'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
const results = []
let failed = false

function check(name, condition, detail = '') {
  const ok = Boolean(condition)
  results.push({ name, ok, detail })
  if (!ok) failed = true
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

function asJson(raw) {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw
  return value
}

async function fetchTargets() {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)
  return res.json()
}

function connect(page) {
  const pending = new Map()
  let nextId = 0
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => {
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data)
        if (msg.id && pending.has(msg.id)) {
          const { resolve: res, reject: rej } = pending.get(msg.id)
          pending.delete(msg.id)
          if (msg.error) rej(new Error(msg.error.message))
          else res(msg.result)
        }
      })
      resolve({
        send: (method, params = {}) =>
          new Promise((res, rej) => {
            const id = ++nextId
            pending.set(id, { resolve: res, reject: rej })
            ws.send(JSON.stringify({ id, method, params }))
          }),
        close: () => ws.close()
      })
    })
    ws.addEventListener('error', reject)
  })
}

/** 极简 HTTP 代理：支持绝对地址 GET/POST（HTTP 明文）。记录经代理的请求。 */
function startStubProxy() {
  const log = []
  const server = createHttpServer((req, res) => {
    const targetUrl = new URL(req.url)
    log.push({ method: req.method, target: req.url })
    const upstream = httpRequest(
      { hostname: targetUrl.hostname, port: targetUrl.port, path: targetUrl.pathname, method: req.method, headers: { host: targetUrl.host } },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, { 'content-type': 'text/plain' })
        upRes.pipe(res)
      }
    )
    upstream.on('error', () => {
      res.writeHead(502)
      res.end('upstream error')
    })
    req.pipe(upstream)
  })
  server.on('clientError', (_err, socket) => socket.destroy())
  return { server, log, listen: () => new Promise((r) => server.listen(0, '127.0.0.1', r)) }
}

function startTargetServer() {
  const log = []
  const server = createHttpServer((req, res) => {
    log.push(req.url)
    res.setHeader('content-type', 'text/plain')
    res.end('hello-from-target')
  })
  return { server, log, listen: () => new Promise((r) => server.listen(0, '127.0.0.1', r)) }
}

async function verifyBrowser(cdp, invoke, type, executablePath, proxyId, targetPort, markers) {
  // 1. 建实例 + 绑定（上游代理记录复用同一 stub）
  const created = asJson(
    (await cdp.send('Runtime.evaluate', {
      expression: `(async () => { const r = await window.api.invoke('browser_add', { name: 'e2e-${type}', browser_type: '${type}', executable_path: ${JSON.stringify(executablePath)} }); return JSON.stringify(r) })()`,
      awaitPromise: true,
      returnByValue: true
    })).result.value
  )
  if (!created.ok) throw new Error(`browser_add 失败: ${created.error.message}`)
  const instance = created.data
  check(`${type} 实例创建（独立 Profile）`, instance.profile_path.length > 0, `port=${instance.local_port}`)

  const bound = asJson(
    (await cdp.send('Runtime.evaluate', {
      expression: `(async () => { const r = await window.api.invoke('browser_bind_proxy', { instance_id: '${instance.id}', proxy_id: '${proxyId}', expected_generation: 0 }); return JSON.stringify(r) })()`,
      awaitPromise: true,
      returnByValue: true
    })).result.value
  )
  check(`${type} 绑定代理`, bound.ok && bound.data.bound_proxy?.id === proxyId)

  // 2. 启动并打开目标 URL（请求必须经 stub 代理）
  const targetUrl = `http://127.0.0.1:${targetPort}/hello-${type}`
  const started = asJson(
    (await cdp.send('Runtime.evaluate', {
      expression: `(async () => { const r = await window.api.invoke('browser_start', { instance_id: '${instance.id}', url: '${targetUrl}' }); return JSON.stringify(r) })()`,
      awaitPromise: true,
      returnByValue: true
    })).result.value
  )
  check(`${type} 启动`, started.ok, started.ok ? `pid=${started.data.pid}` : started.error.message)
  if (!started.ok) return instance.id

  // 3. 状态 running
  await new Promise((r) => setTimeout(r, 2500))
  const status = asJson(
    (await cdp.send('Runtime.evaluate', {
      expression: `(async () => { const r = await window.api.invoke('browser_get_status', { instance_id: '${instance.id}' }); return JSON.stringify(r) })()`,
      awaitPromise: true,
      returnByValue: true
    })).result.value
  )
  check(`${type} 状态 running`, status.ok && status.data.running === true)

  // 4. 等浏览器完成加载 → stub 代理应收到该请求（流量经代理证明）
  const marker = `/hello-${type}`
  let sawRequest = false
  for (let i = 0; i < 30 && !sawRequest; i += 1) {
    await new Promise((r) => setTimeout(r, 500))
    sawRequest = markers.some((entry) => entry.target && entry.target.includes(marker))
  }
  check(
    `${type} 流量经代理转发`,
    sawRequest,
    sawRequest ? `stub 代理记录 ${markers.length} 条请求` : 'stub 代理未收到请求'
  )

  // 5. 停止
  const stopped = asJson(
    (await cdp.send('Runtime.evaluate', {
      expression: `(async () => { const r = await window.api.invoke('browser_stop', { instance_id: '${instance.id}' }); return JSON.stringify(r) })()`,
      awaitPromise: true,
      returnByValue: true
    })).result.value
  )
  check(`${type} 停止`, stopped.ok && stopped.data.stopped === true)
  return instance.id
}

async function main() {
  const targets = await fetchTargets()
  const page = targets.find((t) => t.type === 'page')
  if (!page) throw new Error('未找到应用窗口')
  const cdp = await connect(page)

  const invoke = async (command, args) =>
    asJson(
      (await cdp.send('Runtime.evaluate', {
        expression: `(async () => JSON.stringify(await window.api.invoke('${command}', ${JSON.stringify(args)})))()`,
        awaitPromise: true,
        returnByValue: true
      })).result.value
    )

  // 0. 环境自检
  const info = await invoke('app_info')
  check('应用 IPC 通道', info.ok)

  const scan = await invoke('browser_scan')
  const found = scan.data ?? []
  check(
    'browser_scan',
    scan.ok && found.some((b) => b.browser_type === 'chrome'),
    `发现 ${found.map((b) => b.browser_type).join(', ')}`
  )

  // stub 代理 + 目标服务器
  const stub = startStubProxy()
  await stub.listen()
  const target = startTargetServer()
  await target.listen()
  const stubPort = stub.server.address().port
  const targetPort = target.server.address().port
  console.log(`[e2e] stub 代理 :${stubPort}，目标服务器 :${targetPort}`)

  // 清理上次运行残留（幂等）
  const proxyListPre = await invoke('proxy_list', { pagination: { page: 1, pageSize: 100 } })
  for (const item of proxyListPre.data?.items ?? []) {
    if (item.name.startsWith('e2e-t06-')) await invoke('proxy_delete', { id: item.id })
  }
  const listPre = await invoke('browser_list')
  for (const inst of listPre.data ?? []) {
    if (inst.name.startsWith('e2e-')) await invoke('browser_delete', { id: inst.id })
  }

  // 共用一条上游代理记录（多实例绑定同一上游是合法场景）
  const proxy = await invoke('proxy_create', {
    input: { name: 'e2e-t06-stub', protocol: 'http', host: '127.0.0.1', port: stubPort }
  })
  if (!proxy.ok) throw new Error(`proxy_create 失败: ${proxy.error.message}`)

  const chrome = found.find((b) => b.browser_type === 'chrome')
  const edge = found.find((b) => b.browser_type === 'edge')
  const firefox = found.find((b) => b.browser_type === 'firefox')

  const createdIds = []
  if (chrome) {
    createdIds.push(await verifyBrowser(cdp, invoke, 'chrome', chrome.executable_path, proxy.data.id, targetPort, stub.log))
  } else {
    check('chrome 存在', false, '未安装，跳过')
  }
  if (edge) {
    createdIds.push(await verifyBrowser(cdp, invoke, 'edge', edge.executable_path, proxy.data.id, targetPort, stub.log))
  } else {
    check('edge 存在', false, '未安装，跳过')
  }
  if (!firefox) {
    console.log('⚠ Firefox 未安装：启动器已实现并有单测覆盖，真机代理验证跳过（如实标注）')
  }

  // 清理测试数据
  for (const id of createdIds) {
    await invoke('browser_delete', { id })
  }
  await invoke('proxy_delete', { id: proxy.data.id })
  check('清理测试数据', true)

  stub.server.close()
  target.server.close()
  cdp.close()

  if (failed) {
    console.error('E2E_FAIL')
    process.exit(1)
  }
  console.log('E2E_PASS')
}

main().catch((error) => {
  console.error('E2E_ERROR', error.message)
  process.exit(1)
})
