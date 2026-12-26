-- 002: 采集历史表（TASK 08 — 代理来源采集，验收要求"采集结果可追踪"）。
CREATE TABLE IF NOT EXISTS source_fetch_history (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  trigger TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL,
  http_status INTEGER,
  bytes INTEGER,
  redirect_count INTEGER,
  final_url TEXT,
  items_found INTEGER NOT NULL DEFAULT 0,
  items_imported INTEGER NOT NULL DEFAULT 0,
  items_duplicate INTEGER NOT NULL DEFAULT 0,
  items_invalid INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_source_history_time ON source_fetch_history(source_id, started_at);
