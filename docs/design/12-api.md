# 12 · API 契约

> 所有路由 **无 `/api` 前缀**（直接 `/tasks` 等）。认证默认关闭，启用后除白名单外需 `Authorization: Bearer <token>`。

## 通用
- `GET /health` → `{ ok: true }`
- `GET /ui` / `GET /app`：Web UI 入口
- `GET /`：302 重定向到 `/ui`（认证白名单，无需登录）
- `GET /web/*`：静态资源
- `POST /auth/login` {username,password} → `{token}`（认证开启时）

## 前端错误契约（Web 请求层）
- HTTP 非 2xx 由 `web/src/api.ts` 的 `apiResponseError` 归一化为 `ApiError`：保留 HTTP 状态码作为展示前缀，并从响应体提取 `message`/`error`（优先 `message`，截断至 240 字）及可选 `code`、`detail`、`payload`；`downloadWithAuth` 失败同样走该结构化错误，客户端超时抛 `code='timeout'` 的 `ApiError`。
- 业务失败仍可能以 HTTP 200 + `{ ok: false, error, message?, code? }` 返回。页面写操作统一调用 `assertApiSuccess(payload)`：成功原样返回；失败抛出 `ApiError`，`code` 优先取响应体字符串 `code`，否则在 `ok === false` 时取字符串 `error`，`detail` 取 `extractApiFailureMessage`。页面按操作前缀提示，不得把业务失败当成功。
- 该处理属于前端兼容层，不代表后端所有业务错误已改为非 2xx 状态码；新增接口或页面仍按实际响应契约处理。

## 任务
- `GET /tasks`：任务列表；支持 `?excludePendingDelete=true|1` 排除 `pending_delete`，以及 `?status=<状态>` 精确筛选。每行附聚合进度、状态计数、运行耗时及运行中的在途负载（若有）。
- `POST /tasks`：创建任务（body: profile, entries, skipTermAnalysis, baseTaskId?, forceReanalyzeTerms?, name?, fileName? 等；name 未提供时默认 `{fileName}-{serializedTime}`。`baseTaskId` 触发术语继承+补充/翻译复用；`forceReanalyzeTerms=true` 时不继承术语只重新分析）
- `POST /tasks/import-zip`：zip 一层导入（multipart：file + profile/name/skipTermAnalysis/baseTaskId/forceReanalyzeTerms 字段，字段与文件顺序无关；单 zip ≤100MB、单文件 ≤50MB，见 [29](29-zip-import-export.md)）
- `GET /tasks/:id/export`：导出任务（`?format=zip` 按原压缩包结构导出；`?format=txt`/`?format=json` 等单文件导出）
- `GET /tasks/:id/progress`：进度
- `POST /tasks/:id/run`：启动或恢复翻译；仅 `pending`、`paused`、`failed`、`done` 可启动，且术语分析必须完成。数据库状态与运行中的任务集合共同防重入；缺失、导入中、运行中、`pending_delete`、`cancelled` 等状态返回 `{ok:false,error,message}`（任务状态在检查后被并发修改时返回 `task-state-changed`）。成功后状态先原子转为 `running`，再异步启动 worker，响应 `{ok:true,id}`。
- `POST /tasks/:id/pause|cancel`：只接受数据库中为 `running` 且有后台 worker 的任务；不存在/非运行返回 `{ok:false,error,message}`，受理返回 `{ok:true,stopping:true}`。这里只登记停止请求，不提前改终态；worker 在当前批次边界停止并回滚未完成的认领后，才写入 `paused`/`cancelled` 并广播。
- `POST /tasks/pause-all`：遍历运行中的任务集合，仅对数据库状态仍为 `running` 的任务登记暂停请求，返回 `{ok:true,affected}`；终态同样由各 worker 在批次边界写入。
- `POST /tasks/:id/resume`：旧兼容路径，不再直接改成 `running` 或启动 worker；任务存在时返回 `{ok:false,error:'use-run',message}`，恢复统一使用 `POST /tasks/:id/run`。
- `DELETE /tasks/:id`：任务不存在、正在运行（含数据库残留 `running`）或已 `pending_delete` 时返回对应 `{ok:false,error,message}`。正在导入的任务先取消导入并立即清理，返回 `{ok:true,deleted:true,immediate:true,cancelledImport:true}`；`pending` 且无已翻译词条的任务立即清理，返回 `{ok:true,deleted:true,immediate:true}`。其余可删除状态先原子标记 `pending_delete`（约 5 分钟后物理清理），再尽力导出最终 JSON 并登记到产物管理，返回 `{ok:true,pendingDelete:true,exported,deleteAfter,message}`；并发改变状态返回 `task-state-changed`。任务清理不删除最终产物文件；导出失败也不取消已完成的删除标记。
- `POST /tasks/:id/retry-failed`：重试失败条目（重置 failed→pending，保存旧译文版本）；仅 `failed`、`done`、`pending`、`paused` 且无运行中/导入中 worker 的任务可受理，不再把 `cancelled`、`pending_delete` 等状态覆盖回 `pending`。
- `POST /tasks/:id/retranslate-marked`：重译已标记（retranslate=1）条目；任务状态门禁与 `retry-failed` 相同，仅标记词条会入队并转为 `pending`。
- `GET /tasks/:id/versions`（可选 `?managed=1`）：词条版本列表；每个条目附 `backupTarget`（当前条目的旧译文或保留原文前的候选译文备份，无则 null）。`managed=1` 仅返回待选择（`retranslated`）与需重译（`needs_retranslate`）词条并附 `stateCounts`（各状态全量计数，非当前页计数）。传 `paged=1` 时按 `page`（默认 1）与 `pageSize`（默认 100，夹紧到 1–500）返回 `{ entries, total, page, pageSize, stateCounts }`；`managed=1` 的分页查询在数据库内排序，先按 `idx` 升序列出待选择，再按 `idx` 升序列出需重译，`total` 与 `stateCounts` 不受当前页影响。不带 `paged=1` 时保持 `{ entries }` 形态，`managed=1` 时额外附 `stateCounts`。
- `POST /tasks/:id/versions/:versionId/select`：选择版本替换当前译文
- `POST /tasks/:id/versions/:idx/clear-selection`：清除版本选择
- `GET /tasks/:id/retranslate-entries`：仅返回 `entry_versions` 计数 >= 2 的 idx（字段含 `versionCount`、`backupTarget`）；支持 `?includePendingDelete=false`（默认 false）

