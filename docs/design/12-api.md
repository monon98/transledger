# 12 · API 行为说明

> 端点清单、方法、路径、请求参数与请求体/响应 schema 的唯一来源是运行中的 Swagger：
> [Swagger 交互文档](/swagger) · [OpenAPI JSON](/swagger/json)。
> 本文只记录**跨接口行为契约与不明显的生效语义**，不再维护逐端点表格，避免与路由 schema 漂移。
> 文档默认：非生产开启、生产关闭（`API_DOCS_ENABLED` 可显式覆盖）；生产默认访问 `/swagger` 为 404，认证开启时匿名访问会先得到 401。WebSocket 路由由插件主动隐藏，不在 OpenAPI 中。

## 通用约定与认证

- 所有路由**无 `/api` 前缀**。认证默认开启，仅精确 `AUTH_ENABLED=false` 关闭；认证开启时除白名单外都要求 `Authorization: Bearer <token>`，失败 401 `{error:'unauthorized'}`。
- 公开白名单：`GET /`、`/ui`、`/app`、`/web/*`、`/health`、`/readyz`、`POST /auth/login`、`GET /auth/session`、`POST /auth/logout`。`/swagger` 与 `/swagger/*` 仅在文档开启时加入白名单，且只放行 GET/HEAD。
- 登录：`POST /auth/login {username,password}` → `{token,expiresAt}`。单管理员模型，token 是 32 字节随机 hex，只存进程内存，TTL 24 小时，重启失效；同 IP 15 分钟内失败 10 次锁定 15 分钟并返回 429 `{error:'too many attempts'}`。默认账号/密码 `admin`/`admin`（`ADMIN_USER`/`ADMIN_PASS`）。
- 会话：`GET /auth/session` 无需令牌，返回 `{authEnabled, authenticated}`；认证关闭时 `authenticated=true`。`POST /auth/logout` 幂等返回 `{ok:true}`，携带有效 token 时删除该 token。
- WebSocket：认证开启时先 `POST /auth/ws-ticket`（需 Bearer）取一次性 60 秒 ticket，再连 `/ws?ticket=...`；不再接受 `?token=` 或在 WS 上带 Bearer。握手成功即收到 `{type:'hello'}`；服务端约每 3 秒广播 `{type:'progress',tasks,nodes,ts}`，任务事件另行广播。无 SSE `/events`、无事件回放/补发。前端当前未在启动时连接 WS，主要依赖任务/导入轮询兜底。
- **错误形态不统一**：部分接口用 400/401/404/409/410/429/500/503 + `{error,message?}`；另有不少业务失败仍以 HTTP 200 + `{ok:false,error,message?}` 返回。客户端必须同时检查状态码与 `ok`/`error`，不能只看 2xx。
- 前端请求层将非 2xx 统一为 `ApiError`（保留状态码，提取 `message`/`error`/`code`/`detail`）；`assertApiSuccess(payload)` 处理 HTTP 200 但 `ok:false` 的失败。401 会清本地 token 并弹出登录态，不自动重试；登录接口自身的 401 直接提示密码错误。

## 任务

