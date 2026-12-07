# 模块：TaskLifecycle

**职责**：任务状态机（部分实现）。

- 状态：`draft → queued → running → paused → completed/failed/cancelled`（DB: pending/running/paused/done/failed/cancelled）。
- 服务：create/get/list/pause/resume/cancel/delete；retry-failed；retranslate-marked。
- 崩溃恢复：server runCleanup 将 `running` 重置为 `pending`。
- 延迟删除：`pending_delete` + delete_after 5 分钟，runCleanup 清理。
- 多任务隔离。
- 测试：`tests/integration/task/task.test.ts`。