## 翻译节点
- `GET /nodes`：翻译节点列表（按 `priority DESC, id ASC` 排序），每行含 `type`、`enabled`、`priority`、`max_chars`、`batch`、`adult`、`failure_count`、`last_failure_type`、`circuit`、`cooldown_until` 等字段。
- `POST /nodes/:id`、`POST /nodes/:id/enabled`（旧兼容别名，行为相同）：JSON body 只允许 `enabled`（布尔）与/或 `priority`（安全整数），至少一个字段，不转型、不忽略未知字段。成功返回 `{ok:true,node}`（含同值保存）；非法体返回 400 `{error}`；节点不存在/空 ID 返回 404 `{error:'node not found'}`；持久化异常返回 500 `{error:'failed to update node'}`。配置在后续调度读取时生效。
- 全局并发：`GET /settings/entry-concurrency` → `{value}`（默认 5，读取时兼容历史值并按 1–200 取整/钳制）；`POST /settings/entry-concurrency {value}` 只接受 1–200 的 JSON 整数，非法值返回 400 `{error}` 且不落库，成功返回 `{ok:true,value}`，持久化异常返回 500 `{error}`；下次开始翻译时生效。

> 无 `/nodes/:id/health-check`、`/nodes/:id/stats` 端点；健康/熔断由调度器冷却期维护。

