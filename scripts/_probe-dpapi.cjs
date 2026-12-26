// 临时验证脚本：Node 子进程调用 PowerShell DPAPI 加解密往返
const { spawnSync } = require('node:child_process')

const PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$in = [Console]::In.ReadToEnd()
$enc = [Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect(
  [Text.Encoding]::UTF8.GetBytes($in), $null,
  [System.Security.Cryptography.DataProtectionScope]::CurrentUser))
Write-Output $enc
`

const result = spawnSync(
  'powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
  { input: 'secret-dpapi-test-42', encoding: 'utf8', timeout: 20000 }
)

if (result.error) {
  console.log('SPAWN_ERROR', result.error.message)
  process.exit(1)
}
console.log('status=', result.status)
const enc = (result.stdout || '').trim()
console.log('enc_head=', enc.slice(0, 24), 'len=', enc.length)

const PS_DECRYPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$in = [Console]::In.ReadToEnd()
$bytes = [Convert]::FromBase64String($in.Trim())
$dec = [Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect(
  $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser))
Write-Output $dec
`
const dec = spawnSync(
  'powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command', PS_DECRYPT],
  { input: enc, encoding: 'utf8', timeout: 20000 }
)
console.log('dec_status=', dec.status, 'decrypted=', JSON.stringify((dec.stdout || '').trim()))
console.log('roundtrip_ok=', (dec.stdout || '').trim() === 'secret-dpapi-test-42')
