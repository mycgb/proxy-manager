# AGENTS.md — AI 编程协作约束

本文件是 `Proxy_Manager_V2_0_开发规格说明书.md` 第 15/19 章在本项目（Electron 技术栈）下的落地约定。
任何 AI 编程助手或开发人员在本仓库工作前必须阅读并遵守。

## 已授权的技术栈变更

用户于 2026-12-20 明确授权将规格基准由「Tauri 2 + React 19 + Rust」改为「Electron 35.7.5 + Vue 3 + TypeScript + Node 主进程」。
其余产品需求、安全要求、路由隔离、数据真实性、分阶段交付约束**继续有效**。

| 规格原定 | 本项目落地 |
|---|---|
| Tauri 2 | Electron 35.7.5（主进程承担系统能力） |
| React 19 | Vue 3.5 + TypeScript |
| Rust / Tokio / Hyper / Rustls | Node 22.16 主进程 `net` / `http` / `tls` / `crypto` |
| SQLx + SQLite | `node:sqlite` + `electron/database/migrations/*.sql` |
| Tracing | 结构化 JSON 日志 + 脱敏 |
| Zustand | Pinia |
| shadcn/ui | Tailwind CSS + 自写 Vue 组件 |
| TanStack Table (React) | 后续按需引入 `@tanstack/vue-table` |
| ECharts | 保留 |

## 强制约束

1. 不得再次擅自更换技术栈；如需变更必须先取得用户明确同意并更新本文件与 `docs/TECHNICAL_SPEC.md`。
2. 本地代理转发、协议握手、系统代理、采集器等核心逻辑**必须放在 Electron 主进程**，不得放进渲染进程。
3. 不得用模拟数据冒充真实代理状态、流量、延迟或出口 IP；不可用数据显示为空或未知。
4. 不得明文保存代理密码；凭据只进系统密钥库，SQLite 仅存 `credential_ref`。
5. 代理失败时不得静默回退直连；`require_proxy=true` 时无可用代理必须阻断并记录事件。
6. 不得把系统代理与浏览器代理混为一个全局开关。
7. 不得让一个浏览器实例的路由切换影响其它实例。
8. 每个功能必须有错误处理与测试（Vitest 单元测试 + 必要的集成测试）。
9. 所有 schema 变更必须提供 `.sql` migration 文件，禁止运行时拼接 DDL。
10. 不得一次性跳过所有阶段直接生成大量未经验证的代码；按第 14 章 TASK 顺序推进，每个任务开始前列出实施计划与验收标准。
11. 每个任务完成后执行 `npm run check`（typecheck + test + build）与相关验收脚本。
12. 平台不支持的能力必须明确标注为未实现，不得伪装为已完成。
13. 渲染进程只通过 `src/services/` 调用 IPC，不得直接访问 Node 能力或接触代理密码明文。
14. 统一 loading / empty / error / success 状态；高频事件节流；页面刷新后重新拉取真实快照。
15. 每个新软件必须保留「关于」页，展示公众号二维码与名称 **前沿软智**（图片放在项目资源目录，不硬编码绝对路径）。

## 交付报告格式

每个 TASK 完成后按规格 §19 输出：完成内容 / 新建文件 / 修改文件 / 关键实现说明 / 接口变更 / 数据库变更 / 执行的测试和结果 / 未解决问题与风险 / 下一任务计划。

## 当前状态

- TASK 01（工程初始化）已完成并通过本机验收。
- TASK 02（代理数据管理）已完成并通过本机验收：proxy_* / proxy_group_* 共 12 个命令、
  TXT/CSV/JSON 导入导出、凭据密钥库抽象（Windows DPAPI 已实测，macOS/Linux CLI 实现未本机验证）。
- TASK 08（代理来源采集）已完成并通过本机验收：source_* 共 9 个命令、SSRF 防护（逐跳复检 / 钉 IP 防 rebinding）、
  定时调度（interval）、采集历史（migration 002 `source_fetch_history`）、本地文件导入。
- TASK 06（浏览器管理）已完成并通过本机验收：browser_* 共 12 个命令、Windows 扫描（文件系统 + 注册表回退）、
  Chromium 启动器（--proxy-server + <-loopback>）、Firefox prefs.js 启动器、proxy_routes 乐观并发绑定、
  require_proxy 强制代理守卫。Chrome/Edge 真机验证通过（stub 代理流量证明）；**Firefox 未安装**，
  prefs 生成有单测覆盖但真机未验证。Chrome 沙箱在管理员 + Electron 父进程下崩溃（0x80000003），
  已实现自动降级 --no-sandbox 重启并告警（degraded 字段）。
- TASK 07（系统代理）已完成并通过本机验收：system_proxy_* 共 6 个命令、Windows 注册表读写
  （reg.exe 优先 / PowerShell cmdlets 降级）、启用前强制备份、恢复漂移确认、异常退出恢复检测
  （migration 003）、退出自动恢复钩子。本会话进程树被禁止写注册表（防代理劫持），e2e 用内存平台跑通；
  真实用户环境不受限。