## 术语
- `GET /glossary`：术语分页列表（query：`scope`、`kind`、`pending`、`q` 关键词按术语/译文过滤、`targetSource=manual|auto`（别名 `target_source`）只筛选译文非空的人工/自动来源、`page`、`pageSize`）
- `POST /glossary/:term`：更新术语
- `DELETE /glossary/:term`：删除术语（无 body 或可选 JSON body；`taskId`/`retranslateAffected` 支持 query 与 body）
- `POST /glossary/:term/translate`：按术语标记源文命中词条需重译（不翻译术语本身）；默认跳过人工台账条目，body/query `includeManual=true` 才强制纳入，返回 `{ok, affected, skippedManual}` 并写审计 `glossary.translate`
- `POST /glossary/:term/translate-single`：单术语翻译（未指定翻译节点时按翻译节点优先级取前 3 个已启用翻译节点共识，返回带票候选及 `attempted/errors/sampled/unanimous` 供前端区分一致共识与部分翻译节点失败；指定翻译节点时只写 fixed，单翻译节点失败默认最多尝试 5 次且仍只调用该翻译节点；显式指定翻译节点落库写 `target_source=manual/target_node_id/reviewed_at`；同作用域+术语在途并发返回 `{ok:false,busy:true}`）
- `POST /glossary/translate-all`：异步一键翻译当前作用域 fixed 术语（多翻译节点共识，只写 fixed；默认跳过 `target_source=manual` 人工译文，请求 `overwriteManual:true` 才覆盖；响应、任务进度与结果含 `skippedManual`（人工术语 + 联动重置时跳过的人工台账），返回 `jobId/total/job`，同作用域运行中复用）
- `POST /glossary/translate-pending`：异步批量补译空 fixed 术语（同作用域运行中复用任务；任务进度/结果含联动重置时跳过的人工台账计数 `skippedManual`）
- `GET /glossary/translate-jobs/:jobId`：查询一键翻译 / 批量补译任务进度与结果（含 `skippedManual`）
- `POST /glossary/translate-jobs/:jobId/cancel`：取消运行中的一键翻译 / 补译任务
- `GET /glossary/conflicts`：术语冲突检测（kind/target 冲突 + 仅大小写不同提醒）
- `POST /glossary/:term/retranslate-affected`：重译受影响词条（query/body `taskId` 限定范围；默认跳过 `no_translation` 与人工条目 `origin=manual/manual_keep`，显式 `includeNoTranslation=1/true`、`includeManual=1/true` 时一并强制重置；响应含 `skippedManual`）

## 代理池
- `GET /proxy`：状态与端点（含 thresholds、subscriptions 元数据、subscriptionUrls 兼容字段、`refreshProgress`：`{active,total,completed,currentUrl,startedAt,finishedAt}`）
- `POST /proxy/enabled` {enabled}
- `POST /proxy/max-parallel` {maxParallel}
- `POST /proxy/max-active` {maxActive}
- `POST /proxy/add-endpoint` `{host, port, protocol, username?, password?}`：向全池手动添加一个未激活、无上游订阅的端点并落盘。`host` 只接受主机名/IPv4/方括号 IPv6（去空白、转小写），`port` 为 1–65535 的整数，`protocol` 仅 `http/socks5`；凭据可选，密码不能脱离用户名。成功返回 `{ok:true, endpoint, total}`，`endpoint` 只含 `hasCredentials` 不回传凭据明文；业务校验失败（含同协议+主机+端口已存在、覆盖原端点被拒绝）返回 `{error}`，缺必填字段/类型不符/未知字段由 Fastify schema 返回 400。详见 32 号 §2.0。
- `POST /proxy/import` {yaml, subscriptionUrl?}
- `POST /proxy/import-url` {url} → `{imported, updated, total, subscription}`
- `POST /proxy/remove-subscription` {url} → `{removedSubscription, affectedEndpoints, subscriptions}`（默认不删端点）
- `POST /proxy/refresh`：`{url?}` 刷新全部或单个 → `{imported, updated, removedSubscriptions, failures:[{url,error,failCount,removed}], total}`；刷新全部进行中再次请求返回 `{error,busy:true,refreshProgress}`
- `POST /proxy/refresh-subscription` {url} → 成功 `{url, imported, removed:false, removedSubscriptions:[], failures:[], total}`；失败必返 `error/lastError/failCount`，达失败阈值自动移除时 `removed:true` 且 `error` 明示自动移除原因，不再返回成功
- `POST /proxy/settings`：部分合并 `{refreshIntervalMs?, autoRefresh?, pingIntervalMs?, maxProxyRetries?, thresholds?, maxParallel?, maxActive?, pickStrategy?}` 到当前有效设置，校验通过才写入待应用快照（下次翻译 run 生效，不热切换运行池）。范围：`refreshIntervalMs` 60000–86400000、`pingIntervalMs` 10000–2147483647、`maxProxyRetries` ≥0、`maxParallel/maxActive` ≥1、策略仅 `latency_rr/round_robin/fastest`；阈值仅允许 `pingDegraded/pingUnhealthy/pingRemove/subscriptionFailRemove` 且均为安全整数 ≥1，前三者须满足 降级 ≤ 不健康 ≤ 移除。所有整数字段须为安全整数。schema 已声明顶层数字/布尔字段的类型，沿用服务默认 AJV 配置时顶层数字字符串会先被强制转换（如 `"60000"` 转为 60000），转换后仍须通过上述校验；`thresholds` 子字段未声明 schema 类型，不参与强制转换，须直接传数字。成功返回 `{ok:true, applied:false, settings}`；非法返回 `{error}` 且不产生部分更新，未知顶层属性由 Fastify schema 返回 400。
- `GET /proxy/settings` → `{refreshIntervalMs, autoRefresh, pingIntervalMs, maxProxyRetries, thresholds, maxParallel, maxActive, pickStrategy, enabled, pending}`（有效值；`pending` 表示有待应用快照）
- `POST /proxy/health`：健康检查（ping 降级/补齐/兜底） → `{endpoints}`
- `POST /proxy/delete-endpoint` {id}
- `POST /proxy/set-active` {id, active}
- `POST /proxy/pick`：选取代理 → `{endpoint}`

