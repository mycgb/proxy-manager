# Proxy Manager V2.0

跨平台的桌面代理管理软件：集中管理代理节点、自动采集公开代理来源、真实可用性检测、浏览器独立代理与故障转移、系统代理备份恢复、流量监控与自动化任务。

> **首次公开发布：v1.0.0**（应用内部版本 V2.0.0，对应完整开发规格的 10 个阶段）。
> 技术栈：Electron 35.7.5 + Vue 3.5 + TypeScript + Vite + Tailwind CSS + Pinia + `node:sqlite` + ECharts。

## 功能一览

| 模块 | 能力 |
|---|---|
| 代理管理 | 增删改查、分组、TXT/CSV/JSON 导入导出、表头排序、按 `host:port` 去重、批量删除 |
| 自动采集 | 内置 ProxyScrape 官方 CSV 镜像，每 5 分钟自动同步；「更新代理」手动拉取最新并去重、清理过期节点 |
| 真实检测 | 支持 HTTP / HTTPS / SOCKS4 / SOCKS4a / SOCKS5 原始握手与认证；通过代理**真实访问设定网址 + 关键字校验**才标记可用，记录延迟与出口 IP |
| 浏览器管理 | 扫描/添加 Chrome、Edge、Firefox；独立 Profile 启动；绑定代理前实测；路由与自动故障转移（仅使用可用候选，不影响其它实例） |
| 本地代理服务 | CONNECT 隧道与 absolute-form 转发，真实落库 `proxy_sessions` / `traffic_statistics`；强制代理时无可用上游返回 503，绝不静默直连 |
| 系统代理 | Windows WinINET 用户级读写；启用前强制备份、切换、禁用恢复、外部改动漂移确认、异常退出恢复提示 |
| 监控中心 | 实时流量、节点统计、延迟、出口 IP、DNS 真实解析、WebRTC 泄漏检测 |
| 事件日志 | 脱敏持久化网络事件，统一 loading / empty / error 状态 |
| 自动化 | 定时周期检测（并发 5）、死亡节点按实例候选故障转移 |
| 关于 | 展示公众号二维码与名称「前沿软智」 |

所有状态、延迟、出口 IP、流量均来自真实运行数据，不展示模拟数据；不可用时如实显示为空或未知。

## 安装

### 方式一：Windows 安装包（推荐）

从 [Releases](https://github.com/mycgb/proxy-manager/releases) 下载 `ProxyManager-Setup-2.0.0.exe`，双击安装。安装包未做代码签名，首次运行可能触发 Windows SmartScreen 提示，选择「更多信息 → 仍要运行」。

### 方式二：源码运行

需要 **Node.js ≥ 22.5.0**（用于 `node:sqlite`）：

```bash
git clone https://github.com/mycgb/proxy-manager.git
cd proxy-manager
npm install
npm run dev
```

生产构建与打包：

```bash
npm run build        # 渲染进程 + 主进程 + SQL 迁移资源
npm run check        # typecheck + test + build
npm run dist:win     # 生成 Windows NSIS 安装包到 release/
```

## 快速上手

1. **等待自动采集**：首次启动会自动导入内置 ProxyScrape CSV 来源，之后每 5 分钟同步一次；代理管理页显示「共 N 个节点」。
2. **设置检测目标**：在代理管理页填写「检测目标网址」（默认 `http://www.baidu.com/`）与「预期关键字」（默认 `百度`），点击「检测所有代理」。只有通过该网址真实请求且关键字匹配的节点才会标记为可用。
3. **绑定浏览器**：进入浏览器管理，选择浏览器并点「绑定代理」，按「已验证」状态筛选选择节点，勾选「强制代理」可禁止直连，然后启动浏览器。
4. **按需开启系统代理或自动化**：系统代理页启用前会自动备份原配置；自动化页可创建周期检测任务。

详细操作步骤与常见问题见 **[使用说明（docs/USAGE.md）](docs/USAGE.md)**。

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 启动 Vite + Electron 开发窗口 |
| `npm run check` | typecheck + 单元测试 + 构建一键校验 |
| `npm test` | Vitest 单元测试 |
| `npm run db:check` | 检查数据库文件、迁移、表与 PRAGMA |
| `npm run cdp:check` | 渲染层端到端校验（需 `PROXY_MANAGER_REMOTE_DEBUG=9222 npm run dev`） |
| `node scripts/e2e-t02.mjs` | 代理数据管理端到端回归 |
| `node scripts/e2e-t03.mjs` | 协议检测端到端回归 |
| `node scripts/e2e-t04.mjs` | 本地代理服务端到端回归 |
| `node scripts/e2e-t08.mjs` | 来源采集与 SSRF 端到端回归 |
| `node scripts/e2e-t09.mjs` | 监控中心端到端回归 |
| `npm run clean` | 清理构建产物（不动 node_modules 与用户数据） |

开发模式需设置 `PROXY_MANAGER_REMOTE_DEBUG=9222`（或任意端口）以启用 CDP 回归；宿主 IDE 注入 `ELECTRON_RUN_AS_NODE=1` 已由 `scripts/dev.mjs` 自动清除。

## 数据与安全

- **凭据隔离**：代理密码只存系统密钥库（Windows DPAPI vault、macOS Keychain、Linux secret-tool），SQLite 仅存 `cred:<uuid>` 形式的 `credential_ref`；日志与导出文件永不包含密码（`include_credentials=true` 仅解出用户名）。
- **采集防护**：来源采集禁止 localhost / 私网 / 链路本地（含 `169.254.169.254`）/ CGNAT / 组播 / 保留段 / IPv4-mapped IPv6；每一跳重定向重新校验，钉 IP 连接防 DNS rebinding；重定向 ≤3、总超时 20s、响应 ≤2MB。
- **路由隔离**：每个浏览器实例独立路由与 generation 乐观并发；已建立连接保留原上游，新连接实时解析；`require_proxy=true` 时无可用代理直接阻断并记录事件。
- **本地数据**：数据库 `%APPDATA%/proxy-manager/proxy_manager.db`（Windows），结构化脱敏日志 `%APPDATA%/proxy-manager/logs/app-YYYY-MM-DD.log`。可用 `PROXY_MANAGER_DATA_DIR` 覆盖数据目录。
- **迁移**：schema 变更只通过 `electron/database/migrations/*.sql` 顺序执行，禁止运行时拼接 DDL。

## 文档

- [使用说明](docs/USAGE.md)
- [技术规格](docs/TECHNICAL_SPEC.md)
- [IPC 接口规格](docs/API_SPEC.md)
- [数据库规格](docs/DATABASE_SPEC.md)

## 已知限制

- 本机仅完成 Windows 真机验证；macOS / Linux 打包配置已声明但未在本机构建验证，Keychain / secret-tool 凭据通道未本机验证。
- Firefox 未安装，prefs.js 生成有单测覆盖但真机未验证；Chrome/Edge 在管理员权限下沙箱崩溃会自动降级 `--no-sandbox` 并告警。
- Windows 系统代理仅作用于读取 WinINET 设置的程序（Chrome/Edge/IE/多数 Win32 应用），Firefox 独立配置与部分 UWP 应用不受影响。
- 安装包未签名，未接入自动升级；TUN、UDP/QUIC 透明转发、SOCKS5 UDP ASSOCIATE 不在当前范围。
