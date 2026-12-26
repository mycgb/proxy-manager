/**
 * WebRTC 泄漏检测（TASK 09，规格 §2.6「WebRTC 检查结果（仅作为浏览器侧检测能力）」）。
 * 启动临时 headless Chromium（独立临时 Profile，不影响任何已配置实例），
 * 通过 CDP 在页面上下文执行 RTCPeerConnection ICE 候选收集：
 *  - srflx 候选 → 经 STUN 探测到的公网 IP（WebRTC 真实出口）
 *  - host 候选为 mDNS .local → 浏览器已隐藏本地 IP（默认行为）
 *  - host 候选为真实 IP → 本地 IP 暴露
 * 结果如实记录，不宣称拦截所有泄漏。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Node 22 全局 WebSocket（最小接口）。 */
interface MiniWebSocket {
  once(event: 'open', listener: () => void): void
  once(event: 'error', listener: (err: Error) => void): void
  on(event: 'message', listener: (data: unknown) => void): void
  send(data: string): void
  close(): void
}

export interface WebRtcCheckResult {
  ok: boolean
  /** srflx 候选里的公网 IP（STUN 探测）。无 STUN 可达时为空数组。 */
  public_ips: string[]
  /** host 候选：mDNS 隐藏的数量。 */
  host_mdns_count: number
  /** host 候选：暴露真实本地 IP 的列表。 */
  local_ips: string[]
  stun_server: string
  browser: string
  latency_ms: number
  error_code: string | null
  error_message: string | null
  checked_at: string
}

export interface WebRtcCheckOptions {
  stunServer?: string
  /** 候选收集超时毫秒。 */
  gatherTimeoutMs?: number
  /** 可注入的浏览器可执行路径（默认从 browser_instances 表选）。 */
  executablePath?: string
}

interface StartHandle {
  process: ChildProcess
  port: number
  profileDir: string
  cleanup: () => void
}

/** 从数据库浏览器实例挑一个 Chromium 系可执行文件。 */
export function pickChromiumExecutable(db: import('node:sqlite').DatabaseSync): string | null {
  const row = db
    .prepare(
      `SELECT executable_path FROM browser_instances
       WHERE enabled = 1 AND lower(browser_type) IN ('chrome','edge','brave','chromium','opera')
       ORDER BY updated_at DESC LIMIT 1`
    )
    .get() as { executable_path: string } | undefined
  if (row && existsSync(row.executable_path)) return row.executable_path
  return null
}

/** 启动临时 headless 浏览器并等待 DevToolsActivePort。 */
async function startTempChromium(
  executablePath: string,
  timeoutMs = 15000
): Promise<StartHandle> {
  const profileDir = mkdtempSync(join(tmpdir(), 'pm-webrtc-'))
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--disable-background-networking',
    '--disable-gpu',
    '--window-size=320,240',
    'about:blank'
  ]
  // 管理员/受限环境下 Chromium 沙箱可能起不来；临时探针进程允许降级
  const trySpawn = (extraArgs: string[]): ChildProcess =>
    spawn(executablePath, [...args, ...extraArgs], { stdio: 'ignore', windowsHide: true })
  let child = trySpawn([])
  const startedAt = Date.now()
  const portFile = join(profileDir, 'DevToolsActivePort')
  let port = 0
  let restarted = false
  const spawnError: { value: Error | null } = { value: null }
  child.once('error', (error) => {
    spawnError.value = error instanceof Error ? error : new Error(String(error))
  })
  // 先等端口文件；若进程先退出，则尝试 --no-sandbox 重启一次
  for (;;) {
    await new Promise((r) => setTimeout(r, 150))
    if (spawnError.value) {
      // 可执行文件不存在 / 无法启动：如实报错（不再无限等待）
      rmSync(profileDir, { recursive: true, force: true })
      throw new Error(`临时浏览器启动失败：${spawnError.value.message}`)
    }
    if (existsSync(portFile)) {
      try {
        const content = readFileSync(portFile, 'utf8')
        port = Number(content.split('\n')[0]?.trim() ?? 0)
        if (port > 0) break
      } catch {
        // 文件尚未写完，继续等
      }
    }
    if (child.exitCode !== null && child.exitCode !== undefined) {
      // 进程异常退出：换 --no-sandbox 重试一次
      if (restarted) {
        rmSync(profileDir, { recursive: true, force: true })
        throw new Error(`临时浏览器启动失败（退出码 ${child.exitCode}，--no-sandbox 重试后仍退出）`)
      }
      restarted = true
      spawnError.value = null
      child = trySpawn(['--no-sandbox'])
      child.once('error', (error) => {
        spawnError.value = error instanceof Error ? error : new Error(String(error))
      })
      continue
    }
    if (Date.now() - startedAt > timeoutMs) {
      child.kill()
      rmSync(profileDir, { recursive: true, force: true })
      throw new Error('临时浏览器启动超时（DevToolsActivePort 未生成）')
    }
  }
  return {
    process: child,
    port,
    profileDir,
    cleanup: () => {
      try {
        child.kill()
      } catch {
        // 进程可能已退出
      }
      setTimeout(() => {
        try {
          rmSync(profileDir, { recursive: true, force: true })
        } catch {
          // Windows 上进程未完全退出时目录暂被占用，忽略
        }
      }, 500)
    }
  }
}