> 翻译失败类型不新增路由，通过 `ledger.error` 前缀（如 `node_error: timeout`）暴露。

## 最终产物管理
- `GET /artifacts`：分页查询仍在保留期内的产物。query 支持 `limit`（别名 `pageSize`/`page_size`，默认 20、范围 1–100）、`offset`（非负安全整数）、`page`（从 1 开始，范围 1–100000000，未传 `offset` 时据此计算偏移；同时传入时响应按实际 offset 返回）、`taskId`（别名 `task_id`）、`lang`（目标语言精确匹配，不区分大小写）、`format`（别名 `ext`，`all`/`json`/`txt`/`zip`/`other`；`other` 排除 json/txt/zip，空或 `all` 不过滤）与 `q`（去除首尾空白后取前 200 字符，对 id、任务 ID、任务名、产物文件名、源文件名做不区分大小写的字面包含匹配）。标量参数必须为单个字符串，非法值返回 400 `{error}`。按 `createdAt + 当前 retentionDays 天` 实时判断过期并在分页前过滤；`sizeBytes` 取记录值，`available` 取磁盘文件存在性；`expiresAt` 为按当前保留期计算的到期时间。响应 `{ items, total, limit, offset, page, pageSize, hasMore, retentionDays }`；`items` 每项含 `id/taskId/taskName/fileName/sourceFileName/kind/sizeBytes/targetLang/createdAt/expiresAt/downloadUrl/available`。`hasMore` 表示当前偏移后仍有匹配记录，`page` 为按实际 offset/limit 计算的下标页。
- `GET /artifacts/:id`：产物详情，`:id` 支持产物 ID 或兼容按文件名查找（URL 编码）；响应在列表项字段基础上以磁盘实际大小覆盖 `sizeBytes`，文件存在时 `available: true`。空/无效 id 或路径返回 400，记录不存在、已删除、文件不是普通文件或不存在返回 404，超过当前保留期返回 410，读取异常返回 500，均为 `{error}`。
- `GET /artifacts/:id/download`：下载文件；查找与过期规则同上，但已过期、已删除或磁盘缺失统一返回 404。成功响应按扩展名设置 `Content-Type`（json/txt/zip，其他为 `application/octet-stream`；json/txt 带 UTF-8 charset）、`Content-Length`、`Cache-Control: private, no-store`，并发送 `Content-Disposition: attachment; filename="ASCII 回退"; filename*=UTF-8''编码文件名`。读取异常返回 500；路径非法返回 400。
- `DELETE /artifacts/:id`：按产物 ID 删除；记录不存在/已删除返回 404，未找到或删除失败返回 500。仅当没有其他未删除产物引用同一个规范化输出路径时删除磁盘文件（被引用时保留共享文件，文件本就缺失也继续清理记录）；`unlink` 的 ENOENT 视为已清理，其他文件错误返回 500 且保留记录。成功返回 `{ ok: true, id }`。
- `POST /artifacts`：创建产物记录（内部/任务完成时调用）。body 支持 `sourceFileName`（别名 `source_file_name`；也兼容 `fileName`），`fileName`（别名 `filename`/`file_name`；默认 `{sourceFileName}.{lang}`），`lang`/`suffix`（默认 `zh`），`taskId`/`task_id`、`taskName`/`task_name`、`targetLang`/`target_lang`（默认同 `lang`）、`filePath`/`file_path`（默认 `data/output/{fileName}`，须解析到允许的输出目录内）、`kind`（仅允许 `final`）；`id` 由服务端生成，客户端传入返回 400。`sizeBytes` 以磁盘文件实际字节数为准，文件必须已存在且为普通文件。成功写入新的 `expiresAt = now + 当前 retentionDays 天`，返回 `{ ok: true, id, fileName, sizeBytes, expiresAt }`；缺源文件名、空/非法路径、非 final、文件不存在等返回 400，落库异常返回 500。Fastify 默认 AJV 可能把可转换的数值/布尔标量强转成 schema 声明的 string/number，数组等结构非法值在路由前返回通用 400 `Bad Request`，转换后仍按上述规则校验。
- `GET /settings/artifacts`：`{ retentionDays }`，默认 7 天，读取时规范到 1–3650 的整数范围。
- `POST /settings/artifacts`：body `{ retentionDays }`，schema 仅允许该字段且为数字；路由要求整数且在 1–3650 内，非法返回 400 `{ error: 'retentionDays must be an integer between 1 and 3650' }`，持久化异常返回 500 `{ error: 'failed to save artifact retention' }`，成功返回 `{ ok: true, retentionDays }`。按 Fastify 默认 AJV 配置，可转换的数字字符串会先被强转再校验；新保留期会立即影响列表、详情/下载及后台清理的到期计算。
- 后台清理：清理任务按当前保留期处理到期产物；若同一文件仍被任一未删除记录引用则保留，成功删除或文件已缺失时才移除记录，非 ENOENT 的删除错误保留记录待重试。任务删除只清理 `data/tasks`、`data/work` 下任务归档/工作目录，不删除最终产物；产物大小、保留期和到期时间均不依赖任务记录是否仍存在。

