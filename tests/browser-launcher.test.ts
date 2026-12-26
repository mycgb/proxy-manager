/** TASK 06 测试：启动计划生成 / Firefox prefs / 端口分配。 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildLaunchPlan,
  prepareFirefoxProfile,
  toEndpoint,
  type ProxyEndpoint
} from '../electron/browsers/launcher'

const HTTP_PROXY: ProxyEndpoint = { protocol: 'http', host: '127.0.0.1', port: 21001, hasCredentials: false }
const SOCKS5_PROXY: ProxyEndpoint = { protocol: 'socks5', host: '10.0.0.8', port: 1080, hasCredentials: true }

describe('buildLaunchPlan（Chromium 系）', () => {
  it('绑定代理时生成 --proxy-server 与 <-loopback> 穿透参数', () => {
    const plan = buildLaunchPlan({
      browserType: 'chrome',
      executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
      profilePath: 'D:/profiles/abc',
      proxy: HTTP_PROXY,
      startUrl: 'http://example.com'
    })
    expect(plan.firefoxPrefs).toBeNull()
    expect(plan.args).toContain('--user-data-dir=D:/profiles/abc')
    expect(plan.args).toContain('--proxy-server=http://127.0.0.1:21001')
    expect(plan.args).toContain('--proxy-bypass-list=<-loopback>')
    expect(plan.args).toContain('--no-first-run')
    expect(plan.args).toContain('http://example.com')
    expect(plan.warning).toBeNull()
  })

  it('未绑定代理时显式 --no-proxy-server', () => {
    const plan = buildLaunchPlan({
      browserType: 'edge',
      executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      profilePath: 'D:/profiles/e1',
      proxy: null
    })
    expect(plan.args).toContain('--no-proxy-server')
    expect(plan.args.some((arg) => arg.startsWith('--proxy-server'))).toBe(false)
  })

  it('协议映射：socks5 → socks5://，socks4a → socks4://', () => {
    const plan5 = buildLaunchPlan({
      browserType: 'chrome', executablePath: 'x', profilePath: 'p',
      proxy: SOCKS5_PROXY
    })
    expect(plan5.args).toContain('--proxy-server=socks5://10.0.0.8:1080')
    expect(plan5.warning).toContain('认证框')
    const plan4 = buildLaunchPlan({
      browserType: 'chrome', executablePath: 'x', profilePath: 'p',
      proxy: { protocol: 'socks4a', host: 'h', port: 1, hasCredentials: false }
    })
    expect(plan4.args).toContain('--proxy-server=socks4://h:1')
  })

  it('不支持的协议抛错', () => {
    expect(() =>
      buildLaunchPlan({
        browserType: 'chrome', executablePath: 'x', profilePath: 'p',
        proxy: { protocol: 'quic', host: 'h', port: 1, hasCredentials: false }
      })
    ).toThrow('不支持的代理协议')
  })
})

describe('buildLaunchPlan（Firefox）', () => {
  it('HTTP 上游生成 prefs.js 且 DNS 不泄漏配置完整', () => {
    const plan = buildLaunchPlan({
      browserType: 'firefox',
      executablePath: 'C:/Program Files/Mozilla Firefox/firefox.exe',
      profilePath: 'D:/profiles/ff1',
      proxy: HTTP_PROXY
    })
    expect(plan.firefoxPrefs).not.toBeNull()
    expect(plan.args).toContain('-profile')
    expect(plan.args).toContain('D:/profiles/ff1')
    expect(plan.args).toContain('-no-remote')
    const prefs = plan.firefoxPrefs as string
    expect(prefs).toContain('network.proxy.type", 1')
    expect(prefs).toContain('network.proxy.http", "127.0.0.1"')
    expect(prefs).toContain('network.proxy.http_port", 21001')
    expect(prefs).toContain('network.proxy.ssl_port", 21001')
    expect(prefs).not.toContain('socks_remote_dns')
    expect(plan.warning).toBeNull()
  })

  it('SOCKS5 上游写 socks 配置并强制远程 DNS', () => {
    const plan = buildLaunchPlan({
      browserType: 'firefox',
      executablePath: 'x', profilePath: 'p',
      proxy: SOCKS5_PROXY
    })
    const prefs = plan.firefoxPrefs as string
    expect(prefs).toContain('network.proxy.socks", "10.0.0.8"')
    expect(prefs).toContain('network.proxy.socks_port", 1080')
    expect(prefs).toContain('network.proxy.socks_version", 5')
    expect(prefs).toContain('network.proxy.socks_remote_dns", true')
    expect(plan.warning).toContain('认证框')
  })

  it('direct 模式写 network.proxy.type = 0', () => {
    const plan = buildLaunchPlan({
      browserType: 'firefox', executablePath: 'x', profilePath: 'p', proxy: null
    })
    expect(plan.firefoxPrefs).toContain('network.proxy.type", 0')
  })
})

describe('prepareFirefoxProfile', () => {
  it('创建 profile 目录并写入 prefs.js', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-ff-'))
    const profilePath = join(dir, 'profile-x')
    prepareFirefoxProfile(profilePath, 'user_pref("network.proxy.type", 1);\n')
    expect(existsSync(join(profilePath, 'prefs.js'))).toBe(true)
    expect(readFileSync(join(profilePath, 'prefs.js'), 'utf8')).toContain('network.proxy.type')
    // null 不创建目录
    prepareFirefoxProfile(join(dir, 'never'), null)
    expect(existsSync(join(dir, 'never'))).toBe(false)
  })
})

describe('toEndpoint', () => {
  it('映射 has_credentials 且不含凭据明文', () => {
    const endpoint = toEndpoint({ protocol: 'http', host: 'h', port: 1, has_credentials: true })
    expect(endpoint).toEqual({ protocol: 'http', host: 'h', port: 1, hasCredentials: true })
    expect(Object.values(endpoint)).not.toContain(expect.stringMatching(/pass|user/i))
    expect(toEndpoint({ protocol: 'socks5', host: 'h', port: 2 }).hasCredentials).toBe(false)
  })
})
