-- TASK 07：系统代理状态机所需的扩展列。
-- backup_json 仍只存"原始系统配置快照"；
-- written_json 记录本应用最后一次写入的值（用于检测用户运行期间手动改动，规格 §7.3）；
-- enable_session_id 记录启用时所属应用会话，用于异常退出后的恢复提示。
ALTER TABLE system_proxy_settings ADD COLUMN written_json TEXT;
ALTER TABLE system_proxy_settings ADD COLUMN enable_session_id TEXT;
