# 命令与事件接口（TASK 04/05/10 状态）

## 统一返回结构

```ts
type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } }
```

时间统一 RFC 3339 字符串，ID 使用 UUID，枚举使用 snake_case。
渲染进程通过 `window.api.invoke<T>(command, args)` 调用；主进程 `ipcMain.handle('app:invoke')` 分发。

## 已注册命令

| 命令 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `app_info` | 无 | `AppInfo` 快照 + `commands` + `uptimeSeconds` | 真实运行环境信息 |
| `settings_get` | `{ key }` | `{ key, value }` | 读 app_settings |
| `settings_set` | `{ key, value }` | `{ key, value, updated_at }` | 写 app_settings（upsert） |
| `settings_list` | 无 | `SettingItem[]` | 列出全部设置项 |

### TASK 02 — 代理数据管理（规格 §9.1）

| 命令 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `proxy_create` | `{ input }`（protocol/host/port 必填，username/password 可选） | `ProxyRecord` | 相同 protocol+host+port 拒绝；凭据只进密钥库 |
| `proxy_update` | `{ id, input }`（部分字段） | `ProxyRecord` | 合并旧值全量校验；`password: ''` 或 `null` 清除凭据 |
| `proxy_delete` | `{ id }` | `{ deleted }` | 被路由/活跃会话引用时返回 `PROXY_IN_USE`；同步删除密钥库凭据 |
| `proxy_batch_delete` | `{ ids }`（≤500） | `{ deleted, skipped[] }` | 逐条返回跳过原因 |
| `proxy_list` | `{ filter?, pagination?, sort? }` | `PageResult<ProxyRecord>` | filter: protocol/status/group_id/country/keyword；sort: `{ field, direction }`，全库 SQL 排序（白名单：name/protocol/host/port/has_credentials/status/latency_ms/exit_ip/group_name/country/remark/created_at/last_checked_at，direction=asc/desc；可空列空值固定末尾） |
| `proxy_get` | `{ id }` | `ProxyRecord` | 不存在返回 `PROXY_NOT_FOUND` |
| `proxy_import` | `{ format: txt/csv/json, content, group_id?, source_id? }` | `{ total, created, skipped, issues[], created_ids[] }` | 文件内与库内按 endpoint 去重；密码写入密钥库 |
| `proxy_export` | `{ ids?, format, include_credentials? }` | `{ filename, mime, content, count }` | 默认不含任何凭据；`include_credentials=true` 仅含用户名，**密码永不导出**（规格 §8.3） |
| `proxy_group_list` | 无 | `ProxyGroup[]`（含 proxy_count） | |
| `proxy_group_create` | `{ name, color?, sort_order? }` | `ProxyGroup` | 名称唯一；color 为 `#RRGGBB` |
| `proxy_group_update` | `{ id, name?, color?, sort_order? }` | `ProxyGroup` | |
| `proxy_group_delete` | `{ id }` | `{ deleted, unbound_proxies }` | 显式解绑组内代理（不删除代理，规格 §8.2） |

`ProxyRecord` 含 `has_credentials`（布尔）与 `group_name`，不含任何凭据明文。

### TASK 08 — 代理来源采集（规格 §9.4）