## 运行日志
- `GET /logs`：无 `limit`/`offset`/`date`/`q`/`level`/`tail` 任一参数时保持旧契约，返回最近最多 100 条原始日志行数组（不返回 `total`）。带任一上述参数时返回 `{ date: string|null, lines: string[], total: number, offset: number, limit: number }`。
  - `limit` 默认 100，范围 1–1000；`offset` 默认 0（非负页偏移由客户端传入）；`date=YYYY-MM-DD` 筛选本地日界内或行文本包含该日期的记录；`q` 为整行字面、不区分大小写的关键词；`level` 为最低写入级别门槛（`debug`/`info`/`warn`/`error`，也接受 pino 数字/trace/fatal，`all` 等同不过滤）。
  - `tail=1`（或 `true`）只读主日志文件，返回末尾最多 `limit` 条匹配记录，忽略 `offset`；从末尾 4MB 窗口起按需扩展，超 64MB 时为避免全量扫描，`total` 仅为窗口内计数下界。非 tail 的日期或关键词查询会纳入匹配的轮转文件（`.gz` 流式解压）；单文件读取失败跳过其余仍尽量返回。
  - 查询结果带文件 mtime/size 指纹缓存，最多 32 个参数组合；读取异常时有分页时返回空页结构（`total:0`），旧模式返回空数组。
- `POST /logs/refresh`：仅返回刷新确认 `{ ok: true, refreshedAt: number }`，不读文件、不执行清理。

## 设置（v2）
- `GET /settings/logs`：`{ retentionDays }`（默认 30，运行日志与审计记录共用）。
- `POST /settings/logs`：body `{ retentionDays: number }`，必须为正整数（Fastify 默认会把数字字符串等可转换值做强转）；不合法返回 400 `{ error: 'retentionDays must be a positive integer' }`，保存失败 500 `{ error: 'failed to save log retention' }`；成功返回 `{ ok: true, retentionDays }` 并持久化到设置。
- `GET /settings/log-level`：返回 `{ level, saved, levels }`（当前生效级别、已保存值或 null、可选项）；`POST /settings/log-level`：body `{ level }` 或 `{ value }` 取合法级别，400 `{ error: 'invalid log level' }`；成功持久化并即时生效，返回 `{ ok: true, level }`。
- `GET /settings/code-filter`：`{ enabled }`，全局代码片段过滤开关，默认 `true`（存 `app_settings.filterCodeSnippets`，`'0'` 为关闭）。
- `POST /settings/code-filter`：body 只允许 `{ enabled: boolean }`（严格布尔，不做 AJV 强制转换；字符串/数字/null/缺字段/额外字段/非对象均返回 400 `{ error: 'enabled must be boolean' }` 且不落库）；成功返回 `{ ok: true, enabled }`，保存失败返回 500 `{ error }`。关闭后仅放行 `skipReason='code'` 的跳过规则，`numeric`/`id`/`command` 仍跳过；对之后的新导入（含增量复用释放 `no_translation/code`）与下一次全量校验生效，已落库存量需重新导入或手动全量校验才会释放。

