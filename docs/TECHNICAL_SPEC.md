# 技术架构说明（TASK 01）

## 1. 技术栈变更决策

规格基线为 Tauri 2 + React 19 + Rust。本机环境检查结果（2026-12-20）：

| 项 | 结果 |
|---|---|
| Node / npm | v22.23.4 / 10.9.9，可用 |
| Rust 工具链 | 无 rustc / cargo / rustup，`~/.cargo` 不存在 |
| MSVC / MinGW 链接器 | 均不存在 |
| crates.io 官方源 | 连接超时；rsproxy.cn 镜像可用 |
| Electron 35.7.5 | 本地缓存已有安装包，可离线安装 |
| WebView2 Runtime | 已安装（Tauri 前置） |
| C 盘剩余空间 | 16 GB |

在用户明确授权后，技术栈调整为 **Electron 35.7.5 + Vue 3 + TypeScript**，主进程承担原 Rust 应用层职责。
Electron 35.7.5 内嵌 Node v22.16.0，`node:sqlite` 实测可用（实验特性，有 `ExperimentalWarning`），
因此无需 better-sqlite3 等原生模块重编译，也无需 Rust 工具链与 MSVC 链接器。

## 2. 分层结构

```text
Vue 3 渲染进程 (Vite / Tailwind / Pinia / vue-router / ECharts)
  ├── Dashboard / ProxyList / ProxySources / BrowserManager
  ├── SystemProxy / Monitor / Automation / Logs / Settings / About
  └── services/ipc.ts · services/events.ts
       │  contextBridge（preload.ts，仅暴露 invoke / on / onAny）
       ▼
Electron 主进程 (IPC 命令层)
  ├── ipc/registry.ts        统一 ApiResult 分发 + 错误码转换 + 脱敏
  ├── app/state.ts            应用状态
  ├── app/lifecycle.ts       窗口、退出、事件推送
  ├── database/              node:sqlite 初始化与迁移
  ├── logging/               结构化 JSON 日志
  ├── security/redact.ts      日志 / 事件 / 错误脱敏
  └── shared/                 ApiResult、错误码、事件名、IPC 契约
       │
       ▼  （TASK 04 起）
Local Proxy Listeners 127.0.0.1:10801 / 10802 / 10803 / 10804 / 10809
       ▼
Upstream Proxies (HTTP / HTTPS / SOCKS4 / 4a / 5)
```

## 3. 安全边界（已落地部分）

- `contextIsolation: true`、`nodeIntegration: false`、`sandbox: false`（preload 需 `electron` 模块）、CSP 限制资源来源。
- 渲染进程只拿到 `invoke` 与事件订阅，拿不到 `ipcRenderer` 本身或 Node API。
- 所有 IPC 命令统一返回 `ApiResult<T>`；异常转换为规格 §9.7 的稳定错误码，错误信息经过脱敏。
- 日志字段、事件 payload、错误信息统一经 `redactObject` / `redactText` 处理。
- 默认只监听回环地址（本地代理服务 TASK 04 起实现）。

## 4. 与规格章节的对应关系

| 规格章节 | 本项目文件 |
|---|---|
| §3.3 Rust 模块划分 | `electron/` 目录按同名职责映射 |
| §3.4 前端目录 | `src/pages`、`src/components`、`src/services`、`src/stores` |
| §8 数据库 | `electron/database/migrations/001_init.sql` + `migrations.ts` |
| §9 命令接口 | `electron/ipc/registry.ts` + `electron/shared/api.ts` |
| §9.7 错误码 | `electron/shared/errors.ts` |
| §10 事件 | `electron/shared/events.ts` + `src/services/events.ts` |
| §12 日志 | `electron/logging/setup.ts` |
| §16 开发命令 | `package.json` scripts + `scripts/` |
| §18 交付物 | 本 `docs/` 目录 + README + AGENTS |

## 5. 已验证环境能力

- `node:sqlite` 在 Electron 内嵌 Node 22.16.0 中可创建内存库、执行 DDL（有实验特性警告）。
- 迁移执行器支持顺序应用、幂等重入、单迁移事务回滚。
- Vite 6 构建渲染进程、tsc 构建主进程（CommonJS）、SQL 迁移文件复制到 `dist-electron` 全链路通过。