| 命令 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `source_create` | `{ name, source_type: website/api/file, url?, method?, headers?, body_template?, parser_config?, schedule?, enabled? }` | `SourceRecord` | URL 仅 http/https；创建时即拦截私网/内部主机名（`SSRF_BLOCKED`）；headers 值支持 `cred:<uuid>` 凭据引用 |
| `source_update` | `{ id, ...部分字段 }` | `SourceRecord` | 合并旧值校验；schedule 变更后自动重排定时器 |
| `source_delete` | `{ id }` | `{ id, deleted }` | 同步删除该来源全部采集历史并停止运行中任务 |
| `source_list` | 无 | `SourceRecord[]` | 含 `next_run_at`（启用 + interval 时） |
| `source_test` | `{ id }` | `SourceFetchSummary` | 真实抓取 + 解析，**不入库**；历史 trigger=test |
| `source_run` | `{ id, cache_bust?, sync_mode? }` | `SourceFetchSummary` | 抓取 + 解析 + 入库（`source_id` 标记来源）；`cache_bust=true` 仅本次请求追加 `_cb` 时间戳绕过 CDN 缓存、不改库中 URL；`sync_mode=dedup_replace` 按 `host:port` 去重（优先 socks5 > socks4 > http）、合并库内历史多协议重复、清理过期节点（保护凭据/分组/备注/可用/在用路由），返回 `items_removed`；运行中重复调用返回 `SOURCE_ALREADY_RUNNING` |
| `source_stop` | `{ id }` | `{ id, stopped }` | AbortController 取消运行中抓取并清除定时器 |
| `source_history` | `{ id, pagination? }` | `{ total, items: FetchHistoryRecord[] }` | 状态 success/partial/failed/blocked，含 http_status/bytes/final_url/各项计数/error_code |
| `source_import_file` | `{ path, format: auto/txt/csv/json }` | `{ total, imported, duplicate, invalid, issues[] }` | 文件 ≤2MB；不入库来源（source_id 为空），历史以 `local` 记录 |

安全约束（规格 §2.5）：抓取每一跳重定向都重新做 SSRF 校验（DNS 全解析逐 IP 校验、防 rebinding 钉 IP 连接、
默认拒绝 localhost/私网/链路本地（含云元数据 169.254.169.254）/CGNAT/组播/保留段/IPv4-mapped IPv6）；
限制重定向 ≤3、总超时 20s、响应 ≤2MB；跨源重定向丢弃 Authorization/Cookie 等敏感头。
采集历史落 `source_fetch_history`（migration 002），验收项「采集结果可追踪」由该表保证。

规格 §9 全部命令已注册完毕（TASK 01–10）：唯一未实现的是规格中的全局 `proxy_switch`（本实现以
`local_proxy_switch` / `browser_bind_proxy` 的实例级路由取代，语义更精确）。

### TASK 06 — 浏览器管理（规格 §9.3）

| 命令 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `browser_scan` | 无 | `ScanCandidate[]` | 文件系统扫描 + 注册表 App Paths 回退（chrome/edge/firefox/brave） |
| `browser_add` | `{ name, browser_type, executable_path, profile_path?, local_port?, proxy_mode?, require_proxy?, enabled? }` | `BrowserInstanceRecord` | 可执行文件必须存在；端口自动分配（21000-21999 TCP 探测 + 排除已占用）；默认受管 Profile 目录 `userData/profiles/<id>` |
| `browser_update` | `{ id, ...部分字段 }` | `BrowserInstanceRecord` | 运行中禁止修改；端口冲突返回 `PORT_IN_USE` |
| `browser_delete` | `{ id }` | `{ id, deleted }` | 运行中禁止删除；受管 Profile 目录一并清理，用户自选目录不动 |
| `browser_list` | 无 | `BrowserInstanceRecord[]` | 含绑定代理、路由 generation、运行状态（pid/uptime） |
| `browser_profile_create` | `{ browser_id, input: { name } }` | `BrowserInstanceRecord` | 派生同类型实例（同 exe，全新 Profile + 独立端口） |
| `browser_profile_delete` | `{ instance_id }` | `{ id, deleted }` | 本模型下每个实例即一个 Profile，语义同 browser_delete |
| `browser_start` | `{ instance_id, url? }` | `{ instance_id, pid, started_at, proxy_used, degraded?, warning }` | require_proxy 实例未绑代理拒绝启动（禁止静默直连）；Chromium 传 `--proxy-server` + `<-loopback>`；Firefox 写 prefs.js；检测到沙箱特征崩溃（退出码 0x80000003）自动降级 `--no-sandbox` 重启并置 `degraded=true` |
| `browser_stop` | `{ instance_id }` | `{ instance_id, stopped, uptime_seconds }` | taskkill /T /F 结束进程树 |
| `browser_bind_proxy` | `{ instance_id, proxy_id, expected_generation }` | `BrowserInstanceRecord` | 乐观并发，过期返回 `ROUTE_VERSION_CONFLICT`；generation 递增 |
| `browser_unbind_proxy` | `{ instance_id, expected_generation }` | `BrowserInstanceRecord` | 解绑后 mode=direct |
| `browser_get_status` | `{ instance_id }` | `BrowserInstanceRecord` | 内存登记 + pid 存活探测双确认 |

