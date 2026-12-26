# Proxy Manager V2.0 — 软件开发规格说明书

> 版本：2.0.0  
> 文档类型：产品需求、技术架构、接口、数据库与实施计划  
> 目标平台：Windows / macOS / Linux  
> 核心架构：Tauri 2 + React + TypeScript + Rust  
> 文档状态：开发基线（Implementation Baseline）

---

## 1. 项目概述

### 1.1 产品定位

Proxy Manager V2.0 是一款跨平台桌面代理管理软件，用于集中管理代理节点、代理来源、浏览器独立代理、系统代理、连接状态与网络监控。

核心目标是让用户能够：

1. 导入、检测、分类和管理多个代理节点。
2. 为不同浏览器或浏览器 Profile 分别绑定不同代理。
3. 通过独立本地监听端口，将浏览器流量转发到指定上游代理。
4. 在应用内切换代理，而不必反复修改浏览器设置。
5. 管理系统代理，并在修改前备份原有配置。
6. 从网站、API 和文件导入代理数据。
7. 查看真实连接状态、流量、延迟、出口 IP 和网络事件。
8. 在代理故障时按用户策略处理，禁止未经授权静默直连。

### 1.2 设计原则

- **浏览器隔离**：每个浏览器实例/Profile 使用独立本地代理入口和路由。
- **本地转发**：浏览器只连接本机 Rust 代理服务，上游代理由 Rust 服务管理。
- **安全优先**：凭据存储在系统密钥库；日志脱敏；默认只监听回环地址。
- **数据真实**：监控数据必须来自实际转发和检测结果，不允许伪造。
- **故障可控**：代理失败时默认阻断或提示，不得静默回退直连。
- **跨平台可验证**：系统代理和浏览器集成按操作系统分别实现、分别测试。
- **分阶段交付**：先完成可运行的代理核心，再扩展采集、监控和自动化。

### 1.3 第一版范围

**必须实现：**

- HTTP、HTTPS、SOCKS4、SOCKS4a、SOCKS5 上游代理。
- 本地 HTTP Proxy 入口及 HTTPS CONNECT 隧道。
- 多浏览器独立端口和独立路由。
- 代理增删改查、导入导出、单个/批量检测。
- 浏览器扫描、Profile 管理、启动和停止。
- 系统代理启用、禁用、切换、备份和恢复。
- 真实流量、连接数、延迟、出口 IP 和日志监控。
- SQLite 持久化与系统密钥库凭据管理。

**暂不作为第一版承诺：**

- TUN/虚拟网卡级全局代理。
- 所有 UDP 流量的透明转发。
- 对所有浏览器扩展、容器和虚拟机的自动接管。
- 对 Safari 独立代理启动和 Profile 管理的完整支持。
- 对 Linux 所有桌面环境系统代理设置的统一支持。

---

## 2. 用户场景与功能需求

### 2.1 典型使用场景

| 场景 | 预期行为 |
|---|---|
| Chrome 使用美国代理 | Chrome 连接本地 Chrome 端口，由该端口转发到美国代理 |
| Edge 使用日本代理 | Edge 使用独立端口和路由，不受 Chrome 切换影响 |
| Firefox 使用英国代理 | Firefox Profile 单独配置本地代理入口 |
| 切换 Chrome 代理 | 仅更新 Chrome 路由，新连接使用新代理 |
| 代理失效 | 按配置阻断、提示或切换到用户指定备用代理 |
| 启用系统代理 | 修改系统代理前保存当前系统配置快照 |
| 应用退出 | 检查浏览器和系统代理状态，避免造成浏览器断网或系统设置残留 |

### 2.2 代理管理

功能：

- 新增、编辑、删除代理。
- 批量导入、批量删除、批量检测。
- 支持协议：`http`、`https`、`socks4`、`socks4a`、`socks5`。
- 支持用户名/密码认证（按协议能力）。
- 支持国家/地区、标签、分组、备注和来源。
- 展示状态、延迟、出口 IP、最后检测时间。
- 支持代理分组和收藏。
- 支持按国家、协议、状态、延迟和来源筛选。
- 支持 CSV、TXT、JSON 导入；导出时默认不导出密码。

代理状态建议：

- `unknown`：未检测
- `checking`：检测中
- `alive`：可用
- `dead`：不可用
- `auth_failed`：认证失败
- `timeout`：超时
- `error`：其他错误

### 2.3 浏览器独立代理

默认本地端口建议：

| 目标 | 默认端口 |
|---|---:|
| Chrome | 10801 |
| Edge | 10802 |
| Firefox | 10803 |
| Brave | 10804 |
| System | 10809 |

端口必须允许用户修改，并在启动时检查占用情况。生产环境可支持自动分配空闲端口。

每个浏览器实例包含：

- 浏览器类型
- 可执行文件路径
- Profile 路径
- 本地代理地址和端口
- 当前代理模式
- 当前上游代理
- 是否要求代理
- 是否启用自动故障转移
- 运行状态

代理切换规则：

1. 本地入口地址尽量保持稳定。
2. 切换代理只更新对应实例的路由绑定。
3. 新建连接使用新路由。
4. 已建立连接默认继续使用原上游，避免中断下载。
5. 每次路由修改递增 `generation`。
6. 请求带 `expected_generation`，不匹配时返回版本冲突。
7. 切换一个浏览器不得影响其他浏览器或系统代理。

### 2.4 代理模式

统一定义：

- `direct`：直连。仅当用户主动选择或明确配置时允许。
- `manual`：使用指定代理。
- `auto`：按用户配置的规则选择代理或备用代理。

