/**
 * TASK 04/05/10 端到端校验：真实 socket 经本地代理转发 + 热切换 + require_proxy 阻断 +
 * 自动化任务 run_now + UI 渲染。覆盖 vitest 无法覆盖的部分：真实 TCP socket 上的
 * 本地 HTTP Proxy / CONNECT 隧道、真实数据库落库、页面渲染。
 *
 * 用法：npx tsc -p tsconfig.main.json && PROXY_MANAGER_REMOTE_DEBUG=9222 npm run dev，
 * 然后 node scripts/e2e-t04.mjs
 */
import * as net from 'node:net'
import * as http from 'node:http'

const CDP_PORT = process.env.CDP_PORT ?? '9222'
const DEV_URL = process.env.PROXY_MANAGER_DEV_URL ?? 'http://127.0.0.1:5173'
const ECHO_MARKER = 'T04-TUNNEL-OK'

/* ---------------- CDP ---------------- */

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

function assert(condition, label) {
  if (!condition) throw new Error(`断言失败: ${label}`)
  console.log('[e2e] ✓', label)
}

/* ---------------- mock 服务器（真实 socket） ---------------- */

/** 目标回显服务器：任何请求回固定标记。 */
function startEcho() {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Length': Buffer.byteLength(ECHO_MARKER)
      })
      res.end(ECHO_MARKER)
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

/** 上游 HTTP CONNECT mock：握手后把隧道数据转发到 echo。refuse=true 时拒绝 CONNECT。 */
function startUpstream(echoPort, { refuse = false } = {}) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let buffer = Buffer.alloc(0)
      let tunneling = false
      let remote = null
      const pendingChunks = []
      socket.on('error', () => {})
      socket.on('data', (chunk) => {
        if (tunneling) {
          if (remote) remote.write(chunk)
          else pendingChunks.push(chunk)
          return
        }
        buffer = Buffer.concat([buffer, chunk])
        const idx = buffer.indexOf('\r\n\r\n')
        if (idx === -1) return
        const head = buffer.subarray(0, idx + 4)
        buffer = Buffer.alloc(0)
        tunneling = true
        if (refuse) {
          socket.write('HTTP/1.1 502 Refused\r\n\r\n')
          socket.end()
          return
        }
        remote = net.connect(echoPort, '127.0.0.1')
        remote.on('error', () => {})
        remote.on('data', (d) => socket.write(d))
        remote.on('connect', () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          for (const c of pendingChunks) remote.write(c)
        })
      })
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

/** 真实 socket 客户端：对本地代理发 CONNECT 并完成一次 GET 往返。 */
function connectThrough(port, target, { payload = `GET / HTTP/1.1\r\nHost: ${target}\r\n\r\n`, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('本地代理往返超时')), timeoutMs)
    const socket = net.connect(port, '127.0.0.1')
    let buffer = Buffer.alloc(0)
    let phase = 'connect'
    const finish = (result) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (phase === 'connect') {
        const idx = buffer.indexOf('\r\n\r\n')
        if (idx === -1) return
        const head = buffer.subarray(0, idx + 4).toString('latin1')
        buffer = Buffer.alloc(0)
        if (!/^HTTP\/1\.[01] 200/.test(head)) {
          finish({ ok: false, head })
          return
        }
        phase = 'tunnel'
        socket.write(payload)
        return
      }
      if (buffer.includes(ECHO_MARKER)) {
        finish({ ok: true, head: buffer.toString('latin1') })
      }
    })
    socket.on('connect', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`))
  })
}

/** 真实 socket 客户端：仅读回第一段响应（拒绝 / 阻断场景）。 */
function readFirstResponse(port, target, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('读取响应超时')), timeoutMs)
    const socket = net.connect(port, '127.0.0.1')
    let buffer = Buffer.alloc(0)
    socket.on('error', () => {
      clearTimeout(timer)
      resolve({ head: buffer.toString('latin1'), closed: true })
    })
    socket.on('close', () => {
      clearTimeout(timer)
      resolve({ head: buffer.toString('latin1'), closed: true })
    })
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      const idx = buffer.indexOf('\r\n\r\n')
      if (idx !== -1) {
        clearTimeout(timer)
        const head = buffer.subarray(0, idx + 4).toString('latin1')
        socket.destroy()
        resolve({ head, closed: false })
      }
    })
    socket.on('connect', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`))
  })
}