安全约束：`require_proxy=1`（默认）且模式非 direct 时，未绑定代理禁止启动（规格设计原则
「禁止未经授权静默直连」）；凭据不进启动参数，Chromium/Firefox 均会弹原生认证框处理。

### TASK 04/05 — 本地代理服务与路由热切换（规格 §9.2 / §5）

| 命令 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `local_proxy_start` | `{ instance_id, limits? }` | `LocalProxyStatusData` | 为浏览器实例启动本地 HTTP 代理 listener（host:port 来自实例 `local_host/local_port`）；`limits` 可覆盖 maxConnectionsPerInstance/maxConnectionsGlobal/headerMaxBytes/connectTimeoutMs/idleTimeoutMs |
| `local_proxy_stop` | `{ instance_id }` | `LocalProxyStatusData` | 停止 listener 并断开活跃连接 |
| `local_proxy_restart` | `{ instance_id, limits? }` | `LocalProxyStatusData` | 重启 listener（实例改端口后使用） |
| `local_proxy_list` | 无 | `LocalProxyStatusData[]` | 全部实例的 listener 快照（未运行的如实 running=false） |
| `local_proxy_status` | `{ instance_id }` | `LocalProxyStatusData` | 单实例 listener 快照（连接数/累计字节/started_at/last_error） |
| `local_proxy_switch` | `{ instance_id, proxy_id, expected_generation }` | 绑定快照 | 热切换上游代理；`expected_generation` 不匹配 → `ROUTE_VERSION_CONFLICT`；发出 `proxy:switched` + `route:changed` 事件 |
| `local_proxy_set_mode` | `{ instance_id, mode: direct/manual/auto, expected_generation?, auto_failover?, failover_candidates? }` | 绑定快照 | 切直连/手动/自动；manual 前须先 switch 绑代理；候选去重，特殊值仅允许 `'direct'`（用户显式允许直连兜底） |
| `local_proxy_get_binding` | `{ instance_id }` | `{ instance, route, proxy, listener }` | 实例当前路由绑定完整快照 |
| `local_proxy_connections` | `{ instance_id }` | `{ connections: ConnectionSnapshot[] }` | 活跃连接明细（远端地址、上游、字节、建立时间） |

引擎实现（`electron/localproxy/server.ts`，Node 主进程，规格 §6.2）：
- 每实例一个独立 listener（`net.createServer`），端口互不影响，**一个实例的启停/切换不影响其它实例**。
- 协议：CONNECT 隧道 + absolute-form 普通转发；重写 Host/Connection/Proxy-Authorization 头
  （超限返回 431 `headerMaxBytes`）；头解析异常返回 400。
- 上游连接复用 TASK 03 五协议握手（`electron/proxies/endpoint.ts` 共享），凭据从密钥库解出后仅在内存使用。
- require_proxy 硬约束：实例要求强制代理且无可用上游 → 503 阻断 + `connection_blocked` 事件落
  `network_events`，**绝不静默直连**；候选 `'direct'` 仅在 `require_proxy=0` 时生效。
- 流量落库：连接开始写 `proxy_sessions`（active），结束 UPDATE 并写一行 `traffic_statistics`
  （bytes_up/bytes_down 真实计数）；`monitor:traffic` 事件 2s 节流推送。
- 热切换语义：每条**新**连接实时 `resolveRoute`；已建立连接保留原上游直到自然结束。
- 故障转移：mode=auto 且 auto_failover 开启时，上游连不上按 `failover_candidates_json`（migration 005）顺序逐候选重试。