- TASK 03（协议适配与检测）已完成并通过本机验收：proxy_test / proxy_batch_test、
  HTTP/HTTPS/SOCKS4/4a/5 原始握手 + 认证（`electron/proxies/checker/`）、错误分类
  （AUTH_FAILED / UPSTREAM_TIMEOUT / UPSTREAM_UNREACHABLE / INVALID_PROXY_CONFIG）、
  出口 IP 真实检测（默认 api.ipify.org，支持 chunked）、proxy_check_history 落库。
  e2e 用真实 socket mock（node 直跑）验证全部协议；vitest 内 loopback 被本机安全策略 RST，
  单测用 stream.duplexPair 内存管道对。
- TASK 09（监控中心）已完成并通过本机验收：monitor_* 共 9 个命令（overview/traffic/proxy_stats/
  browser_stats/latency/exit_ip/dns_check/webrtc_check/history）、network_events 事件基础设施
  （脱敏落库 + 广播，现有命令接入写入方）、DNS 真实解析（node:dns 可注入 resolver）、
  WebRTC 泄漏检测（临时 headless Chromium + CDP ICE 候选收集，`electron/monitor/`）、
  migration 004（proxy_check_history 补 exit_ip_endpoint 列）、Dashboard/Monitor/Logs 三页面。
  数据真实性：流量在 TASK 04 前空态如实标注；DNS/WebRTC e2e 真实执行通过。
- TASK 04（本地代理服务）已完成并通过本机验收：`electron/localproxy/` 引擎（CONNECT 隧道 +
  absolute-form 转发 + 头重写/431/400）、`local_proxy_*` 共 9 个命令（start/stop/restart/list/status/
  switch/set_mode/get_binding/connections）、流量真实落库（proxy_sessions + traffic_statistics）、
  `monitor:traffic` 2s 节流、browser_start 集成（listener 运行时浏览器指 127.0.0.1，凭据不出主进程）。
  require_proxy 无可用上游 → 503 + connection_blocked 事件，绝不静默直连。
  关键实现顺序：openTunnel 必须先挂计数器 + 双向 pipe 再写首包（否则回包在窗口期丢失）。
- TASK 05（路由与多实例隔离）已完成并通过本机验收：每条新连接实时 resolveRoute、已建立连接
  保留原上游；generation 乐观并发（ROUTE_VERSION_CONFLICT）；migration 005
  `failover_candidates_json`；mode=auto + auto_failover 按候选顺序故障转移（候选 'direct' 仅
  require_proxy=0 可用）。
- TASK 10（自动化与发布）已完成并通过本机验收：automation_task_* 共 5 个命令（create/update/
  delete/list/run_now）、automation_tasks 表（001_init 已含）、AutomationScheduler（interval 定时、
  running 防重入、退出清理）、periodic_check 并发 5 真实检测、死亡节点按实例候选故障转移；
  Automation 页面真实 UI。打包：`npm run dist:win` NSIS 安装包 `release/ProxyManager-Setup-2.0.0.exe`
  构建并冒烟通过（packaged app_started: schema 5 / commands 68）；**签名与自动升级未实现**
  （无签名证书，构建日志明确 skipped；未接 electron-updater）；dist:mac/dist:linux 配置已声明
  但本机未构建。
- **硬性约束：代理密码不得写入 SQLite 明文，只存 `credential_ref`；导出文件永不包含密码**
  （`include_credentials=true` 仅允许用户名）。相关实现集中在 `electron/security/credentials.ts` 与
  `electron/proxies/`，改动前先读 `docs/API_SPEC.md` 的 TASK 02 命令表。
- **硬性约束：采集目标禁止 localhost/私网/链路本地（含 169.254.169.254）/组播/保留段/IPv4-mapped IPv6，
  每一跳重定向都要重新校验**。实现集中在 `electron/sources/`（ssrf/fetcher/extract/scheduler），
  测试钩子 `PROXY_MANAGER_SOURCE_ALLOW_PRIVATE=1` 仅限本地测试连接 mock 服务器，业务环境禁止设置。
- 规格全部 10 个 TASK 已完成（TASK 01–10）。命令总量 68 个。测试 252 个（250 通过 + 2 skip）。
  端到端回归：`node scripts/e2e-t02.mjs` / `e2e-t03.mjs` / `e2e-t04.mjs` / `e2e-t08.mjs`。
- 打包注意：宿主注入的 `ELECTRON_RUN_AS_NODE=1` 必须用 `env -u ELECTRON_RUN_AS_NODE` 清除，
  否则打包 exe 会跑成 Node；沙箱 trash shim 删不掉 release/win-unpacked，构建前手动 `rm -rf`。
