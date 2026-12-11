# 模块：Logging & Audit

**职责**：日志与审计（部分实现）。

- 结构化日志：pino（同步模式，`sync: true`）；按任务分文件（`logs/tasks/:id.log`）。
- 审计日志：`audit_log` 表（SQLite），追加；`process_log` 表。
- 追溯查询与导出：`/audit` API + DuckDB 导出。
- 未实现：异步 logging（pino async），审计不可篡改（无签名/哈希链）。
- 测试：`tests/unit/audit/duckdb.test.ts`；无独立 logging 测试。