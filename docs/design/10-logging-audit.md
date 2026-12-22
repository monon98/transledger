# 10 · 日志与审计追溯

> 现状基线：2026-12-22（HEAD e621eca）

## 日志层次

1. **结构化运行日志（pino）**：`src/infrastructure/logging/logger.ts`。全进程单一日志流：`FanoutStream` 把同一份 JSON 行同时写到 `process.stdout` 与一个 `RotatingFileStream`（`logger.ts:92-97`），文件路径为 `LOG_PATH`（默认 `data/daemon.log`），不是「每任务一个日志文件」。级别由 `env.LOG_LEVEL` 决定（未设置时 production 为 `info`，其余为 `debug`）。
2. **审计日志（`audit_log` 表）**：应用层追加的操作记录，可按条件查询、导出 CSV；**不是**密码学不可篡改（无签名/哈希链）。
3. **翻译轨迹（`ledger` 表）**：每条翻译的来源、翻译节点、尝试次数、耗时与结果。现行运行时用 `origin` 字段表示译文来源，取值 `free`/`reused`/`imported`/`manual`（`src/infrastructure/storage/repositories/ledger.ts` 约 :17、:32-39；写入见 `run-translation.ts:700`、`task-import-service.ts:319`、`:321`）；翻译节点 id 在 `node_id`。`channel`（及 `plain`/`glossary`/`fixed`）是旧库遗留列/旧语义，现行 `ledger` schema 已无该列（`migrations.ts` 仅在旧数据回填迁移中读取旧 `channel`），不得再当作现行运行时字段。

## 日志写入与轮转（现行）

- `RotatingFileStream`（`logger.ts:23-81`）：持有 fd **同步** `writeSync`，按累计字节数判断；当 `size > 0` 且本次写入将超过 `LOG_MAX_BYTES`（默认 10 MiB）时，在**下一次写入前**关闭句柄、把当前文件重命名为 `<path>.YYYYMMDD-HHmmss`（本地时间；同秒冲突追加 `.2`、`.3`…），再打开原路径新文件继续写。轮转失败则继续用原句柄直写；直写失败会尝试重开补写一次，仍失败则吞掉（fail-open，日志异常不阻断业务）。
- **写入仍是同步 I/O**：`writeSync` 在高并发/大日志下仍可能阻塞事件循环；异步日志写入（pino async destination / 异步文件流）**未实现**。旧文档的 `pino.destination({ sync: true })` 描述已被上述自定义同步轮转流取代。
- 旧文档的「`logs/tasks/:id.log` 按任务分文件」与「无 rotation」均不是现状：只有一个进程级日志文件及其轮转副本。
- 运行期级别切换：`LOG_LEVELS = ['silent','error','warn','info','debug','trace']`；`setLogLevel` 更新根 logger 与 `childLoggers` 注册表中已创建的全部子 logger，即时生效无需重启（`logger.ts` 约 :100-127）。`GET/POST /settings/log-level` 读写 `app_settings.logLevel`；POST 保存成功（保存异常被吞掉但内存级别仍切换）后返回 `{ok:true, level}`。

## 轮转清理与保留期

- 后台清理任务 `src/runtime/daemon/cleanup-jobs.ts`（约 :137-175）在服务 `runCleanup` 时执行，连同其他清理任务周期运行（`server-app.ts` 启动时执行并每 300000ms 调度）：
  - **审计日志**：删除 `audit_log` 中 `ts` 早于 `now - logRetentionDays * 86400000` 的记录；保留期取自 `app_settings.logRetentionDays`，默认 30 天，非法/≤0 回退 30。
  - **轮转日志**：只扫描与 `LOG_PATH` 同目录、文件名以 `<basename>.` 开头的已切分文件；`mtime` 超过保留期的删除（未压缩与 `.gz` 都删）；未压缩、`size > 0` 且 `mtime` 超过 1 小时的文件先用 `createGzip` 异步压缩为 `<file>.gz` 后删除原文件。**当前活动日志文件不在清理范围**。日志轮转本身由 `logger.ts` 同步完成，压缩/过期删除才是异步清理任务职责。