- **导入**：`POST /tasks` 与 `POST /tasks/import-zip`（multipart）都异步导入并返回 `{id,name,importing:true,...}`；缺省 id 等于任务名。默认任务名 = 原文件名去扩展名 + `-YYMMDD.hhmmss`（本地时间），显式 `name`/`taskName` 优先。重复 id 返回 409。
- **目标语言**：解析顺序为 显式 `targetLang` → 基任务语言（`baseTaskId`）→ 全局导入默认（`GET /settings/target-lang`，初始 `zh-CN`）。19 种白名单语言（见 `src/domain/translation/languages.ts`），常见中文别名会归一，大小写/首尾空白不敏感；显式不支持值 400 `{ok:false,error:'unsupported-target-lang',message}`。基于任务创建时显式语言必须与基任务一致，否则 400 `base-task-lang-mismatch`。语言随任务落库，之后改全局默认不影响已有任务。
- **启动/恢复**：`POST /tasks/:id/run` 只允许 `pending|paused|failed|done` 且术语分析完成的非导入/非删除/非取消任务；成功先原子转 `running` 再异步起 worker，返回 `{ok:true,id,targetLang}`。body 可选 `targetLang`：未传沿用任务保存语言，旧任务无值/未知值回落 `zh-CN`（不读全局默认）；任务已有非空译文时显式换语言返回 `target-lang-locked`。每次受理都会应用代理池待应用设置快照。
- **暂停/取消/暂停全部**：仅对数据库仍为 `running` 且有 worker 的任务登记停止请求，返回 `{ok:true,stopping:true}`（`pause-all` 返回 `{ok:true,affected}`）；终态由 worker 在当前批次边界写入并广播。`POST /tasks/:id/resume` 是旧兼容路径，返回 `{ok:false,error:'use-run'}`，不改变状态。
- **删除**：运行中/导入中/已 `pending_delete` 等有状态门禁。导入中的任务立即取消清理；`pending` 且已结算译数为 0 时立即物理删除；其余先原子标记 `pending_delete`（约 5 分钟延迟）并尽量导出最终 JSON 产物，随后由后台清理。清理只删任务归档/工作目录，不删最终产物文件。
- **重试/重译**：`retry-failed` 仅允许 `failed|done|pending|paused` 且无运行/导入 worker，重置失败条目并备份旧译文；`retranslate-marked` 同一门禁，只把标记条目入队；返回 `{ok:true,count}`。`terms/extract` 在导入中/运行中拒绝，成功重新提取并持久化 checkpoint；`versions` 支持 `managed=1`/`paged=1`（pageSize 夹紧 1–500），附 `stateCounts`/`backupTarget`；`retranslate-entries` 只返回版本数 ≥2 的条目。
- **导出**：`GET /tasks/:id/export?format=zip|txt|json`。显式 `zip` 依赖 `data/tasks/<id>/manifest.json`，缺失/非法返回 404 `{error:'zip manifest not found'}`，不做兜底；无格式且无有效 manifest 时按模板走 txt 或 JSON。详见 [29-zip-import-export.md](29-zip-import-export.md)。

## 翻译节点与并发

- `GET /nodes` 按 `priority DESC, id ASC`，含节点类型、启用状态、优先级、失败/熔断/冷却信息。
- `POST /nodes/:id` 与 `/nodes/:id/enabled` 是行为相同的兼容别名；body 只接受 `enabled`（布尔）和/或 `priority`（安全整数），至少一个，不做类型转换、不忽略未知字段；非法 400，节点不存在 404，成功 `{ok:true,node}`。不存在 `/nodes/:id/health-check`、`/nodes/:id/stats` 路由。
- 全局词条并发 `GET/POST /settings/entry-concurrency` 范围 1–200 的整数，POST 只接受 `{value}`（不做取整/钳制/类型转换），成功 `{ok:true,value}`，下一次开始翻译生效。

## 术语库

- 作用域：未给 `taskId` 为全局术语；任务作用域使用该任务的 `target_lang`，全局/`all` 作用域用 `zh-CN`。新增/编辑术语支持 `createOnly`、人工低频确认（人工词条 count<5 未带 `confirmLowFrequency:true` 返回 `{ok:false,lowFrequency:true,needsConfirm:true}`)、`kind=keep` 不保存译文；空 `fixed` 术语会尝试自动翻译并回填。
- 默认跳过人工译文/人工台账条目；显式 `includeManual=true` 才会覆盖或纳入（`translate-all` 用 `overwriteManual=true` 覆盖人工术语，`retranslate-affected` 另有 `includeNoTranslation`）。异步翻译任务同作用域复用，进度/结果含 `skippedManual` 与 `pendingTranslation` 等状态；单术语翻译未指定节点时取前 3 个启用节点共识，指定节点时写人工来源，并发在途返回 `{ok:false,busy:true}`。
- `translate-all` 只处理 fixed 术语；`translate-pending` 只补译空 fixed 术语；批量删除只删 `candidate` 且 `count <= maxCount` 的非人工词条，`scope` 缺省/`all` 跨全部作用域，`global`/空串仅全局，其他作为任务 ID。
- 冲突检测区分 kind/target 冲突与仅大小写不同的提醒。删除术语可联动重置并异步标记受影响词条重译。

## 账本与审校

- 查询默认整表兼容；`paged=1` 时支持分页与 `status/sourceKeyword/targetKeyword/regex`；超大任务拒绝未分页整表拉取。批量接口只处理提交的 `entries`（当前页），返回可核对的 affected/unchanged/invalid 等计数；批量设为翻译完成只对 `needs_retranslate` 生效。
- 人工保留原文会备份旧译文（优先台账旧译文，其次最新非空候选）；`restore-backup` 消耗备份并恢复（来源可为 ledger 或 candidate）。`apply-translation` 文本等于原文时落 `kept_original/manual_keep`，否则落 `translated/origin=manual`，先备份不同旧译文，清队列/候选，未变化不谎报成功。`translate-candidates` 并行请求启用节点生成候选（单节点超时不阻塞其余），不改账本。
- `POST /ledger/validate-all` 同步执行；传 `async:true` 返回 202 与 `jobId`，进程内单飞（已有任务运行中返回 `{error,jobId,status:'running'}`）。`current` 返回运行中或最近一次任务/最近结果，空闲 `{status:'idle'}`；jobId 查询/取消的失败也以 HTTP 200 `{error}` 返回。详见路由 schema 与 [10-logging-audit.md](10-logging-audit.md)。

