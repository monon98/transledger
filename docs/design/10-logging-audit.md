# 10 · 日志与审计追溯

## 日志层次

1. 结构化运行日志（pino）：DEBUG/INFO/WARN/ERROR，JSON 行；**`logger.ts` 使用 `pino.destination({ sync: true })`，同步写入**；`server.ts`/`routes.ts` 本身不再直接写日志文件（统一走 pino）。可能阻塞事件循环（技术债）。
2. 审计日志（audit_log 表）：用户/系统操作记录，追加不可篡改。
3. 翻译轨迹（ledger）：每条翻译的翻译节点、尝试次数、耗时、结果；`channel` 字段语义明确为 `plain`/`glossary`/`fixed` 之一。
## 避坑对应

- 日志为同步写入（`sync: true`，见 `src/infrastructure/logging/logger.ts:17`），高并发/大日志下可能阻塞事件循环；建议改为异步写入 + rotation（未实现）。
- per-entry 审计字段齐全，支持按 taskId/nodeId/entryId/时间范围查询（`/audit`、`/audit/export`）。

## 追溯能力

- 按 taskId / nodeId / entryId / 时间范围查询。
- 导出某任务完整轨迹报告（Markdown/JSON）。
- 失败重试链路可追踪（attempts + errors）。
- UI 提供日志 tail 与过滤。


## 日志与审计（v2）

- 运行日志页手动刷新（不自动轮询），按日期分组展示，支持展开/折叠。
- 按日查询：`GET /logs?date=YYYY-MM-DD`（或 `limit/offset` 分页）；无 date 返回最近分批。
- 手动刷新：`POST /logs/refresh`。
- 默认保留 30 天可配置（`logRetentionDays`）；`GET/POST /settings/logs`；到期自动清理审计记录与过旧日志。
- `/logs` 默认返回最近 100 条；带分页/日期时返回 `{ date, lines, total, offset, limit }`。
## 限制与约束
- 日志同步写入，可能阻塞事件循环。
- `/audit` 仅返回最近 100 条；`/audit/export` 导出入口存在。
- 无按任务分文件 rotation；日志文件为 `data/daemon.log`。

## 模块补充：logging-audit（合并自 `docs/design/modules/logging-audit.md` · Round4 文档整合）

## 模块：Logging & Audit

**职责**：日志与审计（部分实现）。

- 结构化日志：pino（同步模式，`sync: true`）；按任务分文件（`logs/tasks/:id.log`）。
- 审计日志：`audit_log` 表（SQLite），追加；`process_log` 表。
- 追溯查询与导出：`/audit` API + DuckDB 导出。
- 未实现：异步 logging（pino async），审计不可篡改（无签名/哈希链）。
- 测试：`tests/unit/audit/duckdb.test.ts`；无独立 logging 测试。
