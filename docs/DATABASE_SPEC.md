# 数据库设计（TASK 01 已完成初始化）

## 引擎与 PRAGMA

- 文件：`proxy_manager.db`，位于 Electron `app.getPath('userData')`，可用 `PROXY_MANAGER_DATA_DIR` 覆盖。
- 引擎：`node:sqlite`（Electron 内嵌 Node 22.16.0，实验特性，运行时有一条 `ExperimentalWarning`）。
- PRAGMA：`foreign_keys = ON`、`journal_mode = WAL`、`busy_timeout = 5000`。
- 迁移由 `electron/database/migrations.ts` 执行，版本记录在 `schema_migrations(version, name, applied_at)`。
- 单个迁移在事务内执行；失败整体回滚且不记录版本。**所有 schema 变更必须新增 `.sql` 迁移文件**。

## 已建表（对应规格 §8.1）

`proxies`、`proxy_groups`、`proxy_sources`、`browser_instances`、`proxy_routes`、
`system_proxy_settings`、`proxy_check_history`、`traffic_statistics`、`proxy_sessions`、
`automation_tasks`、`network_events`、`app_settings`，另有迁移元数据表 `schema_migrations`。

## 已建索引（对应规格 §8.2）

`idx_proxies_status` / `idx_proxies_country` / `idx_proxies_protocol` / `idx_proxies_group` /
`idx_proxies_source` / `idx_check_history_proxy_time` / `idx_traffic_instance_time` /
`idx_sessions_instance_time` / `idx_network_events_time`；
唯一约束 `proxy_routes.instance_id`、`browser_instances.local_port`、`proxy_groups.name`。

## 约束说明

- 删除代理前必须检查路由与会话引用，优先业务层校验与显式解绑，不依赖静默级联删除。
- 系统代理使用独立 `system_proxy_settings` 表，语义与浏览器 Profile 字段隔离；
  接口层在 TASK 07 统一实例标识。
- 代理密码不得明文入库；`proxies.credential_ref` 指向系统密钥库引用（TASK 02 实现）。
- 时间字段统一 TEXT 存 RFC 3339 字符串。

## 验收

```bash
npm run db:check   # 检查迁移记录、表数量、PRAGMA、日志目录
npm test           # tests/migrations.test.ts 覆盖初始化、幂等、顺序应用、失败回滚
```
