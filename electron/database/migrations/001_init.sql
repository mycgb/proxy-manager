-- Proxy Manager V2.0 初始 schema（规格 §8.1 / §8.2）
-- 所有 schema 变更必须通过迁移文件；禁止运行时拼接 DDL。

CREATE TABLE IF NOT EXISTS proxies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  credential_ref TEXT,
  country TEXT,
  region TEXT,
  status TEXT NOT NULL DEFAULT 'unknown',
  latency_ms INTEGER,
  exit_ip TEXT,
  source_id TEXT,
  group_id TEXT,
  remark TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_checked_at TEXT
);

CREATE TABLE IF NOT EXISTS proxy_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  color TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proxy_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL,
  url TEXT,
  method TEXT,
  headers_json TEXT,
  body_template TEXT,
  parser_config_json TEXT NOT NULL,
  schedule_json TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS browser_instances (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  browser_type TEXT NOT NULL,
  executable_path TEXT NOT NULL,
  profile_path TEXT NOT NULL,
  local_host TEXT NOT NULL DEFAULT '127.0.0.1',
  local_port INTEGER NOT NULL UNIQUE,
  proxy_mode TEXT NOT NULL DEFAULT 'manual',
  require_proxy INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proxy_routes (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL UNIQUE,
  proxy_id TEXT,
  mode TEXT NOT NULL DEFAULT 'manual',
  generation INTEGER NOT NULL DEFAULT 0,
  auto_failover INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS system_proxy_settings (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  local_port INTEGER NOT NULL DEFAULT 10809,
  backup_json TEXT,
  platform_service_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proxy_check_history (
  id TEXT PRIMARY KEY,
  proxy_id TEXT NOT NULL,
  check_type TEXT NOT NULL,
  status TEXT NOT NULL,
  latency_ms INTEGER,
  exit_ip TEXT,
  error_code TEXT,
  error_message TEXT,
  checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS traffic_statistics (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  proxy_id TEXT,
  bytes_up INTEGER NOT NULL DEFAULT 0,
  bytes_down INTEGER NOT NULL DEFAULT 0,
  connections INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proxy_sessions (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  proxy_id TEXT,
  remote_host TEXT,
  remote_port INTEGER,
  bytes_up INTEGER NOT NULL DEFAULT 0,
  bytes_down INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  task_type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT,
  last_run_at TEXT,
  last_status TEXT
);

CREATE TABLE IF NOT EXISTS network_events (
  id TEXT PRIMARY KEY,
  instance_id TEXT,
  proxy_id TEXT,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proxies_status ON proxies(status);
CREATE INDEX IF NOT EXISTS idx_proxies_country ON proxies(country);
CREATE INDEX IF NOT EXISTS idx_proxies_protocol ON proxies(protocol);
CREATE INDEX IF NOT EXISTS idx_proxies_group ON proxies(group_id);
CREATE INDEX IF NOT EXISTS idx_proxies_source ON proxies(source_id);
CREATE INDEX IF NOT EXISTS idx_check_history_proxy_time ON proxy_check_history(proxy_id, checked_at);
CREATE INDEX IF NOT EXISTS idx_traffic_instance_time ON traffic_statistics(instance_id, started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_instance_time ON proxy_sessions(instance_id, started_at);
CREATE INDEX IF NOT EXISTS idx_network_events_time ON network_events(created_at);

INSERT OR IGNORE INTO system_proxy_settings (id, enabled, local_port, updated_at)
VALUES ('system', 0, 10809, '1970-01-01T00:00:00.000Z');