TASK 05 路由隔离（规格 §5）：`proxy_routes` 表以 `instance_id` 为单位保存 mode/proxy_id/generation/
auto_failover/failover_candidates；generation 乐观并发（写入不匹配 → `ROUTE_VERSION_CONFLICT`）。

`browser_start` 集成：listener 运行中的实例浏览器只指向 `http://127.0.0.1:<port>`（上游凭据不出主进程，
浏览器侧无认证弹窗）；require_proxy 守卫在 listener 运行时由转发层兜底。

### TASK 10 — 自动化定时检测（规格 §8.1 automation_tasks）

| 命令 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `automation_task_create` | `{ name, config: { scope, interval_minutes, detect_exit_ip?, timeout_ms?, failover_dead?, group_id? / proxy_ids? }, enabled? }` | `AutomationTaskRecord` | 配置入口即校验：scope ∈ all/group/ids；interval 1–10080 分钟；timeout 1000–60000ms；group_id/proxy_ids 必须存在，否则 `INVALID_ARGUMENT` |
| `automation_task_update` | `{ id, name?, config?, enabled? }` | `AutomationTaskRecord` | 部分更新，config 变更后重排定时器 |
| `automation_task_delete` | `{ id }` | `{ id, deleted }` | 删除任务并清除定时器 |
| `automation_task_list` | 无 | `AutomationTaskRecord[]` | 含 next_run_at/last_run_at/last_status |
| `automation_task_run_now` | `{ id }` | `AutomationRunSummary` | 立即执行（trigger=manual）；运行中重复调用拒绝 |

调度器（`electron/automation/scheduler.ts`，规格 §8.1/§11）：
- `periodic_check` 任务按 interval 定时执行：scope=all/group/ids 圈定代理 → 并发 5 真实 `checkProxy`
  → 结果落 `proxy_check_history` 并更新 `proxies` 状态。
- 死亡节点处理：`failover_dead=true`（默认）时，扫出绑定该死亡代理的路由 → mode=auto 且开启
  failover 的实例按候选顺序故障转移（候选也需存活校验）；候选 `'direct'` 仅 `require_proxy=0` 实例可用；
  无法转移时保持绑定并告警，**不改绑后静默直连**。
- 执行摘要 `AutomationRunSummary`：`{ taskId, trigger, checked, alive, dead, failed, switched, startedAt, finishedAt, durationMs }`；
  运行完成刷新 `next_run_at/last_run_at/last_status`。
- 应用退出 `disposeAutomationScheduler()` 清理全部定时器。

### TASK 10 — 打包与发布状态（如实标注）

- `npm run dist:win`（electron-builder NSIS）已在本机验证：产出
  `release/ProxyManager-Setup-2.0.0.exe`（约 82MB）+ blockmap；win-unpacked 冒烟通过
  （`app_started: version 2.0.0 / schema 5 / commands 68`）。
- `dist:mac`（dmg）/ `dist:linux`（AppImage）配置已声明，**本机（Windows）未构建验证**。
- 代码签名：**未实现**——当前无签名证书，构建日志明确 `no code signing certificate configured, signing is skipped`；
  安装包会触发系统 SmartScreen 提示。
- 自动升级：**未实现**——未接入 electron-updater，blockmap 已生成但不作为升级通道使用。

## 凭据密钥库（TASK 02）

- 接口 `CredentialStore`：`set/get/delete/has`，实现在 `electron/security/credentials.ts`。
- Windows：DPAPI（CurrentUser，PowerShell ProtectedData），vault 文件 `userData/vault/credentials.vault.json`，原子写入；解密结果进程内缓存。
- macOS：Keychain（`security` CLI）；Linux：Secret Service（`secret-tool` CLI）。两者在本机未验证（仅 Windows 环境实现），接入时需按平台回归。
- SQLite 仅存 `credential_ref`（`cred:<uuid>`）；日志、错误、导出文件不含密码。

### TASK 07 — 系统代理（规格 §9.6）

