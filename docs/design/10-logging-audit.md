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
- 运行日志页提供结构化查看、级别/关键词/日期过滤、分页与可选实时尾随（见下文）。


## 运行日志控制台（现行）

- 运行日志页默认筛选当天；日期变更即筛选，可切换「全部日期」；支持关键词搜索（最长 200 字符、不区分大小写）和最低级别筛选（debug / info / warn / error），「仅错误」快捷切换 error。
- 日志按页展示，每页 20（默认）/ 50 / 100 条，支持上一页/下一页；当前页超出筛选后总页数时自动回到最后一页。页面统计本页已知级别的条数。
- 手动刷新会停止实时模式并重新拉取。勾选「实时日志」（默认关闭）后仅在本页且标签页可见时每 3 秒请求一次尾随数据，并在请求结束后排程下一次；离开页面或隐藏标签页即停止，返回后恢复，失败按间隔重试。未勾选时不会自动轮询。
- 页面把 Pino JSON 行解析为本地时间（含毫秒）、级别、消息与字段；额外字段可展开查看嵌套对象/数组，长原文可复制。非 JSON、截断或解析失败的行保留原始文本。
- 查询偏好（每页条数、关键词、级别、全部日期）持久化到 `localStorage('translate.logsPrefs.v1')`；旧 `logSearch`/`logLevel` 键在无新偏好或新偏好损坏时作为回退。加载失败保留上次成功结果，显示错误和「重试」；过期请求不覆盖新结果。
- 手动刷新确认：`POST /logs/refresh` 返回 `{ ok: true, refreshedAt }`，不再为了刷新整文件计数；运行日志页刷新直接查询 `GET /logs`。
- `GET /logs` 无分页/过滤参数时兼容旧契约，返回最近最多 100 条原始行数组；带 `date`/`q`/`level`/`limit`/`offset`/`tail` 任一参数时返回 `{ date, lines, total, offset, limit }`。`limit` 默认 100、限制在 1–1000；`q` 对整行原文做不区分大小写的字面搜索；`level` 表示最低严重级别；`tail=1`（或 `true`）只读主日志文件并返回末尾最多 `limit` 条匹配记录（忽略 `offset`）。按日期或关键词查询（非 tail）时纳入匹配的轮转文件（含 `.gz`）。结果按查询参数缓存，以日志文件 mtime/size 指纹失效，最多保留 32 项；tail 从末尾 4MB 窗口开始扩展，超过 64MB 窗口时 `total` 是窗口内下界；超大文件的精确计数不在单次浏览中做全量扫描。
- 日志保留期默认 30 天，可经 `GET/POST /settings/logs` 读取/保存；客户端把保留期调低时需确认（更早的运行日志与审计记录将到期清理）。写入日志级别经 `GET/POST /settings/log-level` 读取/切换，持久化到 app_settings 并即时生效。
- 实时推送（`/ws`）只推任务、翻译节点与进度状态，不再推送日志流；日志更新由运行日志页按上述方式拉取。
- 测试：`tests/unit/web/log-format.test.ts` 覆盖解析、格式化、级别计数、偏好回退与保留期响应；`tests/integration/http/logs-settings.test.ts`、`logs-bound.test.ts`、`log-level.test.ts` 覆盖设置校验/回读、日志边界/尾随与写入级别。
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