- 保留期设置：`GET /settings/logs` → `{retentionDays}`（默认 30）；`POST /settings/logs {retentionDays}` 仅接受正整数（非数字/小数/≤0 返回 400 `{error:'retentionDays must be a positive integer'}`），成功返回 `{ok:true, retentionDays}` 并落库；运行日志与审计记录共用该保留期，调低后旧数据/旧轮转文件会在后续清理中到期删除。

## 审计查询与导出（现行）

- `GET /audit`（`ops-routes.ts`）实际支持的查询参数：`limit`（默认 50，上限 200）、`offset`、`actor`（`user` 表示人工；`system` 兼容空串/NULL 的历史系统记录）、`action`、`result`、`taskId`（别名 `task_id`）、`from`/`to`（毫秒时间戳，`from` 含、`to` 不含）、`q`（对多个文本字段做字面、不区分大小写的 `LIKE` 搜索，转义 `%`/`_`，最长 200 字符）。**不存在**按 `nodeId`/`entryId` 过滤，也没有 `date` 参数；需要按任务/节点追溯译文时应查 `ledger`/`entry_versions`/`entry_backups`，不是 `/audit`。
- 响应 `{ items, total, limit, offset, hasMore, retentionDays }`，按 `ts DESC, id DESC` 排序；迁移 v8 建了 `idx_audit_task_ts(task_id, ts DESC, id DESC)` 与 `idx_audit_action_ts(action, ts DESC, id DESC)`。
- `GET /audit/export`：复用 `/audit` 的同一组筛选参数（忽略 `limit`/`offset`），导出全部匹配记录；返回 `text/csv; charset=utf-8`、`Content-Disposition: attachment; filename="audit.csv"`、`Cache-Control: no-store`。CSV 带 UTF-8 BOM，列为 `id,ts,task_id,actor,action,target,result,meta`，RFC 4180 引号转义 + CRLF，对以 `=`、`+`、`-`、`@` 开头的文本前置 `'` 防公式注入（数值 `ts` 除外）。
- **不存在**「导出 Markdown/JSON 轨迹报告」的审计路由；`GET /tasks/:id/export` 是译文包导出（zip/txt/json，见 [29-zip-import-export.md](29-zip-import-export.md)），不是审计轨迹报告。
- `src/application/audit/duckdb-export.ts` 的 `exportLedgerForDuckDb` 只是离线函数，仅单测调用（`tests/unit/audit/duckdb.test.ts`），**没有**对应 HTTP/API 端点；不要把它写成可用接口。（该文件路径本轮 A3 未移动。）
- `audit_log` 写入点包括术语变更（`glossary.*`）、人工台账/版本操作（`ledger.*`）、代理端点健康自动移除（如 `endpoint_removed_ping_failed`）等，动作/目标/结果/备注字段结构见上。

## `process_log` 与表清单

- 不存在 `process_log` 表；当前数据库共 15 张表：`tasks`、`queue`、`ledger`、`checkpoint`、`nodes`、`audit_log`、`glossary`、`proxy_endpoints`、`proxy_subscriptions`、`proxy_settings`、`entry_versions`、`entry_backups`、`artifacts`、`app_settings`、`glossary_translate_jobs`（迁移定义见 `src/infrastructure/storage/migrations.ts`，架构索引见 [system.md](../architecture/system.md)）。

## 运行日志控制台（Web 现行）