默认安全策略：`require_proxy = true` 时，上游不可用不得自动直连。

自动故障转移只在当前实例的候选代理列表内执行，不得跨浏览器修改路由。

### 2.5 代理来源采集

支持：

- 网站解析：从用户配置的网页提取代理数据。
- API：请求用户配置的 HTTP API。
- 文件：导入 TXT、CSV、JSON。
- 手动录入。

采集源配置包括：

- 名称、类型、URL
- 请求方法
- 请求头
- 请求体模板
- 解析规则
- 定时计划
- 启用状态
- 最近执行状态
- 最近成功/失败时间

安全要求：

- 限制协议为 HTTP/HTTPS。
- 校验每次 DNS 解析结果，防止 DNS rebinding。
- 默认拒绝 localhost、私网、链路本地、组播、保留地址和云元数据地址。
- 校验 IPv4-mapped IPv6。
- 每次重定向都重新校验目标。
- 限制重定向次数、响应大小、连接和读取超时。
- 仅允许用户明确配置的内网白名单例外。
- 敏感请求头不得明文写入日志或普通数据库字段。

### 2.6 监控

Dashboard 展示：

- 代理总数、可用数、不可用数。
- 浏览器实例数、运行数。
- 当前路由和代理状态。
- 总流量、上行、下行。
- 活跃连接数。
- 平均/最近延迟。
- 最近网络事件。

监控页面：

- 按浏览器实例统计流量。
- 按代理节点统计流量。
- 连接时间线。
- 延迟历史。
- 出口 IP 检测历史。
- DNS 检测结果。
- WebRTC 检查结果（仅作为浏览器侧检测能力，不宣称可拦截所有泄漏）。
- 故障、切换、认证失败和超时日志。

数据真实性要求：

- 流量统计来自本地代理实际转发的字节数。
- 未经过本地代理的流量不得计入。
- 延迟检测需明确测量口径，例如 TCP 建连、代理握手、目标请求或出口 IP 请求。
- 出口 IP 必须来自真实检测请求结果，并保存检测时间和检测端点。
- 不可用数据应显示为空或未知，不得生成虚构数值。

---

## 3. 技术架构

### 3.1 技术选型

| 层级 | 技术 | 用途 |
|---|---|---|
| 桌面容器 | Tauri 2 | 桌面应用、权限和系统集成 |
| 前端 | React 19 | 用户界面 |
| 语言 | TypeScript | 前端类型安全 |
| 构建 | Vite | 开发和打包 |
| UI | Tailwind CSS + shadcn/ui | 组件和样式 |
| 状态管理 | Zustand | 全局状态 |
| 表格 | TanStack Table | 代理列表和数据表 |
| 图表 | ECharts | 流量、延迟和历史趋势 |
| 后端 | Rust | 本地代理服务和系统能力 |
| 异步运行时 | Tokio | 异步网络和任务调度 |
| HTTP | Hyper / Reqwest | HTTP 代理服务和请求 |
| TLS | Rustls | TLS 连接 |
| 序列化 | Serde | JSON/命令数据 |
| 数据库 | SQLite + SQLx | 本地持久化 |
| 日志 | Tracing | 结构化日志 |

### 3.2 总体结构

```text
React UI
  ├── Dashboard
  ├── Proxy Manager
  ├── Browser Manager
  ├── Source Collector
  ├── System Proxy
  ├── Monitor
  └── Settings
       │
       ▼
Tauri Commands / Events
       │
       ▼
Rust Application Layer
  ├── Proxy Repository
  ├── Local Proxy Manager
  ├── Router
  ├── Protocol Adapters
  ├── Browser Integration
  ├── System Proxy Manager
  ├── Collector
  ├── Checker
  ├── Monitor
  ├── Automation
  ├── Security / Keychain
  └── SQLite Database
       │
       ▼
Local Proxy Listeners
  ├── Chrome 127.0.0.1:10801
  ├── Edge   127.0.0.1:10802
  ├── Firefox 127.0.0.1:10803
  ├── Brave  127.0.0.1:10804
  └── System 127.0.0.1:10809
       │
       ▼
Upstream Proxy Servers
```

### 3.3 Rust 模块划分

```text
src-tauri/src/
├── main.rs
├── lib.rs
├── app/
│   ├── mod.rs
│   ├── state.rs
│   └── lifecycle.rs
├── commands/
│   ├── mod.rs
│   ├── proxy.rs
│   ├── browser.rs
│   ├── local_proxy.rs
│   ├── source.rs
│   ├── monitor.rs
│   ├── system_proxy.rs
│   └── settings.rs
├── proxy/
│   ├── mod.rs
│   ├── model.rs
│   ├── repository.rs
│   ├── credentials.rs
│   └── validation.rs
├── protocol/
│   ├── mod.rs
│   ├── http.rs
│   ├── https.rs
│   ├── socks4.rs
│   ├── socks4a.rs
│   └── socks5.rs
├── local_proxy/
│   ├── mod.rs
│   ├── server.rs
│   ├── http_handler.rs
│   ├── connect_tunnel.rs
│   └── connection.rs
├── router/
│   ├── mod.rs
│   ├── route_table.rs
│   ├── binding.rs
│   └── failover.rs
├── browser/
│   ├── mod.rs
│   ├── detector.rs
│   ├── launcher.rs
│   ├── chromium.rs
│   └── firefox.rs
├── system_proxy/
│   ├── mod.rs
│   ├── manager.rs
│   ├── backup.rs
│   └── platform/
│       ├── windows.rs
│       ├── macos.rs
│       └── linux.rs
├── collector/
│   ├── mod.rs
│   ├── website.rs
│   ├── api.rs
│   ├── parser.rs
│   └── ssrf_guard.rs
├── checker/
│   ├── mod.rs
│   ├── protocol_check.rs
│   ├── latency.rs
│   └── exit_ip.rs
├── monitor/
│   ├── mod.rs
│   ├── traffic.rs
│   ├── metrics.rs
│   └── events.rs
├── automation/
│   ├── mod.rs
│   ├── scheduler.rs
│   └── tasks.rs
├── database/
│   ├── mod.rs
│   └── migrations.rs
├── security/
│   ├── mod.rs
│   ├── keychain.rs
│   └── redact.rs
└── logging/
    ├── mod.rs
    └── setup.rs
```