| 命令 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `system_proxy_get` | 无 | `SystemProxyStatus` | 平台支持声明 + 当前系统配置快照（可核验）+ 记录（enabled/upstream/generation/has_backup）+ `recovery_required`（异常退出残留检测）+ `drift`（用户外部改动检测） |
| `system_proxy_enable` | `{ proxy_id, expected_generation, bypass? }` | `{ record, backup_summary }` | 修改前强制读快照存 `backup_json`；代理不得带凭据/不得为 https 上游（系统代理层无法认证/TLS 握手，`INVALID_PROXY_CONFIG`）；写入失败权限类错误返回 `SYSTEM_PROXY_PERMISSION_DENIED`；路由统一实例标识 `instance_id='system'`，generation 乐观并发 |
| `system_proxy_switch` | `{ proxy_id, expected_generation }` | `{ record }` | 仅启用状态可用；重写平台设置并更新 `written_json` |
| `system_proxy_disable` | `{ expected_generation? }` | `{ record, restored_summary }` | 用备份恢复原始配置，清空 backup/written/session；备份缺失返回 `SYSTEM_PROXY_BACKUP_MISSING` |
| `system_proxy_backup` | 无 | `{ snapshot, taken_at }` | 启用期间拒绝（防止把经代理状态覆盖成"原始"快照） |
| `system_proxy_restore` | `{ force?, expected_generation? }` | `{ restored, was_enabled, drift, drift_fields, backup_summary }` 或 `{ needs_confirm: true, drift_fields, message }` | 检测到用户运行期间手动改过设置时先返回 `needs_confirm` 等前端确认，`force=true` 才覆盖；恢复只写回快照记录的字段 |

平台实现（`electron/systemproxy/platform.ts`）：
- Windows：WinINET 用户级键 `HKCU\...\Internet Settings`（ProxyEnable/ProxyServer/ProxyOverride/AutoConfigURL）。reg.exe 优先，EPERM 时自动降级 PowerShell cmdlets（Get/New/Remove-ItemProperty），写入后经 `InternetSetOption` 广播刷新（尽力而为）。
- macOS：`networksetup` 按网络服务读写 Web/安全 Web/SOCKS/PAC（本机未验证，接入需回归）。
- Linux：仅 GNOME 家族 `gsettings org.gnome.system.proxy`，不宣称兼容其他桌面。
- 启用会写 `enable_session_id`（migration 003）；应用正常退出时 `restoreSystemProxyOnExit` 自动恢复原始配置（在 lifecycle 关库前执行）；异常退出残留靠下次启动 `recovery_required` 提示用户恢复。
- 测试辅助环境变量：`PROXY_MANAGER_SYSTEM_PROXY_KEY`（指向临时注册表键）、`PROXY_MANAGER_SYSTEM_PROXY_FAKE=1`（内存平台，跑通命令流程）。生产不设置，走真实平台。

### TASK 03 — 协议适配与检测（规格 §9.1）

| 命令 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `proxy_test` | `{ proxy_id, options? }` | `{ result: ProxyCheckResult }` | 单条真实检测：真实握手 + 可选网站访问校验 / 出口 IP 请求；结果落 `proxy_check_history` 并更新 `proxies` 状态字段。`options`：`timeout_ms`（200–60000，默认 10000）、`detect_exit_ip`（默认 true）、`exit_ip_endpoint`（默认 `http://api.ipify.org/`）、`verify_url`（http/https 检测网站，设置后必须真实 GET 且 HTTP 2xx/3xx 才标可用）、`verify_keyword`（可选，响应体必须包含的预期关键字，用于拦截代理伪造的 200 页面） |
| `proxy_batch_test` | `{ ids, options?, concurrency? }` | `{ results, summary }` | 批量检测，`concurrency` 1–50 默认 5；单条失败不中断批次（凭据缺失/协议非法按 dead 记录）；ids 含未知代理 → `PROXY_NOT_FOUND`（不部分执行） |

