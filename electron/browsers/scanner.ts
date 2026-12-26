/** 浏览器扫描（TASK 06）：Windows 常见安装路径 + 注册表 App Paths 回退。 */
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join } from 'node:path'

export type BrowserType = 'chrome' | 'edge' | 'firefox' | 'brave'

export interface ScanCandidate {
  browser_type: BrowserType
  name: string
  executable_path: string
}

const TYPE_LABELS: Record<BrowserType, string> = {
  chrome: 'Google Chrome',
  edge: 'Microsoft Edge',
  firefox: 'Mozilla Firefox',
  brave: 'Brave'
}

/** 各浏览器的常见可执行文件相对路径。 */
const CANDIDATE_EXES: Array<{ type: BrowserType; exe: string; registryKey: string }> = [
  { type: 'chrome', exe: 'Google\\Chrome\\Application\\chrome.exe', registryKey: 'chrome.exe' },
  { type: 'edge', exe: 'Microsoft\\Edge\\Application\\msedge.exe', registryKey: 'msedge.exe' },
  { type: 'firefox', exe: 'Mozilla Firefox\\firefox.exe', registryKey: 'firefox.exe' },
  { type: 'brave', exe: 'BraveSoftware\\Brave-Browser\\Application\\brave.exe', registryKey: 'brave.exe' }
]

/** 常见根目录（存在才拼）。 */
function roots(): string[] {
  const env = process.env
  const list = [
    env['ProgramFiles'],
    env['ProgramFiles(x86)'],
    env['LOCALAPPDATA'],
    env['ProgramW6432']
  ]
  return list.filter((value): value is string => typeof value === 'string' && value.length > 0)
}

/** 文件系统扫描。 */
function scanFilesystem(): ScanCandidate[] {
  const found: ScanCandidate[] = []
  for (const { type, exe } of CANDIDATE_EXES) {
    for (const root of roots()) {
      const full = join(root, exe)
      if (existsSync(full)) {
        found.push({ browser_type: type, name: TYPE_LABELS[type], executable_path: full })
        break
      }
    }
  }
  return found
}

/** 注册表 App Paths 回退（ HKLM / HKCU ）。运行环境非沙箱时可用。 */
function scanRegistryAsync(): Promise<ScanCandidate[]> {
  return new Promise((resolve) => {
    const hives = ['HKLM', 'HKCU']
    let pending = CANDIDATE_EXES.length * hives.length
    const results: ScanCandidate[] = []
    let settled = false

    const finish = (): void => {
      if (!settled) {
        settled = true
        resolve(results)
      }
    }
    // 注册表查询最多等 3 秒
    const timer = setTimeout(finish, 3000)
    timer.unref?.()

    for (const { type, registryKey } of CANDIDATE_EXES) {
      for (const hive of hives) {
        const key = `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${registryKey}`
        let request: ReturnType<typeof execFile>
        try {
          request = execFile('reg', ['query', key, '/ve'], { timeout: 2500 }, (error, stdout) => {
            try {
              if (!error) {
                const match = /REG_SZ\s+(\S.+\.(?:exe|EXE))\s*$/.exec(stdout)
                if (match?.[1] && existsSync(match[1].trim())) {
                  const path = match[1].trim()
                  if (!results.some((item) => item.browser_type === type)) {
                    results.push({ browser_type: type, name: TYPE_LABELS[type], executable_path: path })
                  }
                }
              }
            } finally {
              pending -= 1
              if (pending === 0) finish()
            }
          })
        } catch {
          // spawn 失败（权限受限/无 reg）：跳过注册表回退，只依赖文件系统扫描
          pending -= 1
          if (pending === 0) finish()
          continue
        }
        request.unref?.()
      }
    }
  })
}

/** 扫描本机已安装浏览器：先文件系统，缺的再用注册表补。 */
export async function scanBrowsers(): Promise<ScanCandidate[]> {
  const fsResults = scanFilesystem()
  const covered = new Set(fsResults.map((item) => item.browser_type))
  const missing = CANDIDATE_EXES.filter((item) => !covered.has(item.type))
  if (missing.length === 0) return fsResults

  // 仅 Windows 有注册表
  if (process.platform !== 'win32') return fsResults
  const regResults = await scanRegistryAsync()
  for (const item of regResults) {
    if (!covered.has(item.browser_type)) {
      fsResults.push(item)
      covered.add(item.browser_type)
    }
  }
  return fsResults
}
