# 10 · 日志与审计追溯

## 日志层次

1. 结构化运行日志（pino）：DEBUG/INFO/WARN/ERROR，JSON 行；**`logger.ts` 使用 `pino.destination({ sync: true })`，同步写入**；`server.ts`/`routes.ts` 本身不再直接写日志文件（统一走 pino）。可能阻塞事件循环（技术债）。
2. 审计日志（audit_log 表）：用户/系统操作记录，追加不可篡改。
3. 翻译轨迹（ledger）：每条翻译的翻译节点、尝试次数、耗时、结果；`channel` 字段语义明确为 `plain`/`glossary`/`fixed` 之一。
## 避坑对应

- 日志为同步写入（`sync: true`，见 `src/infrastructure/logging/logger.ts:17`），高并发/大日志下可能阻塞事件循环；建议改为异步写入 + rotation（未实现）。
- 审计记录含时间、任务、操作者、动作、目标、结果与备注；`/audit` 支持按 taskId、操作者、动作、结果、时间范围与关键词筛选及分页，`/audit/export` 复用同一组筛选条件导出全量匹配记录。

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
- `/audit` 默认每页 50 条、上限 200 条，按 `ts DESC, id DESC` 稳定排序，返回 `{ items, total, limit, offset, hasMore, retentionDays }`；筛选参数均参数化，关键词对多个文本字段做字面 `LIKE` 搜索并转义 `%`、`_`。
- `/audit/export` 导出当前筛选下的全部匹配记录（忽略 `limit`/`offset`）；CSV 带 UTF-8 BOM、全部字段、RFC 4180 引号转义与 CRLF，并对以 `=`、`+`、`-`、`@` 开头的文本加单引号防公式注入。
- 迁移 v8 新增 `idx_audit_task_ts(task_id, ts DESC, id DESC)` 与 `idx_audit_action_ts(action, ts DESC, id DESC)` 支撑任务/动作筛选分页。
- 审计页位于「审计日志」：按本地日期分组、中文动作/操作者/结果标签、行内详情与备注中文展示/原始文本回退、目标与任务可点击回填筛选；支持筛选、重置、每页 20/50/100、翻页、CSV 导出、保留期与本地时区说明，筛选与每页条数持久化到 `localStorage('auditFilters')`。
- 审计页仅进入页面或本页操作时加载，不再跟随全局刷新；可选 15 秒自动刷新，仅在页面可见且停留在审计页时运行，切走或标签页隐藏即停止，返回后恢复。加载失败保留上次成功数据并显示错误与重试，过期请求不会覆盖新结果。
- 无按任务分文件 rotation；日志文件为 `data/daemon.log`。

## 模块补充：logging-audit（合并自 `docs/design/modules/logging-audit.md` · Round4 文档整合）

## 模块：Logging & Audit

**职责**：日志与审计（部分实现）。

- 结构化日志：pino（同步模式，`sync: true`）；按任务分文件（`logs/tasks/:id.log`）。
- 审计日志：`audit_log` 表（SQLite），追加；`process_log` 表。
- 追溯查询与导出：`/audit` API + DuckDB 导出。
- 未实现：异步 logging（pino async），审计不可篡改（无签名/哈希链）。
- 测试：`tests/unit/audit/duckdb.test.ts`；审计查询/导出 API 见 `tests/integration/http/audit.test.ts`，Web 格式与页面逻辑见 `tests/unit/web/audit-format.test.ts`，浏览器交互见 `tests/e2e/audit.spec.ts`。