### 3.4 前端目录

```text
src/
├── app/
├── pages/
│   ├── Dashboard/
│   ├── ProxyList/
│   ├── ProxySources/
│   ├── BrowserManager/
│   ├── SystemProxy/
│   ├── Monitor/
│   ├── Automation/
│   ├── Logs/
│   └── Settings/
├── components/
│   ├── layout/
│   ├── proxy/
│   ├── browser/
│   ├── monitor/
│   └── common/
├── services/
│   ├── tauri.ts
│   ├── proxy.ts
│   ├── browser.ts
│   ├── monitor.ts
│   └── events.ts
├── stores/
├── hooks/
├── types/
├── utils/
└── styles/
```

---

## 4. 本地代理转发设计

### 4.1 核心工作方式

浏览器不直接保存上游代理账号密码，而是连接本机 Rust 服务：

```text
Browser
  → 127.0.0.1:10801
  → Local HTTP Proxy
  → Route Table
  → Selected Upstream Proxy
  → Destination
```

每个实例有独立 listener 和 route binding。上游代理切换不需要修改浏览器配置。

### 4.2 本地入口协议

第一版本地入口统一提供：

- HTTP Proxy
- HTTPS 网站的 `CONNECT` 隧道

本地入口监听默认绑定 `127.0.0.1`，不得默认绑定 `0.0.0.0`。

### 4.3 上游协议

支持：

- HTTP Proxy
- HTTPS Proxy
- SOCKS4
- SOCKS4a
- SOCKS5

必须正确处理各协议握手和认证差异：

- HTTP/HTTPS 上游：按需支持 Proxy-Authorization Basic。
- SOCKS5：支持用户名/密码认证协商。
- SOCKS4：不具备标准用户名/密码认证机制。
- SOCKS4a：支持将域名交由代理端解析。
- SOCKS5：优先支持域名地址类型，减少本地 DNS 泄漏。

### 4.4 HTTPS 概念区分

必须区分：

1. **HTTPS Proxy 上游**：本地服务到上游代理之间使用 TLS。
2. **HTTPS 网站 CONNECT**：浏览器通过 HTTP CONNECT 建立到目标主机的隧道，隧道内通常由浏览器与网站完成 TLS。

不得将两者混为同一种协议开关。

### 4.5 HTTP 请求处理

普通 HTTP 请求通常以 absolute-form URI 发送给代理，例如：

```http
GET http://example.com/path HTTP/1.1
Host: example.com
```

转发前必须正确处理 hop-by-hop headers，包括但不限于：

- Connection
- Proxy-Connection
- Keep-Alive
- Transfer-Encoding（按实际转发语义处理）
- Upgrade（按是否支持升级协议处理）
- TE
- Trailer

不得错误删除端到端必要头部。

### 4.6 CONNECT 隧道

CONNECT 处理必须覆盖：

- 解析目标 host:port。
- 检查目标格式和端口策略。
- 建立上游代理连接。
- 完成对应协议握手。
- 返回成功响应后双向转发字节流。
- 支持背压、取消、超时和错误传播。
- 正确处理半关闭和连接结束。
- 统计上行/下行字节。
- 连接结束时释放资源和更新指标。

### 4.7 并发与资源限制

必须配置：

- 每个实例最大并发连接数。
- 全局最大并发连接数。
- 连接建立超时。
- 空闲超时。
- 请求头最大大小。
- 单连接缓冲区上限。
- 后台检测任务并发上限。
- 采集任务独立限流，避免挤占转发任务资源。

### 4.8 UDP、QUIC 和 WebRTC 限制

第一版以 TCP 代理为主。普通 HTTP Proxy 不能保证接管所有 UDP 流量。必须在产品界面和文档中说明：

- QUIC/HTTP3 可能绕过传统 TCP HTTP Proxy。
- WebRTC 可能使用 UDP 和独立网络路径。
- SOCKS5 UDP ASSOCIATE 不作为第一版默认支持能力。
- 如需系统级全流量覆盖，应另行实现 TUN 或平台网络扩展，并进行权限与泄漏测试。

---

## 5. 路由与故障转移

### 5.1 路由绑定模型

每个代理实例对应一条独立路由：

```text
instance_id
proxy_id
mode
generation
auto_failover
enabled
require_proxy
```

路由唯一约束：`instance_id` 唯一。

### 5.2 路由切换

切换请求：

```json
{
  "instance_id": "browser-chrome-default",
  "proxy_id": "proxy-uuid",
  "expected_generation": 7
}
```

成功响应：

```json
{
  "instance_id": "browser-chrome-default",
  "proxy_id": "proxy-uuid",
  "generation": 8,
  "status": "applied"
}
```

版本冲突：

```json
{
  "code": "ROUTE_VERSION_CONFLICT",
  "message": "Route has changed; refresh and retry.",
  "current_generation": 8
}
```