`ProxyCheckResult`：`{ proxyId, status: alive|dead, latencyMs, targetRttMs, exitIp, exitIpEndpoint, verifyUrl, verifyStatusCode, errorCode, errorMessage, checkedAt }`。

延迟口径（明确记录）：
- 未设置 `verify_url`：`latency_ms` = TCP 建连 + 代理协议握手（到目标连通确认为止），不含目标 HTTP 往返；`target_rtt_ms` = 通过代理对出口 IP 端点的一次真实 HTTP 请求往返（仅 `detect_exit_ip` 且成功时有值）。出口 IP 必须来自真实检测请求结果（支持 chunked 解码），检测失败时 `status` 仍为 alive，`exit_ip=null` 并标注 `errorCode`；不得虚构。
- 设置 `verify_url`：`latency_ms` = 握手 + 网站 HTTP 往返总耗时，`target_rtt_ms` = 网站 HTTP 往返；握手成功但网站访问超时、非 2xx/3xx、或不含 `verify_keyword` 时一律 `status='dead'`（并清空 `proxies.latency_ms/exit_ip`），`verifyStatusCode` 如实记录真实 HTTP 状态码。代理管理页默认 `http://www.baidu.com/` + 关键字「百度」，设置保存在 localStorage。

协议实现（`electron/proxies/checker/handshake.ts`，node:net/tls 原始握手）：
- HTTP/HTTPS：CONNECT（HTTPS 先对代理做 TLS；检测场景默认不校验上游证书，兼容自签）；`Proxy-Authorization: Basic` 认证；401/407 → `AUTH_FAILED`，5xx → `UPSTREAM_UNREACHABLE`，其余非 2xx → `INVALID_PROXY_CONFIG`。
- SOCKS4：目标本地解析 IPv4 后发请求（域名解析失败 → `UPSTREAM_UNREACHABLE`）；回包 0x92/0x93 → `AUTH_FAILED`，0x91 → `UPSTREAM_UNREACHABLE`。
- SOCKS4a：域名以 0.0.0.x 占位 + 域名段透传给代理解析。
- SOCKS5：方法协商（有凭据时提供 0x02+0x00）→ RFC1929 子协商 → CONNECT（IPv4/域名/IPv6 编码）；0xFF 或认证状态非 0 → `AUTH_FAILED`；REP 0x02/0x07/0x08 → `INVALID_PROXY_CONFIG`；0x06 → `UPSTREAM_TIMEOUT`；其余非 0 → `UPSTREAM_UNREACHABLE`；坏版本 → `INVALID_PROXY_CONFIG`。
- 凭据经密钥库解出后仅在内存使用；日志与错误信息永不包含凭据。
- 落库：alive + detect_exit_ip → `proxy_check_history` 写 protocol/latency/exit_ip 三行；dead → 只写 protocol 一行（error_code/message 脱敏）；dead 时清空 `proxies.latency_ms/exit_ip`，alive 时更新。

测试辅助：`setProxyCheckConnectFactoryForTest`（与 `setPlatformForTest` 同模式，注入内存建连工厂，生产不调用即走真实网络）。本机安全策略会 RST vitest worker 内的真实 loopback socket，故协议单测用 `stream.duplexPair()` 内存管道对逐字节验证；真实 socket 端到端在 `scripts/e2e-t03.mjs`（node 直跑 + CDP）。

### TASK 09 — 监控中心（规格 §9.5 / §2.6）

