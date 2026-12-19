-- 单语句迁移，使 CREATE INDEX CONCURRENTLY 在隐式事务之外执行；
-- 变更轮询按会话、类型和序号读取事件。
CREATE INDEX CONCURRENTLY IF NOT EXISTS "events_threadId_type_seq_idx" ON "events"("threadId", "type", "seq");