### 5.3 已建立连接的策略

- 新连接读取最新路由。
- 已建立连接默认保留原上游。
- 不得因路由切换强制关闭所有现存连接。
- 如果用户显式选择“立即断开旧连接”，必须展示确认提示。

### 5.4 故障转移

- 每个实例独立执行。
- 备用节点必须由用户指定或由用户启用的规则选择。
- 不允许跨实例借用其他浏览器的代理绑定。
- `require_proxy=true` 时无可用代理则阻断连接并记录事件。
- 只有用户明确允许时，才可切换到 Direct。

---

## 6. 浏览器集成

### 6.1 Chromium 系浏览器

适用 Chrome、Edge、Brave 等。

通过启动参数指定本地代理，例如：

```text
--proxy-server=http://127.0.0.1:10801
--user-data-dir=/path/to/dedicated-profile
```

要求：

- 不得把上游代理密码放入命令行。
- 只传本地代理 endpoint。
- 每个受管实例使用独立 Profile 路径。
- 不应未经确认覆盖用户现有 Profile。
- 启动前确认本地 listener 已就绪。
- 浏览器退出后更新实例状态。

### 6.2 Firefox

Firefox 的代理配置方式与 Chromium 启动参数不同。应针对独立 Profile 使用 Firefox 偏好配置或受支持的企业策略。

要求：

- 创建/选择独立 Profile。
- 只修改受管 Profile 的代理设置。
- 保留并可恢复原有配置。
- 不要将 Chromium 的 `--proxy-server` 参数套用到 Firefox。
- 对不同 Firefox 版本做兼容测试。

### 6.3 Safari

第一版可提供检测或手动配置说明，但不承诺完整的独立 Profile 自动管理。后续按 macOS 能力单独评估。

### 6.4 浏览器退出与代理服务生命周期

不得在浏览器仍使用本地代理时直接关闭 listener，造成浏览器突然断网。

推荐策略：

1. 应用退出时检测受管浏览器进程。
2. 若浏览器仍在运行，提示用户保持代理服务后台运行或先关闭浏览器。
3. 允许用户配置“关闭应用时保留本地代理服务”。
4. 只有确认没有浏览器依赖后才停止对应 listener。
5. 系统代理启用状态必须恢复或明确提示用户。

---

## 7. 系统代理

### 7.1 功能

- 读取当前系统代理配置。
- 启用/禁用系统代理。
- 将系统代理指向独立本地入口，例如 `127.0.0.1:10809`。
- 选择系统代理上游。
- 切换代理。
- 保存原始配置快照。
- 恢复原始配置。

### 7.2 平台差异

- Windows：按系统网络代理设置实现，记录修改前快照。
- macOS：按网络服务维度读取和修改，记录服务标识和原始值。
- Linux：桌面环境差异较大，明确支持的环境和能力范围，不得宣称兼容所有桌面环境。

### 7.3 安全与恢复

- 修改前必须备份原始配置。
- 恢复时只恢复本应用曾修改的设置。
- 应用异常退出时应有恢复提示或启动时检测机制。
- 不得覆盖用户在应用运行期间自行修改的系统设置而不提示。
- 系统代理实例应与浏览器实例逻辑解耦。

---

## 8. 数据库设计

数据库文件：`proxy_manager.db`

