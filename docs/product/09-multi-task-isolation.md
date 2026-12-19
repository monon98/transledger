# 09 · 多任务隔离

- 每任务独立：profile、workDir、queue、ledger、术语快照、日志文件。
- 共享仅限：全局术语库、翻译节点注册表、审计中心。
- 任务间无锁竞争：各自 worker；全局资源（翻译节点配额）通过 NodeRegistry 协调。
- 任务状态独立持久化；一个任务崩溃不影响其他。
- 多任务并行：worker 池按任务分配并发配额。
- 进度互不影响：各自 checkpoint 与进度推送。
- **状态机权威**：每个任务的 pipeline 状态持久化于 SQLite，崩溃恢复以 ledger 为准，避免 advisory-only 状态文件。
## 实现状态/限制
- 全局术语库：✅ 已实现（`glossary.task_id=''` 为全局行，任务行按 `task_id` 独立；不做跨任务自动提升）。
- NodeRegistry 协调翻译节点配额：⚠️ 内存列表；无 per-task 配额。
- 崩溃恢复：✅ server runCleanup 将 running→pending；ledger 权威。
- SSE 推送：✅ `/events`，但无断点续传/重连语义。
