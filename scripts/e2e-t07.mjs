/**
 * TASK 07 端到端校验：通过 CDP 在真实渲染进程调用 system_proxy_* 命令，
 * 验证：读取核验 → 启用（真实改写系统注册表）→ 修改后核验 → 禁用恢复 → 恢复后核验。
 * 修改前自动备份；全程结束后系统配置回到原状。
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

function assert(condition, label) {
  if (!condition) throw new Error(`断言失败: ${label}`)
  console.log('[e2e] ✓', label)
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
  const invoke = async (cmd, args = {}) => {
    const parsed = asJson(
      await evaluate(ws, `window.api.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(r => JSON.stringify(r))`)
    )
    if (!parsed.ok) throw new Error(`${parsed.error.code}: ${parsed.error.message}`)
    return parsed.data
  }

  // 0. 初始状态
  const before = asJson(await invoke('system_proxy_get'))
  console.log('[e2e] typeof before:', typeof before, '| JSON:', JSON.stringify(before).slice(0, 120))
  console.log('[e2e] 平台:', before.platform, '| 支持:', before.supported)
  assert(before.supported === true, '平台支持系统代理管理')
  assert(before.record.enabled === false, '初始未启用')
  assert(before.current && typeof before.current.summary === 'string', '读取到当前系统配置快照')
  const originalServer = before.current.raw.ProxyServer
  console.log('[e2e] 原始配置:', before.current.summary)

  try {
    // 1. 创建上游代理并启用（幂等：已存在则复用）
    async function findOrCreate(name, input) {
      const list = asJson(await invoke('proxy_list', { pagination: { page: 1, pageSize: 500 } }))
      const existing = list.items.find((p) => p.name === name)
      if (existing) return existing
      return asJson(await invoke('proxy_create', { input }))
    }
    const created = await findOrCreate('E2E 系统代理', {
      name: 'E2E 系统代理', protocol: 'http', host: '198.51.100.77', port: 3128
    })
    const enabled = asJson(await invoke('system_proxy_enable', {
      proxy_id: created.id,
      expected_generation: before.record.generation
    }))
    assert(enabled.record.enabled === true, '启用成功')
    assert(typeof enabled.backup_summary === 'string' && enabled.backup_summary.length > 0, '启用前已备份原始配置')

    // 2. 修改后核验：真实注册表已生效
    const after = asJson(await invoke('system_proxy_get'))
    assert(after.current.raw.ProxyEnable === '1', '注册表 ProxyEnable=1（真实生效）')
    assert(after.current.raw.ProxyServer === '198.51.100.77:3128', `ProxyServer=${after.current.raw.ProxyServer}`)
    assert(after.record.upstream?.id === created.id, '路由绑定上游代理')
    assert(after.record.has_backup === true, '备份快照存在')
    assert(after.drift === false, '无用户漂移')

    // 3. 切换到另一个代理
    const created2 = await findOrCreate('E2E 切换目标', {
      name: 'E2E 切换目标', protocol: 'socks5', host: '198.51.100.78', port: 1080
    })
    const switched = asJson(await invoke('system_proxy_switch', {
      proxy_id: created2.id,
      expected_generation: after.record.generation
    }))
    const afterSwitch = asJson(await invoke('system_proxy_get'))
    assert(afterSwitch.current.raw.ProxyServer === 'socks=198.51.100.78:1080', `切换后 ProxyServer=${afterSwitch.current.raw.ProxyServer}`)
    assert(switched.record.generation === after.record.generation + 1, 'generation 递增')

    // 4. 禁用并恢复
    const disabled = asJson(await invoke('system_proxy_disable', {
      expected_generation: switched.record.generation
    }))
    assert(disabled.record.enabled === false, '禁用成功')

    // 5. 恢复后核验：系统配置回到原状
    const restored = asJson(await invoke('system_proxy_get'))
    assert(restored.current.raw.ProxyEnable === (originalServer ? '1' : '0'), 'ProxyEnable 恢复原值')
    assert((restored.current.raw.ProxyServer ?? null) === (originalServer ?? null), 'ProxyServer 恢复原值')
    assert(restored.record.has_backup === false, '备份已清理')
  } finally {
    // 兜底：任何异常都强制恢复，避免系统代理残留
    const check = asJson(await invoke('system_proxy_get'))
    if (check.record.enabled) {
      console.log('[e2e] finally: 强制恢复系统代理')
      await invoke('system_proxy_restore', { force: true })
    }
  }

  // 6. UI 页面渲染
  evaluate(ws, `location.hash = '#/system-proxy'`)
  await new Promise((r) => setTimeout(r, 1200))
  const page = asJson(await evaluate(ws, `JSON.stringify({
    hasTitle: !!document.body.innerText.includes('系统代理'),
    hasEnable: !!document.body.innerText.includes('启用系统代理') || !!document.body.innerText.includes('禁用并恢复'),
    hasCurrent: !!document.body.innerText.includes('当前系统配置')
  })`))
  assert(page.hasTitle && page.hasCurrent, '系统代理页面渲染正常')

  console.log('\n[e2e] TASK 07 全部通过')
  process.exit(0)
}

main().catch((error) => {
  console.error('[e2e] 失败:', error.message)
  process.exit(1)
})
