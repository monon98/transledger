# 模块：Storage

**职责**：持久化抽象。

- `Storage` Port：KV/文档/账本。
- 实现：`node:sqlite`（同步 API，WAL + busy_timeout 5000ms + foreign_keys）+ FS。
- 账本追加式；索引支持；**无流式读取**（未实现）。
- 表：tasks, ledger, entry_versions, glossary, nodes, proxy_subscriptions, proxy_endpoints, audit_log, process_log。
- 迁移：`ALTER TABLE ... ADD COLUMN` 兼容旧库。
- 未实现：LRU 缓存、内容寻址、异步 spawn、JSONL 导出自动。
- 测试：`tests/integration/storage/storage.test.ts`。