## 账本/审计/日志
- `GET /ledger?taskId=`：账本查询（原整表回包保持兼容；`paged=1` 时支持 `page`/`pageSize`、`status`、`sourceKeyword`、`targetKeyword` 与 `regex=1`，返回 `{rows,total,page,pageSize,counts}`；超大任务拒绝未分页整表拉取）。
- `POST /ledger/:taskId/:idx/retranslate`：标记单条需重译；传 `{keepOriginal:true}` 则人工保留原文（写 `origin=manual`、`state_reason=manual_keep`；清空候选版本并返回 `changed`/`skipped`/`backupSaved`/`backupTarget`）。保留前备份：若台账有与原文不同的旧译文则备份它；若当前是待选择（台账 target 为原文回退）则备份最新一条非空候选译文（候选条目的 `node_id` 缺省记 `manual`）；无可用译文时 `backupSaved:false`、`backupTarget:null`。`no_translation` 幂等跳过且不产生备份/审计。传 `{retranslate:true, includeNoTranslation:true}` 可显式强制把 `no_translation` 条目改为 `needs_retranslate` 并入队。业务错误仍以 HTTP 200 `{error}` 返回，客户端必须检查 `ok`/`changed`/`error`。
- `POST /ledger/:taskId/:idx/translate-candidates`：并行请求已启用翻译节点生成候选，返回 `{ok:true,source,candidates:[{nodeId,text}],missingNodes}`；单节点超时由 `REVIEW_CANDIDATE_TIMEOUT_MS` 控制（默认 20000ms，最小 1000ms），慢节点不阻塞其余节点；无节点可用时回退已注册适配器。仅生成候选，不修改账本。
- `POST /ledger/:taskId/:idx/apply-translation`：手工采纳译文，body `{text,nodeId?}`；文本等于原文时落 `kept_original/manual_keep`，否则一律落 `translated/origin=manual`，均清队列与候选版本。采用前若存在不同且非源文的旧译文则先写 `entry_backups`；返回 `{ok:true,changed,backupSaved}`，未变化不写假成功。`POST /ledger/:taskId/:idx/restore-backup` 恢复备份后清队列、候选版本与备份，返回 `{ok:true,target}`。
- `POST /ledger/batch-keep-original`、`/batch-retranslate`、`/batch-translated`：仅处理当前页提交的 `entries` 并返回可核对计数。保留原文返回 `{ok:affected,unchanged,skipped,invalid,backupsSaved}`（无需翻译计 `skipped`，不存在计 `invalid`，同输入重复调用 `affected:0/unchanged:1`）；设为需重译返回 `{ok,affected,unchanged,skippedManual,invalid,includeManual}`；设为翻译完成仅对 `needs_retranslate` 生效，返回 `{ok,affected,unchanged,invalid}`。
- `POST /ledger/validate-all`：同步全量校验保持原返回；传 `async:true` 返回 202 `{ok:true,jobId,taskId,status:'running',total}` 并后台执行（进程内单飞，已有任务运行中返回 `{error,jobId,status:'running'}`）。`GET /ledger/validate-all/:jobId` 返回进度/最终 `summary`/`error`（含 `processed,total,etaMs,status`），`GET /ledger/validate-all/current` 返回运行中或最近任务，`POST /ledger/validate-all/:jobId/cancel` 请求取消。`GET /ledger/validate-all/:jobId` 与取消接口业务失败以 HTTP 200 `{error}` 返回。
- `POST /ledger/:taskId/:idx/restore-backup`：找回人工保留原文前的备份译文（消耗单条备份、清队列与候选版本、写审计 `ledger.restore-backup`；恢复译文 `origin=manual`，`node_id` 采用备份记录的真实翻译节点）。备份可能来自旧台账译文（`backupSource=ledger`）或最新非空候选译文（`backupSource=candidate`）。
- `POST /ledger/batch-keep-original`：批量人工保留原文（逐条按单条保留规则备份旧译文或最新非空候选、清候选版本、写审计 `ledger.keep-original`，审计 meta 含 `backupSource`）
- `POST /ledger/batch-retranslate`：批量设为需重译（body `{entries:[{taskId/task_id, idx}], includeManual?}`）；默认跳过人工条目（`origin='manual'` 或 `state_reason='manual_keep'`），仅显式 `includeManual:true` 时强制处理，返回 `{ok, affected, skippedManual, includeManual}`
- `GET /audit`：审计日志分页查询。query：`limit`（默认 50，最大 200）、`offset`（默认 0）、`actor`（`user` 人工；`system` 含空串与 NULL 的历史系统记录）、`action`、`result`、`taskId`（别名 `task_id`）、`from`/`to`（毫秒时间戳，`from` 含、`to` 不含）、`q`（对 id/task_id/actor/action/target/result/meta/ts 做字面 `LIKE` 搜索，转义 `%`/`_`，最长 200 字符）。返回 `{ items, total, limit, offset, hasMore, retentionDays }`；排序 `ts DESC, id DESC`；无 `date` 参数。
- `GET /audit/export`：按与 `/audit` 相同的筛选参数导出全部匹配记录（忽略 `limit`/`offset`）；`text/csv; charset=utf-8`、`Content-Disposition: attachment; filename="audit.csv"`、`Cache-Control: no-store`；带 UTF-8 BOM，列为 `id,ts,task_id,actor,action,target,result,meta`，RFC 4180 引号转义与 CRLF，对以 `=`/`+`/`-`/`@` 开头的文本前置 `'` 防表格公式注入（纯数字 `ts` 保持原值）。
- `GET /logs`：结构化运行日志查询与尾随，契约见上文「运行日志」。

