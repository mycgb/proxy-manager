/**
 * TASK 09 e2e：监控中心（CDP 真实窗口 + 真实命令）。
 * 覆盖：overview 聚合、DNS 真实解析、事件历史、页面渲染核验。
 */
import assert from 'node:assert'
import { execFile } from 'node:child_process'

const CDP_PORT = process.env.CDP_PORT ?? '9222'

function getWsUrl() {
  return new Promise((resolve, reject) => {
    execFile('curl', ['-s', `http://127.0.0.1:${CDP_PORT}/json/list`], (err, stdout) => {
      if (err) return reject(err)
      try {
        const targets = JSON.parse(stdout)
        const page = targets.find((t) => t.type === 'page' && String(t.url).startsWith('http://127.0.0.1:5173')) ?? targets.find((t) => t.type === 'page')
        if (!page) return reject(new Error('未找到应用窗口 target'))
        resolve(page.webSocketDebuggerUrl)
      } catch (e) {
        reject(e)
      }
    })
  })
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let msgId = 0
    const pending = new Map()
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) rej(new Error(msg.error.message))
        else res(msg.result)
      }
    })
    ws.addEventListener('open', () => {
      const send = (method, params = {}) =>
        new Promise((res, rej) => {
          const id = ++msgId
          pending.set(id, { resolve: res, reject: rej })
          ws.send(JSON.stringify({ id, method, params }))
        })
      const evaluate = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
        if (r.exceptionDetails) {
          throw new Error(r.exceptionDetails.exception?.description ?? 'evaluate 失败')
        }
        return r.result.value
      }
      resolve({ ws, send, evaluate })
    })
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')))
  })
}

async function main() {
  const wsUrl = await getWsUrl()
  const { evaluate } = await connect(wsUrl)
  const invoke = (cmd, args = {}) =>
    evaluate(`window.api.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(r => JSON.stringify(r))`)
  const asJson = (raw) => {
    const parsed = JSON.parse(raw)
    assert.equal(parsed.ok, true, `命令失败: ${JSON.stringify(parsed)}`)
    return parsed.data
  }

  // 1. overview：真实聚合
  const overview = asJson(await invoke('monitor_overview'))
  assert.ok(overview.checked_at, 'overview 带时间戳')
  assert.ok(typeof overview.proxies.total === 'number', '代理计数存在')
  // TASK 04 后流量由本地代理真实写入：有数据时校验聚合为真，无数据时校验空态说明（两种状态都合法）
  assert.equal(typeof overview.traffic.has_data, 'boolean', '流量数据标记存在')
  assert.ok(overview.traffic.note.includes('本地代理'), '流量说明标注真实来源')
  if (overview.traffic.has_data) {
    assert.ok(overview.traffic.connections >= 0 && overview.traffic.bytes_up >= 0 && overview.traffic.bytes_down >= 0, '真实流量聚合字段合法')
    console.log(`[e2e] overview 流量: ↑${overview.traffic.bytes_up}B ↓${overview.traffic.bytes_down}B / ${overview.traffic.connections} 连接`)
  } else {
    assert.equal(overview.traffic.bytes_up, 0, '无流量时字节数如实为 0')
  }
  assert.ok(overview.latency.basis.includes('TCP'), '延迟口径已标注')
  console.log(`[e2e] overview: proxies=${overview.proxies.total} alive=${overview.proxies.alive} dead=${overview.proxies.dead}, latency样本=${overview.latency.sample_count}`)

  // 2. DNS 真实解析（本机系统 DNS）
  const dns = asJson(await invoke('monitor_dns_check', { hosts: ['www.baidu.com'] }))
  assert.ok(Array.isArray(dns.items) && dns.items.length === 1, 'DNS 检测返回 1 项')
  assert.ok(dns.items[0].checked_at, 'DNS 结果带时间戳')
  console.log(`[e2e] DNS: ${dns.items[0].host} ok=${dns.items[0].ok} ipv4=${dns.items[0].ipv4.join(',')} ${dns.items[0].latency_ms}ms`)

  // 3. 事件历史：DNS 检测事件已落库
  const history = asJson(await invoke('monitor_history', { filter: { event_type: 'dns_check' }, pagination: { page: 1, pageSize: 5 } }))
  assert.ok(history.total >= 1, 'dns_check 事件已记录')
  assert.ok(history.rows[0].created_at, '事件带时间戳')
  console.log(`[e2e] 事件: dns_check total=${history.total}, 最新=${history.rows[0].created_at}`)

  // 4. range 校验
  const bad = JSON.parse(await invoke('monitor_traffic', { range: 'bad', group_by: 'instance' }))
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'INVALID_ARGUMENT', '非法 range 被拒绝')
  console.log('[e2e] range 校验: OK')

  // 5. WebRTC：无浏览器时如实 BROWSER_NOT_FOUND（若扫描到浏览器则真实探测）
  const webrtc = asJson(await invoke('monitor_webrtc_check'))
  console.log(`[e2e] WebRTC: ok=${webrtc.ok} public=${JSON.stringify(webrtc.public_ips)} err=${webrtc.error_code ?? '-'}`)
  if (webrtc.ok) {
    assert.ok(Array.isArray(webrtc.public_ips), 'WebRTC 候选结构完整')
    assert.ok(webrtc.checked_at, 'WebRTC 结果带时间戳')
  } else {
    assert.ok(['BROWSER_NOT_FOUND', 'WEBRTC_CHECK_FAILED'].includes(webrtc.error_code), '失败原因如实标注')
    assert.ok(webrtc.error_message, '失败带说明')
  }

  // 6. 页面渲染核验：Dashboard / Monitor / Logs
  for (const hash of ['#/', '#/monitor', '#/logs']) {
    await evaluate(`location.hash = '${hash}'`)
    await new Promise((r) => setTimeout(r, 1200))
    const text = await evaluate('document.body.innerText')
    if (hash === '#/') assert.ok(text.includes('代理节点') && text.includes('最近网络事件'), 'Dashboard 渲染')
    if (hash === '#/monitor') assert.ok(text.includes('延迟历史') && text.includes('DNS 检测') && text.includes('WebRTC'), 'Monitor 页渲染')
    if (hash === '#/logs') assert.ok(text.includes('事件日志'), 'Logs 页渲染')
    console.log(`[e2e] 页面 ${hash} 渲染 OK`)
  }

  console.log('\n[e2e] TASK 09 全部断言通过 ✅')
  process.exit(0)
}

main().catch((error) => {
  console.error('[e2e] FAILED:', error.message)
  process.exit(1)
})
