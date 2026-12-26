/**
 * TASK 03 端到端校验：本机真实 socket 各协议 mock 服务器 + CDP 调用应用内 proxy_test。
 * 覆盖 vitest 无法覆盖的部分：真实 TCP/TLS socket 上的协议握手、真实数据库落库、页面渲染。
 *
 * 用法：先启动 dev（PROXY_MANAGER_REMOTE_DEBUG=9222 npm run dev），再 node scripts/e2e-t03.mjs
 */
import * as net from 'node:net'
import * as http from 'node:http'
import * as tls from 'node:tls'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const CDP_PORT = process.env.CDP_PORT ?? '9222'
const DEV_URL = process.env.PROXY_MANAGER_DEV_URL ?? 'http://127.0.0.1:5173'
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures')
const CERT_KEY = readFileSync(join(FIXTURES, 'proxy-tls-key.pem'))
const CERT = readFileSync(join(FIXTURES, 'proxy-tls-cert.pem'))
const FAKE_EXIT_IP = '198.51.100.9'

/* ---------------- mock 服务器 ---------------- */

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

/** 目标回显服务器：任何 GET 返回固定 IP（显式 Content-Length，避免 chunked）。 */
function startEcho() {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Length': Buffer.byteLength(FAKE_EXIT_IP)
      })
      res.end(FAKE_EXIT_IP)
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

/** HTTP CONNECT mock；options: requireAuth / refuse / garbage / silent。
 *  关键：握手完成后进入隧道模式，后续数据等 remote 连上后转发，不得再当新 CONNECT 解析。 */
function startHttpProxy(echoPort, options = {}) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let buffer = Buffer.alloc(0)
      let tunneling = false
      let remote = null
      const pending = []
      socket.on('error', () => {})
      socket.on('data', (c) => {
        if (tunneling) {
          if (remote) remote.write(c)
          else pending.push(c)
          return
        }
        buffer = Buffer.concat([buffer, c])
        const idx = buffer.indexOf('\r\n\r\n')
        if (idx === -1) return
        const head = buffer.subarray(0, idx).toString('latin1')
        buffer = Buffer.alloc(0)
        if (options.silent) return
        if (options.garbage) {
          socket.write('NOT-HTTP 999 garbage\r\n\r\n')
          socket.end()
          return
        }
        if (options.requireAuth) {
          const expected = Buffer.from(`${options.requireAuth.username}:${options.requireAuth.password}`).toString('base64')
          if (!head.includes(`Proxy-Authorization: Basic ${expected}`)) {
            socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
            socket.end()
            return
          }
        }
        if (options.refuse) {
          socket.write(`HTTP/1.1 ${options.refuse} Refused\r\n\r\n`)
          socket.end()
          return
        }
        tunneling = true
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        remote = net.connect({ host: '127.0.0.1', port: echoPort })
        remote.on('connect', () => {
          for (const chunk of pending) remote.write(chunk)
          pending.length = 0
          socket.pipe(remote)
          remote.pipe(socket)
        })
        remote.on('error', () => socket.destroy())
      })
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