async function main() {
  // 0. 等 CDP
  for (let i = 0; i < 40; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
      if (targets.some((t) => t.type === 'page')) break
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 500))
  }

  // 1. mock：目标回显 + 上游代理（正常 + 拒连）
  const echo = await startEcho()
  const upstream = await startUpstream(echo.port)
  const upstreamRefuse = await startUpstream(echo.port, { refuse: true })
  console.log('[e2e] mock 就绪：echo', echo.port, '| upstream', upstream.port, '| refuse', upstreamRefuse.port)

  const ws = await connectPage()
  const invoke = async (cmd, args = {}) => {
    const parsed = JSON.parse(
      await evaluate(ws, `window.api.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(r => JSON.stringify(r))`)
    )
    if (!parsed.ok) throw new Error(`${parsed.error.code}: ${parsed.error.message}`)
    return parsed.data
  }

  // 2. 准备数据：代理 + 实例
  const proxyOk = await invoke('proxy_create', {
    input: { name: 'E2E T04 上游OK', protocol: 'http', host: '127.0.0.1', port: upstream.port }
  })
  const proxyBad = await invoke('proxy_create', {
    input: { name: 'E2E T04 上游拒连', protocol: 'http', host: '127.0.0.1', port: upstreamRefuse.port }
  })
  const instance = await invoke('browser_add', {
    name: 'E2E T04 实例',
    browser_type: 'chrome',
    executable_path: 'C:/Windows/notepad.exe',
    require_proxy: true
  })

  // 3. 绑定正常代理（require_proxy=1 必须先绑定）+ 启动本地代理
  const bound = await invoke('local_proxy_switch', {
    instance_id: instance.id, proxy_id: proxyOk.id, expected_generation: 0
  })
  assert(bound.route.generation === 1 && bound.route.proxy_id === proxyOk.id, '路由绑定上游代理')
  const started = await invoke('local_proxy_start', { instance_id: instance.id })
  assert(started.running === true, `本地代理启动：${started.host}:${started.port}`)
  const localPort = started.port

  // 4. CONNECT 隧道经上游转发到目标（真实 socket 全链路）
  const round1 = await connectThrough(localPort, `e2e-target.local:${echo.port}`)
  assert(round1.ok, 'CONNECT 隧道经上游转发 → 目标回显命中')

  // 5. 流量统计真实落库
  let status = await invoke('local_proxy_status', { instance_id: instance.id })
  assert(status.total_connections >= 1 && status.bytes_up > 0 && status.bytes_down > 0,
    `流量计数：↑${status.bytes_up}B ↓${status.bytes_down}B（真实转发字节）`)
  const traffic = await invoke('monitor_traffic', { range: '1h', group_by: 'instance' })
  const row = traffic.rows.find((r) => r.key === instance.id)
  assert(row && row.bytes_up > 0, 'monitor_traffic 出现该实例的真实流量')

  // 6. 会话落库
  const sessions = await invoke('monitor_history', {
    filter: { event_type: 'route_changed' },
    pagination: { page: 1, pageSize: 5 }
  })
  assert(sessions.total >= 1, 'network_events 含 route_changed 事件')

  // 7. 热切换：新连接读新路由，旧代理 → 拒连代理 → 502
  const binding1 = await invoke('local_proxy_switch', {
    instance_id: instance.id, proxy_id: proxyBad.id, expected_generation: 1
  })
  assert(binding1.route.generation === 2, `热切换 generation=${binding1.route.generation}`)
  const refused = await readFirstResponse(localPort, `e2e-target.local:${echo.port}`)
  assert(refused.head.includes('502'), '切换到拒连代理后新连接 → 502')

  // 8. 版本冲突
  let conflict = false
  try {
    await invoke('local_proxy_switch', {
      instance_id: instance.id, proxy_id: proxyOk.id, expected_generation: 1
    })
  } catch (error) {
    conflict = String(error.message).includes('ROUTE_VERSION_CONFLICT')
  }
  assert(conflict, '过期 generation → ROUTE_VERSION_CONFLICT')

  // 9. 切回正常代理，新连接恢复
  await invoke('local_proxy_switch', {
    instance_id: instance.id, proxy_id: proxyOk.id, expected_generation: 2
  })
  const round2 = await connectThrough(localPort, `e2e-target.local:${echo.port}`)
  assert(round2.ok, '切回存活代理后新连接恢复转发')

  // 10. 空闲/资源限制：请求头超限 → 431
  const oversized = await new Promise((resolve, reject) => {
    const socket = net.connect(localPort, '127.0.0.1')
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('431 响应超时')) }, 8000)
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      const idx = buffer.indexOf('\r\n\r\n')
      if (idx !== -1) {
        clearTimeout(timer)
        resolve(buffer.subarray(0, idx + 4).toString('latin1'))
        socket.destroy()
      }
    })
    socket.on('connect', () => socket.write('X'.repeat(64 * 1024)))
  })
  assert(oversized.includes('431'), '请求头超过上限 → 431')

  // 11. 自动化：run_now 真实检测
  const task = await invoke('automation_task_create', {
    name: 'E2E T04 巡检',
    config: { scope: 'ids', proxy_ids: [proxyOk.id, proxyBad.id], interval_minutes: 30, detect_exit_ip: false },
    enabled: true
  })
  const summary = await invoke('automation_task_run_now', { id: task.id })
  assert(summary.checked === 2 && summary.alive === 1 && summary.dead === 1,
    `自动化检测：${summary.checked} 条，${summary.alive} 存活 / ${summary.dead} 失效`)
  const autoEvents = await invoke('monitor_history', {
    filter: { event_type: 'automation_check_finished' },
    pagination: { page: 1, pageSize: 5 }
  })
  assert(autoEvents.total >= 1, '自动化结果落 network_events')
  await invoke('automation_task_delete', { id: task.id })

  // 12. UI 渲染
  evaluate(ws, `location.hash = '#/browsers'`)
  await new Promise((r) => setTimeout(r, 1500))
  const browserPage = JSON.parse(await evaluate(ws, `JSON.stringify({
    hasLocalProxy: document.body.innerText.includes('本地代理'),
    hasFailover: document.body.innerText.includes('路由 / 故障转移')
  })`))
  assert(browserPage.hasLocalProxy && browserPage.hasFailover, '浏览器管理页含本地代理面板')

  evaluate(ws, `location.hash = '#/automation'`)
  await new Promise((r) => setTimeout(r, 1200))
  const autoPage = JSON.parse(await evaluate(ws, `JSON.stringify({
    hasCheck: document.body.innerText.includes('定时检测'),
    hasCreate: document.body.innerText.includes('新建任务')
  })`))
  assert(autoPage.hasCheck && autoPage.hasCreate, '自动化页真实渲染')

  // 13. 清理
  await invoke('local_proxy_stop', { instance_id: instance.id }).catch(() => {})
  await invoke('browser_delete', { id: instance.id }).catch(() => {})
  await invoke('proxy_delete', { id: proxyOk.id }).catch(() => {})
  await invoke('proxy_delete', { id: proxyBad.id }).catch(() => {})
  echo.server.close()
  upstream.server.close()
  upstreamRefuse.server.close()

  console.log('\n[e2e] TASK 04/05/10 全部通过')
  process.exit(0)
}

main().catch((error) => {
  console.error('[e2e] 失败:', error.message)
  process.exit(1)
})