- 运行日志页（`web/src/pages/logs.ts`）默认筛选当天；日期变更即筛选，可切换「全部日期」；支持关键词搜索（最长 200 字符、不区分大小写）和最低级别筛选（debug / info / warn / error），「仅错误」快捷切换到 error。
- 每页 20（默认）/ 50 / 100 条，支持上一页/下一页；当前页超出筛选后总页数时自动回到最后一页。页面统计本页已知级别的条数。
- 手动刷新会停止实时模式并重新拉取。勾选「实时日志」（默认关闭）后仅在本页且标签页可见时每 3 秒请求一次尾随数据，并在请求结束后排程下一次；离开页面或隐藏标签页即停止，返回后恢复，失败按间隔重试。未勾选时不会自动轮询。
- 页面把 Pino JSON 行解析为本地时间（含毫秒）、级别、消息与字段；额外字段可展开查看嵌套对象/数组，长原文可复制。非 JSON、截断或解析失败的行保留原始文本。
- 查询偏好（每页条数、关键词、级别、全部日期）持久化到 `localStorage('translate.logsPrefs.v1')`；旧 `logSearch`/`logLevel` 键在无新偏好或新偏好损坏时作为回退。加载失败保留上次成功结果，显示错误和「重试」；过期请求不覆盖新结果。
- 手动刷新调用 `GET /logs`；`POST /logs/refresh` 只返回 `{ ok: true, refreshedAt }`，不读文件、不执行清理。
- `GET /logs`（`ops-log-routes.ts`）：无 `limit`/`offset`/`date`/`q`/`level`/`tail` 任一参数时保持旧契约，返回最近最多 100 条原始行数组；带任一参数时返回 `{ date, lines, total, offset, limit }`。`limit` 默认 100、夹紧 1–1000；`offset` 默认 0；`q` 对整行原文做不区分大小写的字面搜索；`level` 为最低严重级别（也接受 pino 数字/trace/fatal，`all` 等同不过滤）；`tail=1`（或 `true`）只读主日志文件并返回末尾最多 `limit` 条匹配记录（忽略 `offset`）。按日期或关键词查询（非 tail）时纳入匹配的轮转文件（含 `.gz` 流式解压）；结果按文件 mtime/size 指纹缓存，最多 32 个参数组合。tail 从末尾 4MB 窗口开始扩展，超过 64MB 窗口时 `total` 是窗口内下界。读取异常时有分页参数返回空页结构（`total:0`），旧模式返回空数组。
- 日志保留期与写入级别设置位于运行日志页；客户端把保留期调低时需确认（更早的运行日志与审计记录将到期清理）。
- 实时推送（`/ws`）只推任务、翻译节点与进度状态，不推送日志流；日志更新由运行日志页按上述拉取方式获取。
- 审计页（`web/src/pages/audit.ts`，位于「审计日志」）：按本地日期分组的六列表格，操作者/动作/结果/备注中文化、未知值原样展示，长目标可点击回填关键词、任务 ID 可点击回填任务筛选；行内展开备注详情或原始文本回退。筛选支持关键词、任务 ID、操作者、动作、结果、起止日期，可重置；每页 20/50/100；筛选与每页条数存 `localStorage('auditFilters')`（页码不持久化，刷新回第一页）。支持导出当前筛选 CSV，加载中/失败保留旧数据并提供重试；仅在本页加载与刷新，可选 15 秒自动刷新，切走或标签页隐藏即停止，返回后恢复；过期请求不覆盖新结果。
- 测试：`tests/unit/web/format/log-format.test.ts`、`tests/unit/web/format/audit-format.test.ts`、`tests/integration/http/logs-settings.test.ts`、`logs-bound.test.ts`、`log-level.test.ts`、`tests/integration/http/audit.test.ts`、`tests/e2e/audit.spec.ts`、`tests/unit/audit/duckdb.test.ts`。

## 限制与约束

- 日志写入同步（`writeSync`），高并发/大日志下可能阻塞事件循环；异步写入未实现（历史技术债，现状保留）。
- 审计记录应用层只追加，但没有签名/哈希链，具备数据库写权限者仍可篡改；`/audit` 只覆盖保留期内记录。
- 无按任务分文件的日志轮转；日志文件默认 `data/daemon.log`（`LOG_PATH` 可覆盖）。
- `/audit/export` 导出 CSV 仅依据当前筛选，不含节点/词条维度的查询参数；轨迹级导出没有专用端点。
- 旧文档的 `logs/tasks/:id.log`、`process_log`、Markdown/JSON 轨迹报告、`?nodeId=`/`?entryId=` 审计筛选、`channel` 三值语义均已过时并删除；如需历史背景，见 [设计历史归档](../audits/design-history-archive.md)。