function startTlsProxy(echoPort) {
  return new Promise((resolve) => {
    const server = tls.createServer({ key: CERT_KEY, cert: CERT }, (socket) => {
      let buffer = Buffer.alloc(0)
      let tunneling = false
      let remote = null
      const pending = []
      socket.on('error', () => {})
      socket.on('data', (c) => {
        if (tunneling) {
          if (remote) remote.write(c)
          else pending.push(c)
          return
        }
        buffer = Buffer.concat([buffer, c])
        const idx = buffer.indexOf('\r\n\r\n')
        if (idx === -1) return
        buffer = Buffer.alloc(0)
        tunneling = true
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        remote = net.connect({ host: '127.0.0.1', port: echoPort })
        remote.on('connect', () => {
          for (const chunk of pending) remote.write(chunk)
          pending.length = 0
          socket.pipe(remote)
          remote.pipe(socket)
        })
        remote.on('error', () => socket.destroy())
      })
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

/** SOCKS4 / 4a / 5 mock；options: socks4Reply / requireAuth / authAlwaysFail / rep / badVersion。
 *  握手成功后进入隧道模式，后续数据等 remote 连上后转发。 */
function startSocksProxy(echoPort, options = {}) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      const reader = makeReader(socket)
      let tunneling = false
      let remote = null
      const pending = []
      socket.on('error', () => {})
      socket.on('data', (c) => {
        if (tunneling) {
          if (remote) remote.write(c)
          else pending.push(c)
        }
      })
      const startTunnel = () => {
        tunneling = true
        remote = net.connect({ host: '127.0.0.1', port: echoPort })
        remote.on('connect', () => {
          for (const chunk of pending) remote.write(chunk)
          pending.length = 0
          socket.pipe(remote)
          remote.pipe(socket)
        })
        remote.on('error', () => socket.destroy())
      }
      void (async () => {
        if (options.variant === 'socks4' || options.variant === 'socks4a') {
          const head = await reader.readExact(8)
          await reader.readUntil('\x00')
          const isDomain = head[4] === 0 && head[5] === 0 && head[6] === 0 && head[7] === 1
          if (isDomain) await reader.readUntil('\x00')
          const reply = Buffer.alloc(8)
          reply[0] = 0x00
          reply[1] = options.socks4Reply ?? 0x90
          reply[2] = head[2]
          reply[3] = head[3]
          reply[7] = 1
          socket.write(reply)
          if (reply[1] !== 0x90) {
            socket.end()
            return
          }
          startTunnel()
        } else {
          // SOCKS5
          const greeting = await reader.readExact(2)
          const methods = await reader.readExact(greeting[1])
          if (options.badVersion) {
            socket.write(Buffer.from([0x04, 0x00]))
            return
          }
          const offeredAuth = methods.includes(0x02)
          if (options.requireAuth && offeredAuth) {
            socket.write(Buffer.from([0x05, 0x02]))
            const ver = (await reader.readExact(1))[0] // RFC1929 版本字节 0x01
            const ulen = (await reader.readExact(1))[0]
            const user = (await reader.readExact(ulen)).toString('utf8')
            const plen = (await reader.readExact(1))[0]
            const pass = (await reader.readExact(plen)).toString('utf8')
            const ok = ver === 0x01 && !options.authAlwaysFail && user === 'u5' && pass === 'p5'
            socket.write(Buffer.from([0x01, ok ? 0x00 : 0x01]))
            if (!ok) {
              socket.end()
              return
            }
          } else if (options.requireAuth) {
            socket.write(Buffer.from([0x05, 0xff]))
            return
          } else {
            socket.write(Buffer.from([0x05, 0x00]))
          }
          const head = await reader.readExact(4)
          const atyp = head[3]
          let addrLen = 0
          if (atyp === 0x01) addrLen = 4
          else if (atyp === 0x04) addrLen = 16
          else if (atyp === 0x03) addrLen = (await reader.readExact(1))[0]
          if (addrLen > 0) await reader.readExact(addrLen)
          await reader.readExact(2)
          if (options.rep) {
            socket.write(Buffer.from([0x05, options.rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
          }
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 10, 0, 0, 1, 0, 0]))
          startTunnel()
        }
      })().catch(() => socket.destroy())
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

function makeReader(socket) {
  let buffer = Buffer.alloc(0)
  const waiters = []
  const tryDrain = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i]
      if (w.kind === 'exact') {
        if (buffer.length >= w.need) {
          const out = buffer.subarray(0, w.need)
          buffer = buffer.subarray(w.need)
          waiters.splice(i, 1)
          w.resolve(out)
        }
      } else {
        const idx = buffer.indexOf(w.needle)
        if (idx !== -1) {
          const out = buffer.subarray(0, idx + w.needle.length)
          buffer = buffer.subarray(idx + w.needle.length)
          waiters.splice(i, 1)
          w.resolve(out)
        }
      }
    }
  }
  socket.on('data', (c) => {
    buffer = Buffer.concat([buffer, c])
    tryDrain()
  })
  return {
    readExact(n) {
      if (buffer.length >= n) {
        const out = buffer.subarray(0, n)
        buffer = buffer.subarray(n)
        return Promise.resolve(out)
      }
      return new Promise((resolve) => {
        waiters.push({ kind: 'exact', need: n, resolve })
        tryDrain()
      })
    },
    readUntil(marker) {
      const needle = Buffer.from(marker, 'latin1')
      const idx = buffer.indexOf(needle)
      if (idx !== -1) {
        const out = buffer.subarray(0, idx + needle.length)
        buffer = buffer.subarray(idx + needle.length)
        return Promise.resolve(out)
      }
      return new Promise((resolve) => {
        waiters.push({ kind: 'until', needle, resolve })
        tryDrain()
      })
    }
  }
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

  // 1. 启动全部 mock（真实 socket）
  const echo = await startEcho()
  const httpPlain = await startHttpProxy(echo.port)
  const httpAuth = await startHttpProxy(echo.port, { requireAuth: { username: 'u1', password: 'p1' } })
  const httpGarbage = await startHttpProxy(echo.port, { garbage: true })
  const tlsProxy = await startTlsProxy(echo.port)
  const socks4 = await startSocksProxy(echo.port, { variant: 'socks4' })
  const socks4a = await startSocksProxy(echo.port, { variant: 'socks4a' })
  const socks5 = await startSocksProxy(echo.port, { variant: 'socks5' })
  const socks5Auth = await startSocksProxy(echo.port, { variant: 'socks5', requireAuth: true })
  const socks5Bad = await startSocksProxy(echo.port, { variant: 'socks5', requireAuth: true, authAlwaysFail: true })
  const socks4Rej = await startSocksProxy(echo.port, { variant: 'socks4', socks4Reply: 0x91 })
  const deadPort = 1 // 拒连

  console.log('[e2e] mock 就绪：echo', echo.port, '| http', httpPlain.port, '| tls', tlsProxy.port, '| socks5', socks5.port)

  const ws = await connectPage()
  const invoke = async (cmd, args = {}) => {
    const parsed = JSON.parse(
      await evaluate(ws, `window.api.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(r => JSON.stringify(r))`)
    )
    if (!parsed.ok) throw new Error(`${parsed.error.code}: ${parsed.error.message}`)
    return parsed.data
  }

  async function findOrCreate(name, input) {
    const list = await invoke('proxy_list', { pagination: { page: 1, pageSize: 500 } })
    const existing = list.items.find((p) => p.name === name)
    if (existing) {
      // 端口可能变化（每次 e2e 重新分配）→ 更新
      if (existing.port !== input.port) {
        return invoke('proxy_update', { id: existing.id, input: { ...input, name } })
      }
      return existing
    }
    return invoke('proxy_create', { input })
  }

  const cases = [
    ['E2E T03 HTTP', { name: 'E2E T03 HTTP', protocol: 'http', host: '127.0.0.1', port: httpPlain.port }, 'alive'],
    ['E2E T03 HTTP 认证', { name: 'E2E T03 HTTP 认证', protocol: 'http', host: '127.0.0.1', port: httpAuth.port, username: 'u1', password: 'p1' }, 'alive'],
    ['E2E T03 HTTPS 代理', { name: 'E2E T03 HTTPS 代理', protocol: 'https', host: '127.0.0.1', port: tlsProxy.port }, 'alive'],
    ['E2E T03 SOCKS4', { name: 'E2E T03 SOCKS4', protocol: 'socks4', host: '127.0.0.1', port: socks4.port }, 'alive'],
    ['E2E T03 SOCKS4a', { name: 'E2E T03 SOCKS4a', protocol: 'socks4a', host: '127.0.0.1', port: socks4a.port }, 'alive'],
    ['E2E T03 SOCKS5', { name: 'E2E T03 SOCKS5', protocol: 'socks5', host: '127.0.0.1', port: socks5.port }, 'alive'],
    ['E2E T03 SOCKS5 认证', { name: 'E2E T03 SOCKS5 认证', protocol: 'socks5', host: '127.0.0.1', port: socks5Auth.port, username: 'u5', password: 'p5' }, 'alive'],
    ['E2E T03 SOCKS5 密码错', { name: 'E2E T03 SOCKS5 密码错', protocol: 'socks5', host: '127.0.0.1', port: socks5Bad.port, username: 'u5', password: 'nope' }, 'dead'],
    ['E2E T03 SOCKS4 拒绝', { name: 'E2E T03 SOCKS4 拒绝', protocol: 'socks4', host: '127.0.0.1', port: socks4Rej.port }, 'dead'],
    ['E2E T03 垃圾回包', { name: 'E2E T03 垃圾回包', protocol: 'http', host: '127.0.0.1', port: httpGarbage.port }, 'dead'],
    ['E2E T03 拒连', { name: 'E2E T03 拒连', protocol: 'http', host: '127.0.0.1', port: deadPort }, 'dead']
  ]

  const ids = []
  const expectations = []
  for (const [name, input, expected] of cases) {
    const proxy = await findOrCreate(name, input)
    ids.push(proxy.id)
    expectations.push(expected)
  }

  // 2. 单条检测：HTTP 匿名
  const single = await invoke('proxy_test', {
    proxy_id: ids[0],
    options: { timeout_ms: 8000 }
  })
  assert(single.result.status === 'alive', 'HTTP 代理检测 alive')
  assert(single.result.exitIp === FAKE_EXIT_IP, `出口 IP = ${single.result.exitIp}（真实请求）`)
  assert(typeof single.result.latencyMs === 'number' && single.result.latencyMs >= 0, `握手延迟 ${single.result.latencyMs}ms`)

  // 3. 批量检测全部用例
  const batch = await invoke('proxy_batch_test', {
    ids,
    options: { timeout_ms: 10000 },
    concurrency: 4
  })
  assert(batch.summary.total === ids.length, `批量总数 ${batch.summary.total}`)
  const byId = new Map(batch.results.map((r) => [r.proxyId, r]))
  cases.forEach(([name, , expected], i) => {
    const r = byId.get(ids[i])
    assert(r && r.status === expected, `${name} → ${r ? r.status : 'missing'}${r?.errorCode ? ` (${r.errorCode})` : ''}`)
  })

  // 4. 错误分类抽查
  const badAuth = byId.get(ids[7])
  assert(badAuth && badAuth.errorCode === 'AUTH_FAILED', 'SOCKS5 密码错 → AUTH_FAILED')
  const socks4Reject = byId.get(ids[8])
  assert(socks4Reject && socks4Reject.errorCode === 'UPSTREAM_UNREACHABLE', 'SOCKS4 0x91 → UPSTREAM_UNREACHABLE')
  const garbage = byId.get(ids[9])
  assert(garbage && garbage.errorCode === 'INVALID_PROXY_CONFIG', '垃圾回包 → INVALID_PROXY_CONFIG')
  const refused = byId.get(ids[10])
  assert(refused && refused.errorCode === 'UPSTREAM_UNREACHABLE', '拒连 → UPSTREAM_UNREACHABLE')

  // 5. 数据库真实落库核验（proxy_get）
  const after = await invoke('proxy_get', { id: ids[0] })
  assert(after.status === 'alive' && after.exit_ip === FAKE_EXIT_IP, 'proxies 表 status/exit_ip 已更新')

  // 6. UI 渲染
  evaluate(ws, `location.hash = '#/proxies'`)
  await new Promise((r) => setTimeout(r, 1200))
  const page = JSON.parse(await evaluate(ws, `JSON.stringify({
    hasLatency: document.body.innerText.includes('延迟'),
    hasExitIpCol: document.body.innerText.includes('出口 IP'),
    hasTestBtn: document.body.innerText.includes('检测')
  })`))
  assert(page.hasLatency && page.hasExitIpCol && page.hasTestBtn, '代理管理页展示延迟 / 出口 IP / 检测入口')

  // 清理：批量删除 e2e 代理
  await invoke('proxy_batch_delete', { ids })

  for (const s of [echo, httpPlain, httpAuth, httpGarbage, tlsProxy, socks4, socks4a, socks5, socks5Auth, socks4Rej]) {
    s.server.close()
  }

  console.log('\n[e2e] TASK 03 全部通过')
  process.exit(0)
}

main().catch((error) => {
  console.error('[e2e] 失败:', error.message)
  process.exit(1)
})