建议启用：

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
```

使用 SQLx Migrations 管理版本。所有 schema 变更必须通过迁移文件，不允许运行时随意拼接 SQL。

### 8.1 表结构

#### proxies

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | UUID |
| name | TEXT | 显示名称 |
| protocol | TEXT | http/https/socks4/socks4a/socks5 |
| host | TEXT | 主机 |
| port | INTEGER | 端口 |
| credential_ref | TEXT NULL | 系统密钥库引用 |
| country | TEXT NULL | 国家/地区 |
| region | TEXT NULL | 地区 |
| status | TEXT | 当前状态 |
| latency_ms | INTEGER NULL | 最近延迟 |
| exit_ip | TEXT NULL | 最近出口 IP |
| source_id | TEXT NULL | 来源 |
| group_id | TEXT NULL | 分组 |
| remark | TEXT NULL | 备注 |
| created_at | TEXT | 创建时间 |
| updated_at | TEXT | 更新时间 |
| last_checked_at | TEXT NULL | 最后检测时间 |

#### proxy_groups

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | UUID |
| name | TEXT UNIQUE | 分组名称 |
| color | TEXT NULL | UI 标识色 |
| sort_order | INTEGER | 排序 |
| created_at | TEXT | 创建时间 |

#### proxy_sources

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | UUID |
| name | TEXT | 来源名称 |
| source_type | TEXT | website/api/file |
| url | TEXT NULL | 来源 URL |
| method | TEXT NULL | HTTP 方法 |
| headers_json | TEXT NULL | 非敏感请求头或密钥库引用 |
| body_template | TEXT NULL | 请求体模板 |
| parser_config_json | TEXT | 解析配置 |
| schedule_json | TEXT NULL | 定时计划 |
| enabled | INTEGER | 是否启用 |
| last_run_at | TEXT NULL | 最近执行时间 |
| last_status | TEXT NULL | 最近状态 |
| created_at | TEXT | 创建时间 |
| updated_at | TEXT | 更新时间 |

#### browser_instances

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | UUID |
| name | TEXT | 实例名称 |
| browser_type | TEXT | chrome/edge/firefox/brave |
| executable_path | TEXT | 可执行文件路径 |
| profile_path | TEXT | Profile 路径 |
| local_host | TEXT | 默认 127.0.0.1 |
| local_port | INTEGER UNIQUE | 本地监听端口 |
| proxy_mode | TEXT | direct/manual/auto |
| require_proxy | INTEGER | 是否强制代理 |
| enabled | INTEGER | 是否启用 |
| created_at | TEXT | 创建时间 |
| updated_at | TEXT | 更新时间 |

#### proxy_routes

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | UUID |
| instance_id | TEXT UNIQUE | 路由实例 |
| proxy_id | TEXT NULL | 当前代理 |
| mode | TEXT | direct/manual/auto |
| generation | INTEGER | 路由版本 |
| auto_failover | INTEGER | 是否自动故障转移 |
| enabled | INTEGER | 是否启用 |
| updated_at | TEXT | 更新时间 |

系统代理建议使用独立 `proxy_instances` 抽象，或在后续迁移中将浏览器和系统实例统一建模。不得把系统实例语义混入浏览器 Profile 字段。若第一阶段暂用单独的 system_proxy_settings 表，必须在接口层统一实例标识。

#### system_proxy_settings

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | 固定标识，例如 system |
| enabled | INTEGER | 是否启用 |
| local_port | INTEGER | 本地入口端口 |
| backup_json | TEXT NULL | 原始系统配置快照 |
| platform_service_id | TEXT NULL | 平台网络服务标识 |
| updated_at | TEXT | 更新时间 |

#### proxy_check_history

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | UUID |
| proxy_id | TEXT | 代理 ID |
| check_type | TEXT | protocol/latency/exit_ip |
| status | TEXT | 结果状态 |
| latency_ms | INTEGER NULL | 延迟 |
| exit_ip | TEXT NULL | 出口 IP |
| error_code | TEXT NULL | 错误码 |
| error_message | TEXT NULL | 脱敏错误信息 |
| checked_at | TEXT | 检测时间 |

#### traffic_statistics

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | UUID |
| instance_id | TEXT | 实例 |
| proxy_id | TEXT NULL | 代理 |
| bytes_up | INTEGER | 上行字节 |
| bytes_down | INTEGER | 下行字节 |
| connections | INTEGER | 连接数 |
| started_at | TEXT | 统计开始 |
| ended_at | TEXT | 统计结束 |

#### proxy_sessions

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | UUID |
| instance_id | TEXT | 实例 |
| proxy_id | TEXT NULL | 代理 |
| remote_host | TEXT NULL | 目标主机 |
| remote_port | INTEGER NULL | 目标端口 |
| bytes_up | INTEGER | 上行 |
| bytes_down | INTEGER | 下行 |
| started_at | TEXT | 开始时间 |
| ended_at | TEXT NULL | 结束时间 |
| status | TEXT | 状态 |

#### automation_tasks

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | UUID |
| name | TEXT | 任务名称 |
| task_type | TEXT | 任务类型 |
| config_json | TEXT | 配置 |
| enabled | INTEGER | 是否启用 |
| next_run_at | TEXT NULL | 下次运行 |
| last_run_at | TEXT NULL | 上次运行 |
| last_status | TEXT NULL | 上次状态 |

#### network_events

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | UUID |
| instance_id | TEXT NULL | 实例 |
| proxy_id | TEXT NULL | 代理 |
| event_type | TEXT | 事件类型 |
| severity | TEXT | info/warning/error |
| message | TEXT | 脱敏消息 |
| details_json | TEXT NULL | 脱敏详情 |
| created_at | TEXT | 时间 |

#### app_settings

| 字段 | 类型 | 说明 |
|---|---|---|
| key | TEXT PK | 设置键 |
| value_json | TEXT | JSON 值 |
| updated_at | TEXT | 更新时间 |

### 8.2 索引与约束

至少建立：

- `proxies(status)`
- `proxies(country)`
- `proxies(protocol)`
- `proxies(group_id)`
- `proxies(source_id)`
- `proxy_check_history(proxy_id, checked_at)`
- `traffic_statistics(instance_id, started_at)`
- `proxy_sessions(instance_id, started_at)`
- `network_events(created_at)`
- `proxy_routes(instance_id)` UNIQUE
- `browser_instances(local_port)` UNIQUE

删除代理前必须检查路由和会话引用。优先使用业务层校验和显式解绑，不要依赖静默级联删除。

### 8.3 凭据管理

- 代理密码不得明文存储在 SQLite。
- 使用 Windows Credential Manager、macOS Keychain、Linux Secret Service 等系统密钥库。
- SQLite 仅保存 `credential_ref`。
- 日志、错误信息、导出文件不得包含密码。
- 导入文件中的凭据应在导入后写入密钥库，并尽可能清理临时明文。
- 导出默认不包含凭据；如未来支持加密导出，必须使用强加密和明确用户确认。

---

## 9. Tauri Commands 接口定义

所有命令统一返回结构：

```ts
type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };
```

时间统一使用 RFC 3339 字符串，ID 使用 UUID 字符串。枚举使用 snake_case JSON 序列化。

### 9.1 代理命令

```text
proxy_create(input)
proxy_update(id, input)
proxy_delete(id)
proxy_batch_delete(ids)
proxy_list(filter, pagination)
proxy_get(id)
proxy_import(format, content)
proxy_export(ids, format, include_credentials=false)
proxy_test(id, options)
proxy_batch_test(ids, options)
proxy_switch(instance_id, proxy_id, expected_generation)
```

### 9.2 本地代理命令

```text
local_proxy_start(instance_id)
local_proxy_stop(instance_id)
local_proxy_restart(instance_id)
local_proxy_list()
local_proxy_status(instance_id)
local_proxy_switch(instance_id, proxy_id, expected_generation)
local_proxy_set_mode(instance_id, mode)
local_proxy_get_binding(instance_id)
```

### 9.3 浏览器命令

```text
browser_scan()
browser_add(input)
browser_update(id, input)
browser_delete(id)
browser_list()
browser_profile_create(browser_id, input)
browser_profile_delete(instance_id)
browser_start(instance_id)
browser_stop(instance_id)
browser_bind_proxy(instance_id, proxy_id, expected_generation)
browser_unbind_proxy(instance_id, expected_generation)
browser_get_status(instance_id)
```

### 9.4 代理来源命令

```text
source_create(input)
source_update(id, input)
source_delete(id)
source_list()
source_test(id)
source_run(id)
source_stop(id)
source_history(id, pagination)
source_import_file(path, format)
```

### 9.5 监控命令

```text
monitor_overview()
monitor_browser_stats(instance_id, range)
monitor_proxy_stats(proxy_id, range)
monitor_traffic(range, group_by)
monitor_latency(proxy_id, range)
monitor_exit_ip(instance_id)
monitor_dns_check(instance_id)
monitor_webrtc_check(instance_id)
monitor_history(filter, pagination)
```

### 9.6 系统代理命令

```text
system_proxy_get()
system_proxy_enable(proxy_id, expected_generation)
system_proxy_disable()
system_proxy_switch(proxy_id, expected_generation)
system_proxy_backup()
system_proxy_restore()
```

### 9.7 错误码

| 错误码 | 含义 |
|---|---|
| `PROXY_NOT_FOUND` | 代理不存在 |
| `INSTANCE_NOT_FOUND` | 实例不存在 |
| `PORT_IN_USE` | 本地端口被占用 |
| `INVALID_PROXY_CONFIG` | 代理配置无效 |
| `AUTH_FAILED` | 代理认证失败 |
| `UPSTREAM_TIMEOUT` | 上游超时 |
| `UPSTREAM_UNREACHABLE` | 上游不可达 |
| `ROUTE_VERSION_CONFLICT` | 路由版本冲突 |
| `CREDENTIAL_STORE_ERROR` | 系统密钥库错误 |
| `SSRF_BLOCKED` | 采集请求被 SSRF 防护阻止 |
| `SYSTEM_PROXY_PERMISSION_DENIED` | 系统代理权限不足 |
| `SYSTEM_PROXY_BACKUP_MISSING` | 找不到原始系统配置备份 |

---

## 10. 实时事件定义

通过 Tauri Events 推送状态变化。统一格式：

```ts
interface AppEvent<T> {
  eventId: string;
  timestamp: string;
  instanceId?: string;
  data: T;
}
```

事件名称：

```text
proxy:status
proxy:check
proxy:switched
route:changed
browser:started
browser:stopped
monitor:traffic
monitor:latency
monitor:exit-ip
monitor:warning
system:proxy-changed
automation:task
```

事件要求：

- 事件必须包含时间戳。
- 对同一对象的状态事件应包含稳定 ID。
- 高频流量事件应节流或批量推送。
- UI 断线重连后应重新拉取快照，不能只依赖事件补齐状态。
- 不得在事件 payload 中携带代理密码或敏感请求头。

---

## 11. 安全要求

### 11.1 本地服务

- 默认监听 `127.0.0.1`。
- 不得默认监听公网网卡。
- 使用独立端口和实例隔离。
- 对本地请求做基本格式和资源限制。
- 评估本地恶意进程滥用风险；不要采用浏览器不兼容的代理认证机制作为唯一保护手段。

### 11.2 凭据与日志

- 密码只存系统密钥库。
- 不通过浏览器命令行传递上游凭据。
- 日志必须脱敏。
- 崩溃报告和诊断导出不得包含密钥。
- 不记录完整敏感 URL 查询参数，除非用户明确开启并有脱敏策略。

### 11.3 SSRF 防护

对采集器：

- 只允许 HTTP/HTTPS。
- 拒绝本机、私网、链路本地、组播、保留和元数据地址。
- 解析 DNS 后校验所有 IP。
- 连接前后防止 DNS rebinding。
- 对重定向链逐跳校验。
- 限制响应大小、重定向数、连接时间和读取时间。
- 允许用户建立明确的受信任内网白名单。

### 11.4 DNS 与隐私

- SOCKS4a/SOCKS5 优先使用远程域名解析。
- HTTP Proxy 应按代理协议语义转发目标域名。
- 对 DNS 泄漏检测结果注明检测方式和时间。
- 不宣称普通代理可以完全防止 WebRTC、QUIC 或系统其他进程泄漏。

### 11.5 系统设置

- 修改前备份。
- 记录平台网络服务标识。
- 恢复时检测是否被用户手动修改。
- 应用退出、崩溃和升级时提供恢复策略。
- 不得未经确认更改系统级网络设置。

---

## 12. 错误处理与日志

日志级别：

- `ERROR`：功能失败或无法恢复。
- `WARN`：超时、重试、状态异常。
- `INFO`：启动、停止、路由切换。
- `DEBUG`：开发诊断信息。

日志字段建议：

```json
{
  "timestamp": "2026-12-20T12:00:00Z",
  "level": "INFO",
  "module": "router",
  "event": "route_changed",
  "instance_id": "browser-chrome-default",
  "proxy_id": "proxy-uuid",
  "generation": 8
}
```

不得记录密码、认证头、密钥库内容或未经脱敏的敏感请求信息。

---

## 13. 测试计划与验收标准

### 13.1 单元测试

- 各代理协议 URI 解析。
- 认证配置校验。
- 路由 generation 递增和冲突处理。
- 代理状态转换。
- SSRF 地址判定。
- 日志脱敏。
- 流量计数。
- 数据库迁移。

### 13.2 集成测试

- HTTP 上游转发。
- HTTPS 上游 TLS 连接。
- HTTP CONNECT 隧道。
- SOCKS4/4a/5 握手。
- SOCKS5 用户名/密码认证。
- 连接超时和取消。
- 代理切换后新旧连接行为。
- 浏览器独立路由。
- 系统代理备份和恢复。

### 13.3 网络泄漏测试

至少验证：

- Chrome、Edge、Firefox 分别使用不同出口代理。
- DNS 解析行为符合配置。
- 上游失败时不会意外直连。
- QUIC/UDP/WebRTC 的限制被正确提示。
- 本地代理关闭时，强制代理实例不会悄悄访问公网。
- 系统代理禁用/恢复后系统网络设置正确。

### 13.4 关键验收场景

1. Chrome 使用美国代理，Edge 使用日本代理，Firefox 使用英国代理，三个浏览器检测到的出口 IP 各不相同。
2. 双击或选择代理只改变当前目标实例，不误改系统代理。
3. 切换 Chrome 代理不影响 Edge 正在进行的下载。
4. 代理失效时按策略阻断，不静默回退直连。
5. 退出应用时不会无提示地让仍运行的受管浏览器失去代理连接。
6. 系统代理启用前备份，禁用后能正确恢复。
7. 所有监控流量都来自真实本地转发数据。
8. 代理密码不出现在 SQLite 明文、日志、命令行和默认导出文件中。
9. 采集器无法访问未经允许的本机或内网敏感地址。
10. Windows、macOS、Linux 分别完成平台构建和核心测试。

---

## 14. 开发阶段与任务拆分

### TASK 01 — 工程初始化

- 创建 Tauri 2 + React + TypeScript 项目。
- 配置 Rust workspace/module。
- 配置 Tailwind 和 UI 基础组件。
- 建立统一错误类型、日志和 API Result。
- 建立 SQLite 初始化和迁移机制。
- 完成应用启动、退出和基础设置页面。

**验收：** 三个平台至少完成开发环境启动；数据库可初始化；日志正常。

### TASK 02 — 代理数据管理

- 定义代理模型。
- 完成 CRUD。
- 完成分组。
- 完成 TXT/CSV/JSON 导入导出。
- 完成凭据密钥库抽象。

**验收：** 代理可持久化，凭据不进入数据库明文。

### TASK 03 — 协议适配与检测

- 实现 HTTP/HTTPS/SOCKS4/SOCKS4a/SOCKS5 上游握手。
- 实现认证。
- 实现协议检测和延迟检测。
- 实现出口 IP 检测。

**验收：** 每种协议有对应集成测试；错误分类正确。

### TASK 04 — 本地代理服务

- 实现本地 HTTP Proxy。
- 实现 CONNECT 隧道。
- 实现双向转发、超时、取消和资源限制。
- 实现流量计数。

**验收：** 浏览器可通过本地入口访问测试目标；连接和流量统计真实。

### TASK 05 — 路由与多实例隔离

- 实现实例路由表。
- 实现 generation 版本控制。
- 实现热切换。
- 实现按实例故障转移策略。

**验收：** 多实例出口隔离；切换一个实例不影响其他实例。

### TASK 06 — 浏览器管理

- 扫描浏览器。
- 管理独立 Profile。
- Chromium 启动器。
- Firefox Profile 配置。
- 运行状态监控。

**验收：** 至少 Chrome、Edge、Firefox 完成各自独立代理验证。

### TASK 07 — 系统代理

- 实现平台代理读取。
- 实现备份、启用、禁用、恢复。
- 实现异常退出恢复提示。

**验收：** 各平台支持范围明确，修改前后配置可核验。

### TASK 08 — 代理来源采集

- 网站/API 采集。
- 解析器。
- SSRF 防护。
- 定时任务。
- 采集历史。

**验收：** 采集结果可追踪；危险目标被拦截。

### TASK 09 — 监控中心

- Dashboard。
- 流量、连接、延迟、出口 IP。
- DNS/WebRTC 检查。
- 网络事件和日志页面。

**验收：** 所有展示指标都有真实数据来源和时间戳。

### TASK 10 — 自动化与发布

- 定时检测。
- 失效节点处理。
- 自动切换规则。
- Windows/macOS/Linux 打包。
- 签名、安装包和升级策略。

**验收：** 核心流程可重复运行；安装包通过冒烟测试。

---

## 15. 代码质量与实施约束

AI 编程助手或开发人员必须遵守：

1. 不得擅自更换本规格确定的技术栈。
2. 不得把本地代理转发核心逻辑放到前端。
3. 不得用模拟数据冒充真实代理状态、流量、延迟或出口 IP。
4. 不得明文保存代理密码。
5. 不得在代理失败时静默回退直连。
6. 不得把系统代理和浏览器代理混为一个全局开关。
7. 不得让一个浏览器的路由切换影响另一个浏览器。
8. 每个功能必须有错误处理和测试。
9. 数据库变更必须提供 SQLx migration。
10. 不得一次性跳过所有阶段直接生成大量未经验证的代码。
11. 每个任务完成后运行格式化、静态检查和相关测试。
12. 对平台不支持的能力必须明确说明，不得伪装为已实现。

### 15.1 Rust 具体约束

- 使用稳定版 Rust。
- 异步接口需考虑 trait object 兼容性；如使用 `async_trait`，统一项目约定。
- Serde 枚举统一使用 `snake_case`。
- 错误类型应有稳定错误码，不要只返回字符串。
- 不要在锁持有期间执行长时间网络 I/O。
- 避免在异步运行时执行阻塞系统调用；必要时使用 `spawn_blocking`。
- 对连接和任务使用明确的取消机制。
- 资源上限必须可配置并有合理默认值。

### 15.2 前端约束

- 所有 Tauri 命令通过 service 层调用。
- 前端不得直接接触代理密码明文，除非是用户输入后立即交由后端安全存储。
- 统一 loading、empty、error、success 状态。
- 列表支持分页或虚拟滚动。
- 高频监控事件需要节流。
- 页面刷新后通过命令拉取真实快照。

---

## 16. 推荐开发命令

具体命令以生成的项目模板和依赖版本为准。建议开发阶段至少提供：

```bash
# 前端依赖
npm install