/** 收集 ICE 候选（CDP 页面上下文执行）。 */
const GATHER_SCRIPT = (stunServer: string, timeoutMs: number): string => `
(() => new Promise((resolve) => {
  const candidates = [];
  let done = false;
  const finish = () => { if (!done) { done = true; resolve(candidates); } };
  try {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:${stunServer}' }] });
    pc.createDataChannel('probe');
    pc.onicecandidate = (e) => { if (e.candidate) candidates.push(e.candidate.candidate); };
    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') finish(); };
    pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(finish);
    setTimeout(finish, ${timeoutMs});
  } catch (e) { resolve(['ERROR:' + String(e && e.message || e)]); }
})())`

interface CandidateInfo {
  typ: 'host' | 'srflx' | 'prflx' | 'relay'
  address: string
  raw: string
}

/** 解析单条 ICE 候选字符串（导出供测试）。 */
export function parseCandidate(raw: string): CandidateInfo | null {
  // candidate:foundation component transport priority <address> <port> typ <type> ...
  const parts = raw.replace(/^candidate:/, '').trim().split(/\s+/)
  const typIdx = parts.indexOf('typ')
  if (parts.length < 6 || typIdx === -1 || typIdx + 1 >= parts.length) return null
  return { address: parts[4] ?? '', typ: parts[typIdx + 1] as CandidateInfo['typ'], raw }
}

/** 执行 WebRTC 检测。spawner 可注入用于测试。 */
export async function runWebRtcCheck(
  db: import('node:sqlite').DatabaseSync,
  options: WebRtcCheckOptions = {},
  spawner?: (executablePath: string) => Promise<StartHandle>
): Promise<WebRtcCheckResult> {
  const stunServer = options.stunServer ?? 'stun.l.google.com:19302'
  const gatherTimeoutMs = Math.min(15000, Math.max(2000, options.gatherTimeoutMs ?? 8000))
  const startedAt = Date.now()
  const base = {
    ok: false,
    public_ips: [] as string[],
    host_mdns_count: 0,
    local_ips: [] as string[],
    stun_server: stunServer,
    browser: '',
    latency_ms: 0,
    error_code: null as string | null,
    error_message: null as string | null,
    checked_at: new Date().toISOString()
  }
  const executablePath = options.executablePath ?? pickChromiumExecutable(db)
  if (!executablePath) {
    return {
      ...base,
      latency_ms: Date.now() - startedAt,
      error_code: 'BROWSER_NOT_FOUND',
      error_message: '未找到可用的 Chromium 系浏览器，无法执行 WebRTC 检测'
    }
  }
  base.browser = executablePath
  let handle: StartHandle | null = null
  try {
    handle = await (spawner ?? startTempChromium)(executablePath)
    // 1. 新建页面 target
    const newTargetRes = await fetch(`http://127.0.0.1:${handle.port}/json/new?about:blank`, {
      method: 'PUT'
    })
    if (!newTargetRes.ok) {
      throw new Error(`无法创建检测页面（HTTP ${newTargetRes.status}）`)
    }
    const target = (await newTargetRes.json()) as { webSocketDebuggerUrl: string }
    // 2. CDP 连接并执行收集脚本
    const ws = new (globalThis as unknown as { WebSocket: new (url: string) => MiniWebSocket }).WebSocket(
      target.webSocketDebuggerUrl
    )
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', () => reject(new Error('CDP WebSocket 连接失败')))
    })
    const rawCandidates = await new Promise<string[]>((resolve) => {
      let msgId = 0
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data)) as {
          id?: number
          result?: { result?: { value?: unknown } }
        }
        if (msg.id !== undefined && msg.result) {
          const value = msg.result.result?.value
          if (Array.isArray(value)) resolve(value.map(String))
          else resolve([])
        }
      })
      const send = JSON.stringify({
        id: ++msgId,
        method: 'Runtime.evaluate',
        params: {
          expression: GATHER_SCRIPT(stunServer, gatherTimeoutMs),
          awaitPromise: true,
          returnByValue: true
        }
      })
      ws.send(send)
      setTimeout(() => resolve([]), gatherTimeoutMs + 3000)
    })
    ws.close()
    // 3. 解析候选
    const parsed = rawCandidates
      .filter((c) => !c.startsWith('ERROR:'))
      .map(parseCandidate)
      .filter((c): c is CandidateInfo => c !== null)
    const publicIps = new Set<string>()
    const localIps = new Set<string>()
    let mdnsCount = 0
    for (const candidate of parsed) {
      if (candidate.typ === 'srflx') {
        // srflx 的 raddr 可能带相关地址，主候选地址即公网映射 IP
        if (candidate.address && !candidate.address.endsWith('.local')) {
          publicIps.add(candidate.address)
        }
      } else if (candidate.typ === 'host') {
        if (candidate.address.endsWith('.local')) {
          mdnsCount++
        } else if (candidate.address) {
          localIps.add(candidate.address)
        }
      }
    }
    return {
      ...base,
      ok: true,
      public_ips: [...publicIps],
      host_mdns_count: mdnsCount,
      local_ips: [...localIps],
      latency_ms: Date.now() - startedAt
    }
  } catch (error) {
    return {
      ...base,
      latency_ms: Date.now() - startedAt,
      error_code: 'WEBRTC_CHECK_FAILED',
      error_message: error instanceof Error ? error.message : String(error)
    }
  } finally {
    handle?.cleanup()
  }
}
