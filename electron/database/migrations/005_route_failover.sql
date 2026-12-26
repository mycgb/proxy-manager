-- 005: TASK 05 路由与多实例隔离
-- failover_candidates_json：按实例的故障转移候选代理 ID 列表（用户显式指定，
-- 不允许跨实例借用；特殊值 "direct" 表示用户明确允许切换到直连）。
ALTER TABLE proxy_routes ADD COLUMN failover_candidates_json TEXT;