# 启动桌面开发环境
npm run tauri dev

# 前端类型检查
npm run typecheck

# 前端构建
npm run build

# Rust 格式化
cd src-tauri
cargo fmt --check

# Rust 静态检查
cargo clippy --all-targets --all-features -- -D warnings

# Rust 测试
cargo test
```

项目应在根目录提供统一脚本，避免开发人员记忆多套命令。

---

## 17. 发布与运维

### Windows

- 生成安装包。
- 处理 WebView2 运行环境。
- 代码签名建议纳入正式发布流程。
- 系统代理修改需要适当权限和错误提示。

### macOS

- 完成应用签名和 notarization。
- 明确网络配置修改所需权限。
- 测试不同网络服务配置。

### Linux

- 明确支持的发行版和桌面环境。
- 检查 WebKitGTK 等依赖。
- 提供 AppImage、deb 或 rpm 中经验证的发布形式。
- 不得把单一桌面环境实现描述为全 Linux 通用。

---

## 18. 交付物清单

开发完成后应交付：

- 完整源代码。
- `README.md`：安装、运行、构建和使用说明。
- `AGENTS.md`：AI 编程协作约束。
- `docs/TECHNICAL_SPEC.md`：技术架构。
- `docs/API_SPEC.md`：命令和事件接口。
- `docs/DATABASE_SPEC.md`：数据库设计。
- `docs/PROXY_PROTOCOL.md`：协议实现说明。
- `docs/BROWSER_INTEGRATION.md`：浏览器集成说明。
- `docs/SECURITY.md`：安全说明。
- `docs/TEST_PLAN.md`：测试计划和结果。
- `docs/RELEASE.md`：发布说明。
- SQLx migrations。
- 单元测试和集成测试。
- Windows/macOS/Linux 构建产物。

---

## 19. 可直接交给 AI 编程工具的总执行指令

你现在是本项目的首席软件架构师、Rust 网络工程师和全栈开发工程师。请严格按照本规格说明书开发 Proxy Manager V2.0。

### 执行要求

1. 先检查现有项目目录和代码，不要覆盖已有有效实现。
2. 如果项目为空，先创建 TASK 01 所需的基础工程。
3. 严格遵守 Tauri 2 + React + TypeScript + Rust 技术栈。
4. 按第 14 章任务顺序逐步实现。
5. 每个任务开始前，先列出实施计划、涉及文件和验收标准。
6. 每个任务完成后执行格式化、类型检查、静态检查和测试。
7. 发现错误先修复，再进入下一任务。
8. 不得用 mock 数据冒充真实网络能力。
9. 不得跳过安全要求、路由隔离和凭据保护。
10. 不得一次性生成所有模块后宣称完成；必须分阶段编译和验证。

### 每个任务的交付报告格式

```text
任务编号：
任务名称：