## 代理池

- 代理池的 `settings`、`max-parallel`、`max-active` 写入的是**待应用快照**（`POST /proxy/settings` 可部分合并、严格字段范围、未知字段拒绝），成功返回 `{ok:true,applied:false,...}`；只在下次 `POST /tasks/:id/run` 受理时由 `applyProxySettingsSnapshot()` 应用，运行中不热切换。`GET /proxy/settings` 的 `pending` 表示存在待应用快照；`GET /proxy` 展示当前有效值及端点/订阅/刷新进度。
- `POST /proxy/enabled` 是独立即时开关，不进入待应用快照。端点输出不回传凭据明文，只给 `hasCredentials`；选路策略支持 `latency_rr`（默认）/`round_robin`/`fastest`，优先启用且健康端点，遵守 `maxActive`/`maxParallel` 软门控。出口侧有按 IP/端点的令牌桶限流（默认 10 次/秒、突发 20）。刷新/健康检查/导入/删除订阅等的 busy、失败字段与自动移除行为见 [32-proxy-pool.md](32-proxy-pool.md)；无独立凭据管理/轮换接口。

## 产物、审计、日志与设置

- **产物**：按当前保留期实时判断过期，过期详情 410、下载/已删除/缺失 404，查询默认只返回保留期内记录。删除产物记录时，仅当没有其他未删除记录引用同一规范化文件才删磁盘文件；任务删除不删产物。`POST /artifacts` 为内部登记接口，kind 仅 `final`，文件必须已存在且位于允许的输出目录，`id` 由服务端生成（客户端传入 400）。保留期 `GET/POST /settings/artifacts` 默认 7 天、范围 1–3650。
- **审计**：`GET /audit` 分页查询，`actor=user` 表示人工记录、`actor=system` 含空串/NULL 的历史系统记录；`from` 含、`to` 不含（毫秒时间戳）；`q` 做转义后的字面 LIKE；保留期与日志共用设置。`GET /audit/export` 忽略分页导出全部匹配 CSV（UTF-8 BOM、CRLF、RFC4180 转义、防公式注入），无 Markdown/JSON 轨迹报告或 DuckDB HTTP 导出。
- **运行日志**：`GET /logs` 不带查询参数时返回最近最多 100 行数组（旧契约）；带 `limit/offset/date/q/level/tail` 任一参数时返回 `{date,lines,total,offset,limit}`。`limit` 1–1000、`offset` 默认 0；`tail=1` 只看主日志末尾（超 64MB 时 total 为窗口下界）；日期/关键词查询会纳入轮转文件，结果按文件指纹缓存（最多 32 组）。`POST /logs/refresh` 仅确认刷新时间，不读文件不清理。`GET/POST /settings/logs` 控制日志与审计共用保留期，POST 要求正整数。
- **设置**：`GET/POST /settings/log-level` 间即生效并持久化，支持 `level` 或 `value`，合法级别 `silent/error/warn/info/debug/trace`。`settings/target-lang` 与 `settings/code-filter` 刻意无 Fastify body schema（避免默认 AJV `coerceTypes` 把字符串/数字强转），为手写严格校验，未知字段/错误类型一律 400，不做部分落库；`settings/code-filter` 关闭后只放行 `skipReason='code'` 规则，对之后的新导入与下一次全量校验生效，存量需重新导入或手动全量校验。`settings/target-lang` 仅作为之后新建/导入任务未显式指定且无基任务时的缺省，不影响已有任务。
- 旧文档提到的以下端点均不存在：`/tasks/:id/incremental/preview|apply`、`/nodes/:id/health-check|stats`、`/terms/promote`、SSE `/events`、审计 Markdown/JSON 轨迹报告、DuckDB HTTP 导出；普通短词条多次翻译确认也未实现。

## 相关文档

- 任务导入导出与 ZIP 限额/报告：[29-zip-import-export.md](29-zip-import-export.md)
- 代理池池化/订阅/限流细节：[32-proxy-pool.md](32-proxy-pool.md)
- 日志、审计、保留期与轮转：[10-logging-audit.md](10-logging-audit.md)
- 过滤与门禁：[30-filtering-and-gates.md](30-filtering-and-gates.md)
- 模块边界与系统结构：[system.md](../architecture/system.md)