## 术语表（glossary）
- `GET /glossary`、`GET /glossary/conflicts`：分页/去重列表（支持 `q` 关键词搜索）、冲突检测（只读）
- `POST /glossary/:term`：新增/编辑术语（taskId 缺省为全局，任务级术语不自动提升到全局）；写审计 `glossary.upsert`
- `DELETE /glossary/:term`：删除术语/异步标记受影响词条；同步联动重置与异步标记 `retranslateAffected=1` 均跳过人工台账条目与 `no_translation`，`includeManual=true` 才纳入人工条目，返回或广播 `skippedManual`（异步完成广播 `glossary-retranslate-done`）；写审计 `glossary.delete`
- `POST /glossary/batch-delete`：批量删除低频存量 candidate；写审计 `glossary.batch-delete`（target=`batch-delete`）
- `POST /glossary/:term/retranslate-affected`：同步标记受影响词条（默认跳过 `no_translation` 与人工台账条目；`includeNoTranslation=true` 时含 `no_translation`，`includeManual=true` 时含人工条目）；返回 `skippedManual`，写审计 `glossary.retranslate-affected`（meta 含 `includeManual/skippedManual`）
- `POST /glossary/:term/translate`、`/translate-single`、`/translate-all`、`/translate-pending`：术语翻译/补译/异步补译队列；写审计 `glossary.translate` / `glossary.translate-single` / `glossary.translate-all` / `glossary.translate-pending`（补译任务完成时由 `system` 写审计）

## WebSocket
- `GET /ws`：WebSocket 连接，实时推送任务、翻译节点与进度状态（不再推送日志流）。

## 未实现/规划（旧文档提及但无路由）
- `/tasks/:id/incremental/preview`、`/tasks/:id/incremental/apply`
- `/nodes/:id/health-check`、`/nodes/:id/stats`
- `/terms/promote`（跨任务提升）

## 限制与约束
- 路由无 `/api` 前缀；客户端需按实际路径调用。
- 认证默认关闭；开启后 token 为内存随机串，重启失效。
- 代理池仅支持 Clash YAML 订阅导入与基础端点管理，无 per-IP 令牌桶/轮换策略配置/凭据管理。

## 模块补充：task-lifecycle（合并自 `docs/design/modules/task-lifecycle.md` · Round4 文档整合）

## 模块：TaskLifecycle

**职责**：任务状态机（部分实现）。

- 状态：`draft → queued → running → paused → completed/failed/cancelled`（DB: pending/running/paused/done/failed/cancelled）。
- 服务：create/get/list/pause/resume/cancel/delete；retry-failed；retranslate-marked。
- 崩溃恢复：server runCleanup 将 `running` 重置为 `pending`。
- 延迟删除：`pending_delete` + delete_after 5 分钟，runCleanup 清理。
- 多任务隔离。
- 测试：`tests/integration/task/task.test.ts`。