一、完成内容
二、新建文件
三、修改文件
四、关键实现说明
五、接口变更
六、数据库变更
七、执行的测试和结果
八、未解决问题与风险
九、下一任务计划
```

### 启动指令

**现在从 TASK 01 — 工程初始化开始。**

先检查当前工作区，给出目录和环境检查结果，再创建最小可运行工程。完成 TASK 01 并通过验收后停止，等待用户确认，再开始 TASK 02。

---

## 20. 关键技术风险清单

| 风险 | 处理原则 |
|---|---|
| HTTP CONNECT 隧道资源泄漏 | 双向复制、取消、半关闭和超时测试 |
| DNS 泄漏 | 优先远程域名解析，提供检测 |
| QUIC/UDP 绕过 | 明确限制；后续评估 TUN |
| WebRTC 泄漏 | 提供检测说明，不承诺普通代理完全拦截 |
| 浏览器关闭后代理停止 | 生命周期检查和后台保留策略 |
| 系统代理配置残留 | 修改前备份、恢复和启动时检测 |
| SSRF / DNS rebinding | 解析和连接前校验、逐跳重定向校验 |
| 本地端口被其他进程占用 | 启动前检测并提示，支持安全换端口 |
| 代理切换影响旧连接 | generation 版本控制，旧连接保留旧上游 |
| 代理认证信息泄漏 | OS Keychain、日志脱敏、禁止命令行传递 |
| Linux 桌面环境差异 | 明确支持矩阵，不承诺全环境兼容 |
| 监控指标不真实 | 仅从真实转发与检测结果产生 |

---

**文档结束**

本规格是开发基线。涉及操作系统代理、浏览器行为、网络协议和安全边界的部分，必须以实际平台测试结果为准；实现时不得把尚未验证的能力标记为已完成。
