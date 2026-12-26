-- 004: TASK 09 监控中心
-- 规格要求出口 IP 检测"保存检测时间和检测端点"，为 proxy_check_history 补端点列。
ALTER TABLE proxy_check_history ADD COLUMN exit_ip_endpoint TEXT;