| 命令 | 参数 | 返回 | 说明 |
|---|---|---|---|
| `monitor_overview` | 无 | `MonitorOverview` | 代理计数（total/alive/dead/unchecked）、浏览器实例计数与运行数、系统代理状态（来自 proxy_routes `instance_id='system'`）、流量聚合（空态如实标注）、活跃会话数、延迟均值/最近（口径标注）、最近 10 条事件、`checked_at` 时间戳 |
| `monitor_traffic` | `{ range, group_by }` | `{ rows, note, range, group_by }` | 聚合 `traffic_statistics`（本地代理实际转发字节）；`group_by` = instance/proxy/time；`range` = 1h/24h/7d/30d。TASK 04 落地后有真实写入方；listener 未运行时为空集 + note |
| `monitor_proxy_stats` | `{ proxy_id, range }` | `{ rows, proxy_name, note }` | 按代理的转发统计；代理不存在 → `PROXY_NOT_FOUND` |
| `monitor_browser_stats` | `{ instance_id, range }` | `{ rows, instance_name, note }` | 按实例的转发统计；实例不存在 → `INSTANCE_NOT_FOUND` |
| `monitor_latency` | `{ proxy_id, range }` | `{ rows, summary, basis }` | 延迟序列（仅 alive、`check_type` ∈ protocol/latency、含时间戳）+ 均值/最低/最高；口径 = TCP 建连 + 代理握手 |
| `monitor_exit_ip` | `{ proxy_id }` | `{ rows }` | 出口 IP 历史（`check_type='exit_ip'`，最新 100 条），含检测端点（migration 004 补 `exit_ip_endpoint` 列）与时间戳 |
| `monitor_dns_check` | `{ hosts? }` | `{ items, checked_at }` | 本机系统 DNS 真实解析（A/AAAA/CNAME + 耗时，node:dns），最多 10 个目标；结果落 `network_events` |
| `monitor_webrtc_check` | `{ stun_server?, executable_path? }` | `WebRtcCheckResult` | 临时 headless Chromium（`--remote-debugging-port=0` + DevToolsActivePort，失败自动 `--no-sandbox` 重试一次）+ CDP RTCPeerConnection 收集 ICE 候选：srflx → 公网 IP、host `.local` → mDNS 隐藏、host 真实 IP → 本地暴露；无可用浏览器 → `BROWSER_NOT_FOUND`；结果落 `network_events` |
| `monitor_history` | `{ filter, pagination }` | `{ rows, total, page, pageSize }` | `network_events` 分页查询；filter: severity/event_type/instance_id/proxy_id，按时间倒序 |

事件写入方（`electron/monitor/events.ts` recordNetworkEvent，全部脱敏后落库并广播）：
浏览器启动/停止（含沙箱降级 warning）、代理检测 alive/failed、系统代理启用/切换/禁用/恢复（含漂移 warning）、
来源采集 failed/blocked/partial、DNS/WebRTC 检测结果。
数据真实性（规格 §2.6）：流量仅统计 `traffic_statistics`（TASK 04 本地转发写入）；
所有返回值带时间戳；无数据如实为空，不生成虚构数值。

## 错误码

见 `electron/shared/errors.ts`，覆盖规格 §9.7 全部 12 个错误码，另加
`DB_ERROR` / `INTERNAL_ERROR` / `INVALID_ARGUMENT` 工程层补充，以及扩展码
`PROXY_IN_USE`（代理被路由/会话引用，删除被拒）、`PROXY_GROUP_NOT_FOUND`（分组不存在，TASK 02）、
`SOURCE_NOT_FOUND`（采集来源不存在）、`SOURCE_ALREADY_RUNNING`（来源已有运行中任务，TASK 08）、
`PORT_IN_USE` / `INSTANCE_NOT_FOUND` / `ROUTE_VERSION_CONFLICT`（TASK 05/06 路由与实例，
其中 `ROUTE_VERSION_CONFLICT` 在 TASK 05 热切换中同样生效）。

## 事件

`window.api.on(name, listener)` / `window.api.onAny(listener)`，payload 为
`{ eventId, timestamp, instanceId?, data }`，由主进程 `createLifecycle().emit()` 向所有窗口广播。

规格 §10 事件名常量定义于 `electron/shared/events.ts`。
TASK 01 主进程实际发出的为内部生命周期事件 `app:started` 与 `app:stopping`；
UI 断线重连后通过 `services/events.ts` + `useSnapshotOnReconnect` 重新拉取快照，不依赖事件补齐状态。
高频 `monitor:traffic` 类事件在 TASK 09 接入时需节流或批量推送。
