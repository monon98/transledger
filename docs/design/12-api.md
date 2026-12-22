# 12 · API 契约（唯一入口）

> 现状基线：2026-12-22（HEAD e621eca + A1 目标翻译语言 / A2 Web 登录页 / A3 目录归纳工作树改动）
>
> 本文件是当前 HTTP/WebSocket API 契约的唯一入口。**所有路由都无 `/api` 前缀**；端点全表按源码 2026-12-22 核对（`src/presentation/http/routes/index.ts`、`routes/*-routes.ts`、`server-app.ts`、`static-web.ts`）。静态普查运行时共 **92** 条注册（90 条源码字面量 + `pause`/`cancel` 模板循环展开 2 条），其中 **60** 条带 Fastify schema、**32** 条无 schema（脚本按源码静态统计，未做运行时实测）。旧文档的 66/50/68 等数字已过时。

## 通用约定与认证

- **认证默认开启**：`src/config/env.ts` 的 `AUTH_ENABLED` 为 `optional().transform(v => v !== 'false')`；未设置、空串或任何非 `'false'` 值均开启，仅精确的字符串 `AUTH_ENABLED=false` 关闭。
- 开启时，除白名单外所有 REST 端点要求 `Authorization: Bearer <token>`（`src/presentation/http/routes/auth.ts` preHandler）。白名单仅为：`GET /`（302→`/ui`）、`GET /health`、`GET /readyz`、`GET /ui`、`GET /app`、`GET /web/*`、`POST /auth/login`、`GET /auth/session`、`POST /auth/logout`。`/ws` 特殊处理：只接受一次性 `?ticket=`，不再接受 `?token=` 或 WS 上的 Bearer；`POST /auth/ws-ticket` 本身需要 Bearer。未授权返回 401 `{error:'unauthorized'}`。
- 登录：`POST /auth/login {username, password}` → `{token, expiresAt}`；默认账号/密码 `admin`/`admin`（`ADMIN_USER`/`ADMIN_PASS` 可覆盖，启动时默认值告警）。token 是 32 字节随机 hex，仅存进程内存，TTL 24 小时，进程重启失效。按 IP 15 分钟窗口内累计 10 次失败锁定 15 分钟并返回 429 `{error:'too many attempts'}`。单管理员，无多用户/角色模型。
- 会话探测：`GET /auth/session` 无需令牌，返回 `{authEnabled, authenticated}`。`authEnabled=false` 时 `authenticated=true`；认证开启时无有效 Bearer 则 `authenticated=false`。
- 退出登录：`POST /auth/logout` 无需令牌、始终幂等返回 `{ok:true}`；若携带有效 `Authorization: Bearer <token>` 则从进程内存中删除该令牌。
- WebSocket 票据：`POST /auth/ws-ticket` → `{ticket, expiresIn: 60}`；ticket 为 32 字节随机 hex、60 秒 TTL、一次性消费。`GET /ws?ticket=<ticket>` 握手成功即连接并收到 `{type:'hello'}`。
- 业务错误形态并不统一：有的返回非 2xx（400/401/404/409/410/429/500/503）带 `{error, message?}`，有的仍以 HTTP 200 `{ok:false,error,message?}` 返回。客户端必须检查 `ok`/`error`，不能只看 HTTP 状态码。
- 前端请求层错误契约（含 401 会话失效处理）见本文末尾「前端错误契约」。

## 端点总览（按域，2026-12-22 源码核对）

### 通用、认证与实时

| 方法 | 路径 | 要点 |
|---|---|---|
| GET | `/` | 302 到 `/ui`；静态服务 `static-web.ts` |
| GET | `/ui`、`/app` | 读取仓库根 `dist-web/index.html`，缺失 404 `{error:'web app not found'}` |
| GET | `/web/*` | `dist-web/` 静态资源；ETag 304、`Cache-Control: public, max-age=3600`、路径穿越防护 |
| GET | `/health` | → `{ok:true}`（`server-app.ts`） |
| GET | `/readyz` | `storage.ping()` 成功 `{ok:true,db:'reachable'}`，失败 503 `{ok:false,db:'unreachable'}` |
| POST | `/auth/login` | `{username,password}` → `{token,expiresAt}`；错误 401、过多尝试 429 |
| GET | `/auth/session` | 公开；→ `{authEnabled, authenticated}`，Web 启动时探测会话 |
| POST | `/auth/logout` | 公开、幂等 → `{ok:true}`；携带有效 Bearer 时删除该令牌 |
| POST | `/auth/ws-ticket` | 认证开启时需 Bearer；→ `{ticket,expiresIn:60}` |
| GET | `/ws` | WebSocket；认证开启时必须 `?ticket=`；见下文 |

### 任务（`task-import-routes.ts`、`tasks-routes.ts`、`tasks-export-routes.ts`）

| 方法 | 路径 | 要点 |
|---|---|---|
| GET | `/tasks` | 任务列表；`?excludePendingDelete=true\|1`、`?status=<状态>`；每行附聚合进度/状态计数/运行耗时/在途负载 |
| POST | `/tasks` | 创建任务（entries），可传 `targetLang`；缺省时按 基任务语言→全局导入默认（`GET /settings/target-lang`，初始 `zh-CN`）解析，基于任务时继承并须与显式值一致；异步开始导入，返回 `{id,name,importing:true}`；不支持的语言/与基任务不一致 400，重复 id 409 |
| POST | `/tasks/import-zip` | multipart 导入 zip（一层目录），可传 `targetLang`（规则同创建，缺省同样按 基任务→全局导入默认）；返回 `{id,name,importing:true,report:{files,totalEntries}}`；限额见 29 |
| POST | `/tasks/pause-all` | 对运行中任务登记暂停请求 → `{ok:true,affected}` |
| GET | `/tasks/:id/export` | 译文导出；`?format=zip\|txt\|json`（无参数走默认 JSON/模板分支）；见下文 |
| GET | `/tasks/:id/progress` | 任务进度（任务页/导入完成轮询数据源） |
| POST | `/tasks/:id/run` | 启动/恢复翻译（body 可选 `{targetLang}`，默认沿用任务保存值，旧任务无保存值或未知值回落 `zh-CN` 且不受全局导入默认影响；已有译文后不可改语言）；受理即应用待应用代理设置快照 |
| POST | `/tasks/:id/resume` | 旧兼容路径，改为返回 `use-run` 错误，不改变状态 |
| POST | `/tasks/:id/pause` | 仅 running 且有 worker 的任务；登记停止请求 → `{ok:true,stopping:true}` |
| POST | `/tasks/:id/cancel` | 同上；在批次边界停止后写 `cancelled` |
| DELETE | `/tasks/:id` | 立即删除（导入中 / `pending` 且已结算译数为 0）或标记 `pending_delete` 延迟清理；见下文 |
| POST | `/tasks/:id/retry-failed` | 重试失败条目 → `{ok:true,count}`；仅 `failed/done/pending/paused` 且无运行/导入 worker |
| POST | `/tasks/:id/retranslate-marked` | 重译 `retranslate=1` 标记条目 → `{ok:true,count}`；门禁同上 |
| POST | `/tasks/:id/terms/extract` | 重新提取/补充术语（非 importing/running）；见下文 |
| GET | `/tasks/:id/versions` | 词条版本列表；`?managed=1`、`?paged=1&page=&pageSize=`；附 `backupTarget/stateCounts` |
| POST | `/tasks/:id/versions/:versionId/select` | 选择版本替换当前译文 |
| POST | `/tasks/:id/versions/:idx/clear-selection` | 清除版本选择 |
| GET | `/tasks/:id/retranslate-entries` | 返回 `entry_versions` 计数 ≥2 的 idx（含 `versionCount`、`backupTarget`）；`?includePendingDelete=false` 默认 false |

### 翻译节点（`nodes-routes.ts`）

| 方法 | 路径 | 要点 |
|---|---|---|
| GET | `/nodes` | 节点列表，按 `priority DESC, id ASC`；含 `type/enabled/priority/max_chars/batch/adult/failure_count/last_failure_type/circuit/cooldown_until` 等 |
| POST | `/nodes/:id`、`/nodes/:id/enabled` | 兼容别名，行为相同：体仅允许 `enabled`（布尔）与/或 `priority`（安全整数），至少一个；成功 `{ok:true,node}` |

### 术语（`glossary-routes.ts`）

| 方法 | 路径 | 要点 |
|---|---|---|
| GET | `/glossary` | 分页查询：`scope`/`kind`/`pending`/`q`/`targetSource=manual\|auto`（别名 `target_source`）/`page`/`pageSize` |
| POST | `/glossary/batch-delete` | 批量删除低频存量 candidate；→ `{ok:true,deleted,maxCount}`；写审计 `glossary.batch-delete` |
| GET | `/glossary/conflicts` | 冲突检测（kind/target 冲突 + 仅大小写不同提醒） |
| POST | `/glossary/translate-all` | 一键翻译当前作用域 fixed 术语（异步任务，同作用域复用）；见下文 |
| POST | `/glossary/translate-pending` | 异步批量补译空 fixed 术语；见下文 |
| GET | `/glossary/translate-jobs/:jobId` | 查询一键翻译/补译任务进度与结果（含 `skippedManual`） |
| POST | `/glossary/translate-jobs/:jobId/cancel` | 取消运行中的术语翻译/补译任务 |
| GET | `/glossary/:term/frequency` | 查询当前作用域源文命中该术语的次数/低频标记/是否已存在 |
| POST | `/glossary/:term` | 新增或编辑术语（缺省全局；任务级 `taskId`）；含人工低频确认、createOnly 等 |
| DELETE | `/glossary/:term` | 删除术语；可选 body/query `taskId`、`retranslateAffected` 联动重置受影响词条 |
| POST | `/glossary/:term/translate` | 按术语标记源文命中词条需重译（不翻译术语本身）；返回 `{ok,affected,skippedManual}` |
| POST | `/glossary/:term/translate-single` | 单术语翻译；未指定节点时取前 3 个启用节点共识，指定节点则直写 manual；在途并发 `{ok:false,busy:true}` |
| POST | `/glossary/:term/retranslate-affected` | 同步标记受影响词条；默认跳过 `no_translation` 与人工台账，`taskId` 限定范围；支持 `includeNoTranslation/includeManual` |

### 账本 / 审校（`ledger-routes.ts` 入口 + `routes/ledger/` 子模块）

| 方法 | 路径 | 要点 |
|---|---|---|
| GET | `/ledger` | 账本查询；`taskId` 必填；默认整表兼容，`paged=1` 时支持 `page/pageSize/status/sourceKeyword/targetKeyword/regex=1`，返回 `{rows,total,page,pageSize,counts}` |
| POST | `/ledger/batch-keep-original` | 批量人工保留原文（仅当前页 entries）；返回 `{ok,affected,unchanged,skipped,invalid,backupsSaved}` |
| POST | `/ledger/batch-retranslate` | 批量设为需重译；默认跳过人工条目，`includeManual=true` 强制纳入；→ `{ok,affected,unchanged,skippedManual,invalid,includeManual}` |
| POST | `/ledger/batch-translated` | 批量设为翻译完成（仅 `needs_retranslate` 生效）；→ `{ok,affected,unchanged,invalid}` |
| POST | `/ledger/validate-all` | 同步全量校验；`async:true` → 202 `{ok:true,jobId,taskId,status:'running',total}`，已有运行中返回 `{error,jobId,status:'running'}` |
| GET | `/ledger/validate-all/current` | 当前运行中或最近一次校验任务 |
| GET | `/ledger/validate-all/:jobId` | 校验进度/结果/`summary`/`error`（含 `processed,total,etaMs,status`） |
| POST | `/ledger/validate-all/:jobId/cancel` | 请求取消校验任务 |
| POST | `/ledger/:taskId/:idx/retranslate` | 标记单条需重译；`{keepOriginal:true}` 人工保留原文并备份；返回 `changed/skipped/backupSaved/backupTarget` |
| POST | `/ledger/:taskId/:idx/restore-backup` | 从单条备份找回旧译文（消耗备份、清队列/候选）；→ `{ok:true,target}` |
| POST | `/ledger/:taskId/:idx/translate-candidates` | 并行请求启用节点生成候选 → `{ok:true,source,candidates:[{nodeId,text}],missingNodes}`；不改账本 |
| POST | `/ledger/:taskId/:idx/apply-translation` | 人工采纳 `{text,nodeId?}` → `{ok:true,changed,backupSaved}`；等于原文落 `kept_original/manual_keep`，否则 `translated/origin=manual` |

### 代理池（`proxy-routes.ts` 入口 + `routes/proxy/` 子模块，16 条）

| 方法 | 路径 | 要点 |
|---|---|---|
| GET | `/proxy` | 池状态：`enabled,maxParallel,maxActive,pickStrategy,refreshIntervalMs,autoRefresh,pingIntervalMs,thresholds,endpoints,subscriptions,subscriptionUrls,refreshProgress`；端点不回传凭据明文，仅 `hasCredentials` |
| GET | `/proxy/settings` | `{refreshIntervalMs,autoRefresh,pingIntervalMs,maxProxyRetries,thresholds,maxParallel,maxActive,pickStrategy,enabled,pending}`（有效值；`pending` 表示存在待应用快照） |
| POST | `/proxy/enabled` | `{enabled:boolean}` 独立即时保存，返回 `{enabled}`（不进入待应用快照） |
| POST | `/proxy/max-parallel` | `{maxParallel:number}` 写入待应用快照（≥1 有限数），返回 `{ok:true,applied:false,maxParallel}`；下次 run 生效 |
| POST | `/proxy/max-active` | `{maxActive:number}` 写入待应用快照（≥1 有限数），返回 `{ok:true,applied:false,maxActive}`；下次 run 生效 |
| POST | `/proxy/add-endpoint` | `{host,port,protocol,username?,password?}` 直接写入全池新增未激活端点；→ `{ok:true,endpoint,total}` |
| POST | `/proxy/import` | `{yaml,subscriptionUrl?}` 导入 Clash YAML；返回导入/更新/总数与订阅信息 |
| POST | `/proxy/import-url` | `{url}` 导入订阅；→ `{imported,updated,total,subscription}` |
| POST | `/proxy/remove-subscription` | `{url,removeEndpoints?}` 移除订阅；默认保留端点并置为无上游；→ `{removedSubscription,affectedEndpoints,subscriptions}` |
| POST | `/proxy/refresh` | `{url?}` 刷新全部或单个 → `{imported,updated,removedSubscriptions,failures,total}`；进行中再次请求 `{error,busy:true,refreshProgress}` |
| POST | `/proxy/refresh-subscription` | `{url}` 刷新单订阅；失败必返 `error/lastError/failCount`，达阈值自动移除时 `removed:true` |
| POST | `/proxy/settings` | 部分合并设置到**待应用快照**（下次 run 生效，不热切换运行池）；成功 `{ok:true,applied:false,settings}`；非法 `{error}`；未知顶层属性 400 |
| POST | `/proxy/health` | 健康检查（ping 降级/补齐/兜底）→ `{endpoints}`；自动移除端点写审计 |
| POST | `/proxy/delete-endpoint` | `{id}` 从池删除；成功 `{total}` |
| POST | `/proxy/set-active` | `{id,active}`；活动池满（max 10）→ `{error:'active pool full (max 10)'}`；成功 `{ok:true}` |
| POST | `/proxy/pick` | 按当前策略选取代理 → `{endpoint}`（可为 null） |

### 审计 / 日志 / 产物 / 设置（`ops-routes.ts` 入口 + `ops-artifact-routes.ts` / `ops-settings-routes.ts` / `ops-log-routes.ts`）

| 方法 | 路径 | 要点 |
|---|---|---|
| GET | `/audit` | 审计分页：`limit`(默认50,≤200)/`offset`/`actor`/`action`/`result`/`taskId`(别名 `task_id`)/`from`/`to`/`q`；→ `{items,total,limit,offset,hasMore,retentionDays}` |
| GET | `/audit/export` | 同 `/audit` 筛选，忽略 limit/offset，导出全部匹配为 CSV（BOM、CRLF、防公式注入） |
| GET | `/artifacts` | 保留期内产物分页：`limit`(别名 `pageSize`/`page_size`，默认20,1–100)、`offset`、`page`、`taskId`、`lang`、`format`(`all/json/txt/zip/other`，别名 `ext`)、`q` |
| GET | `/artifacts/:id` | 产物详情（ID 或 URL 编码文件名）；过期 410、缺失/已删除/非普通文件 404、非法 400、读异常 500 |
| GET | `/artifacts/:id/download` | 下载文件；过期/已删除/缺失统一 404；带 `Content-Disposition` 与 `Cache-Control: private, no-store` |
| POST | `/artifacts` | 内部创建产物记录（kind 仅 `final`）；成功 `{ok:true,id,fileName,sizeBytes,expiresAt}` |
| DELETE | `/artifacts/:id` | 删除产物记录与文件（共享引用时保留文件）→ `{ok:true,id}`；不存在 404，失败 500 |
| GET | `/settings/artifacts` | → `{retentionDays}`，默认 7，范围 1–3650 |
| POST | `/settings/artifacts` | `{retentionDays}` 整数 1–3650；非法 400，成功 `{ok:true,retentionDays}` |
| GET | `/settings/entry-concurrency` | → `{value}`，默认 5，合法范围 1–200 |
| POST | `/settings/entry-concurrency` | `{value}` 整数 1–200；非法 400，成功 `{ok:true,value}` |
| GET | `/settings/logs` | → `{retentionDays}`，默认 30（运行日志与审计共用） |
| POST | `/settings/logs` | `{retentionDays}` 正整数；非法 400，成功 `{ok:true,retentionDays}` |
| GET | `/settings/code-filter` | → `{enabled}`，默认 `true`（`app_settings.filterCodeSnippets`） |
| POST | `/settings/code-filter` | 严格 `{enabled:boolean}`（手写校验，无 schema、不做类型转换）；非法一律 400 `{error:'enabled must be boolean'}`；成功 `{ok:true,enabled}` |
| GET | `/settings/target-lang` | → `{targetLang}`；全局导入默认目标语言，读 `app_settings.defaultTargetLang`，未配置或损坏时 `zh-CN`；只影响之后新建/导入任务未显式指定且无基任务时的缺省 |
| POST | `/settings/target-lang` | 严格 `{targetLang}`（仅该键、白名单归一化）；非法返回 400 `{ok:false,error}`，成功 `{ok:true,targetLang}` 并持久化；不影响已有任务与运行 |
| GET | `/settings/log-level` | → `{level, saved, levels}`（当前生效级别、已保存值或 null、可选级别数组） |
| POST | `/settings/log-level` | `{level}` 或 `{value}`（`silent/error/warn/info/debug/trace`）；非法 400 `{error:'invalid log level'}`；成功 `{ok:true,level}` 并即时生效 |
| POST | `/logs/refresh` | 仅返回 `{ok:true,refreshedAt}`；不读文件、不清理 |
| GET | `/logs` | 结构化运行日志查询/尾随；详见下文「运行日志」与 [10-logging-audit.md](10-logging-audit.md) |

## 前端错误契约（Web 请求层）

- HTTP 非 2xx 由 `web/src/api.ts` 的 `apiResponseError` 归一化为 `ApiError`：保留 HTTP 状态码作为展示前缀，并从响应体提取 `message`/`error`（优先 `message`，截断至 240 字）及可选 `code`、`detail`、`payload`；`downloadWithAuth` 失败同样走该结构化错误，客户端超时抛 `code='timeout'` 的 `ApiError`。
- 业务失败仍可能以 HTTP 200 + `{ ok: false, error, message?, code? }` 返回。页面写操作统一调用 `assertApiSuccess(payload)`：成功原样返回；失败抛出 `ApiError`，`code` 优先取响应体字符串 `code`，否则在 `ok === false` 时取字符串 `error`，`detail` 取 `extractApiFailureMessage`。页面按操作前缀提示，不得把业务失败当成功。
- 401 由 `web/src/api.ts` 统一处理：先清空本地 `authToken`，再通过 `notifyUnauthorized` 回调（`web/src/boot.ts` 注册）显示登录页并提示「登录已过期或服务已重启，请重新登录」；请求不再自动 `ensureAuth()` 重试。登录请求自身的 401 由 `web/src/login-view.ts` 展示「用户名或密码错误」。
- 该处理属于前端兼容层，不代表后端所有业务错误已改为非 2xx 状态码；新增接口或页面仍按实际响应契约处理。

## 任务域契约

- `GET /tasks`：支持 `?excludePendingDelete=true|1` 排除 `pending_delete`，以及 `?status=<状态>` 精确筛选。每行附聚合进度、状态计数、运行耗时及运行中的在途负载（若有）。
- `POST /tasks`：body 支持 `profile`、`entries`、`targetLang`、`skipTermAnalysis`、`baseTaskId`（别名 `base_task_id`）、`forceReanalyzeTerms`、可选 `fileName`/`sourceFileName`/`filename`/`source_file_name`、`name`/`taskName`、`id`、`format`、`rvpackerTemplate`、`jsonSkeleton`、`jsonKind` 等。**目标语言**：`targetLang` 可省略/空白（视为未传）；支持 19 种白名单语言（定义见 `src/domain/translation/languages.ts` 的 `TARGET_LANGS`），常见别名 `zh`/`zh-cn`/`zh-hans` 归一为 `zh-CN`、`zh-tw`/`zh-hant`/`zh-hk` 归一为 `zh-TW`，大小写与首尾空白不敏感；显式不支持值返回 400 `{ok:false,error:'unsupported-target-lang',message}`。**缺省解析**：显式传入 → 基任务语言（`baseTaskId` 有效时）→ 全局导入默认（`app_settings.defaultTargetLang`，`GET /settings/target-lang`，初始/损坏回落 `zh-CN`）。基于任务创建时目标语言继承基任务、不受全局默认影响；显式传入且与基任务不同返回 400 `{ok:false,error:'base-task-lang-mismatch',message}`。目标语言随任务落库（`tasks.target_lang`），之后全局默认再变化也不影响该任务；导入、翻译、产物登记与任务列表均返回/使用任务自身语言。任务名默认 = **原文件名去扩展名 + `-YYMMDD.hhmmss`（本地时间）**，如 `foo-261222.013000`（`src/application/task/task-name.ts` 的 `buildDefaultTaskName`；无可用文件名时基名回退 `task`），显式 `name`/`taskName` 优先；`id` 缺省等于默认任务名。`baseTaskId` 触发术语继承 + 补充/翻译复用；`forceReanalyzeTerms=true` 时不继承术语只重新分析。重复 id 返回 409 `{ok:false,error:'task already exists',id}`；成功进入异步导入并返回 `{id,name,importing:true}`。
- `POST /tasks/import-zip`：multipart（字段 `profile`/`name`/`taskName`/`id`/`targetLang`/`skipTermAnalysis`/`baseTaskId`/`base_task_id`/`forceReanalyzeTerms` + `file`，字段与文件顺序无关）；`targetLang` 的取值、缺省（显式 → 基任务 → 全局导入默认）、继承与报错规则同上（字段为普通表单文本，缺省/空白视为未传）；前端省略 `targetLang` 以便后端在创建时解析全局默认或基任务；限额、格式判定、报告与留存见 [29-zip-import-export.md](29-zip-import-export.md)。缺文件/读取失败/zip 解析或限额错误 400；无可用条目 400 `{ok:false,error:'no-matching-files',message,report}`；重复 id 409；成功 `{id,name,importing:true,report:{files,totalEntries}}`。
- `GET /tasks/:id/export`：`format=zip|txt|json`。显式 `format=zip` 依赖 `data/tasks/<id>/manifest.json`，缺失/读取失败/非有效 manifest 返回 **404 `{error:'zip manifest not found'}`**，不做兜底重打包；无格式且无有效 zip manifest 时不走 zip 分支，落 rvpacker txt（存在模板时）或 JSON 导出。无格式且无 zipManifest 时默认 JSON 导出分支。详见 29 号 §4。
- `GET /tasks/:id/progress`：进度查询（任务页与导入轮询使用；`waitForImportCompletion` 约每 1200ms 轮询）。
- `POST /tasks/:id/run`：启动或恢复翻译；仅 `pending`、`paused`、`failed`、`done` 可启动，且术语分析必须完成、任务不得处于导入中/`pending_delete`/`cancelled` 等。数据库状态与运行中任务集合共同防重入；缺失、导入中、运行中、`pending_delete`、`cancelled` 等返回 `{ok:false,error,message}`（检查后被并发改状态返回 `task-state-changed`）。成功先原子转 `running`，再异步启动 worker，响应 `{ok:true,id,targetLang}`。**目标语言**：请求体可选 `{targetLang}`；显式值须在白名单内（空白视为未传），不支持值以 HTTP 400 返回 `{ok:false,error:'unsupported-target-lang',message}`。未传时沿用任务保存的 `target_lang`（旧任务无值或未知值回落 `zh-CN`，**不读取全局导入默认**）；若显式语言与任务已保存值不同且任务已有非空译文，拒绝并返回 `{ok:false,error:'target-lang-locked',message}`（提示已有译文，需新建任务）；尚无译文的旧任务首次启动可在白名单内选择并持久化。任务开始后，译文生成、重译、产物登记与审校候选请求统一使用该语言。**每次受理都会在 `run-translation.ts:161` 调用 `applyProxySettingsSnapshot()`，把待应用代理设置快照应用到运行池**（因此 `POST /proxy/settings`/`max-parallel`/`max-active` 的改动在下次 run 生效）。
- `POST /tasks/:id/pause|cancel`：仅接受数据库中为 `running` 且有后台 worker 的任务；不存在/非运行返回 `{ok:false,error:'not running',message}`，受理返回 `{ok:true,stopping:true}`。这里只登记停止请求，不提前改终态；worker 在当前批次边界停止并回滚未完成认领后，才写入 `paused`/`cancelled` 并广播。
- `POST /tasks/pause-all`：遍历运行中的任务集合，仅对数据库状态仍为 `running` 的任务登记暂停请求，返回 `{ok:true,affected}`；终态由各 worker 在批次边界写入。
- `POST /tasks/:id/resume`：旧兼容路径，不再直接改 `running` 或启动 worker；任务存在时返回 `{ok:false,error:'use-run',message:'请使用「开始翻译」恢复任务'}`；恢复统一使用 `POST /tasks/:id/run`。
- `DELETE /tasks/:id`：任务不存在、正在运行（含数据库残留 `running`）或已 `pending_delete` 时返回对应 `{ok:false,error,message}`；运行中任务须先暂停并等当前批次停止。
  - **正在导入**的任务：先取消导入并立即清理，返回 `{ok:true,deleted:true,immediate:true,cancelledImport:true}`。
  - **`pending` 且 `countLedgerDoneByTask(id) === 0`（已结算译数为 0）**：立即物理删除，返回 `{ok:true,deleted:true,immediate:true}`。
  - 其余可删除任务（已暂停/失败/完成/已取消，或 `pending` 但已有译文）：**首个 await 之前**先原子标记 `pending_delete` 并写 `delete_after = now + 约 5 分钟`，随后尽力只导出最终 **JSON** 产物并登记到产物管理，返回 `{ok:true,pendingDelete:true,exported,deleteAfter,message}`；并发改变状态返回 `task-state-changed`。导出失败不取消已完成的 `pending_delete` 标记；到点由后台清理任务物理清理。任务清理只删 `data/tasks`、`data/work` 下任务归档/工作目录，**不删除最终产物文件**（产物在保留期内仍可在产物管理页下载/删除）。
- `POST /tasks/:id/retry-failed`：重置失败条目 `failed→pending` 并保存旧译文版本；仅 `failed`、`done`、`pending`、`paused` 且无运行中/导入中 worker 的任务可受理，不把 `cancelled`、`pending_delete` 等状态覆盖回 `pending`；成功返回 `{ok:true,count}`。
- `POST /tasks/:id/retranslate-marked`：重译已标记（`retranslate=1`）条目；任务状态门禁与 `retry-failed` 相同，仅标记词条入队并转 `pending`，返回 `{ok:true,count}`；无标记时 `{ok:true,count:0,message:'no marked entries'}`。
- `POST /tasks/:id/terms/extract`：任务导入中返回 `{ok:false,error:'importing',message}`，运行中返回 `{ok:false,error:'already running',message}`，不存在/无条目或无可用术语路径返回对应 `{ok:false,error,...}`；成功重新提取/补充术语并持久化 checkpoint，返回 `{ok:true,terms,derived}`，异常返回 `{ok:false,error:'term-extract-failed',message}`。
- `GET /tasks/:id/versions`（可选 `?managed=1`）：词条版本列表；每个条目附 `backupTarget`（当前条目旧译文或保留原文前的候选译文备份，无则 null）。`managed=1` 仅返回待选择（`retranslated`）与需重译（`needs_retranslate`）词条并附 `stateCounts`（各状态全量计数，非当前页计数）。传 `paged=1` 时按 `page`（默认 1）与 `pageSize`（默认 100，夹紧 1–500）返回 `{entries,total,page,pageSize,stateCounts}`；`managed=1` 的分页查询在数据库内排序，先按 `idx` 升序列出待选择，再按 `idx` 升序列出需重译，`total` 与 `stateCounts` 不受当前页影响。不带 `paged=1` 保持 `{entries}`，`managed=1` 时额外附 `stateCounts`。
- `POST /tasks/:id/versions/:versionId/select`：选择指定版本替换当前译文；`POST /tasks/:id/versions/:idx/clear-selection`：清除版本选择。
- `GET /tasks/:id/retranslate-entries`：仅返回 `entry_versions` 计数 ≥2 的 idx（字段含 `versionCount`、`backupTarget`）；`?includePendingDelete=false`（默认 false）。

## 翻译节点与全局并发

- `GET /nodes`：翻译节点列表（按 `priority DESC, id ASC` 排序），每行含 `type`、`enabled`、`priority`、`max_chars`、`batch`、`adult`、`failure_count`、`last_failure_type`、`circuit`、`cooldown_until` 等字段。
- `POST /nodes/:id`、`POST /nodes/:id/enabled`（旧兼容别名，行为相同）：JSON body 只允许 `enabled`（布尔）与/或 `priority`（安全整数），至少一个字段，不转型、不忽略未知字段。成功返回 `{ok:true,node}`（含同值保存）；非法体返回 400 `{error}`；节点不存在/空 ID 返回 404 `{error:'node not found'}`；持久化异常返回 500 `{error:'failed to update node'}`。配置在后续调度读取时生效。
- **无 `/nodes/:id/health-check`、`/nodes/:id/stats` 端点**；健康/熔断由调度器冷却期维护。
- 全局并发：`GET /settings/entry-concurrency` → `{value}`（默认 5，读取时兼容历史值并按 1–200 取整/钳制）；`POST /settings/entry-concurrency {value}` 只接受 1–200 的 JSON 整数，非法值返回 400 `{error}` 且不落库，成功返回 `{ok:true,value}`，持久化异常返回 500 `{error:'failed to save entry concurrency'}`；下次开始翻译时生效。

## 术语（glossary）契约

- `GET /glossary`：术语分页列表（`scope`、`kind`、`pending`、`q` 按术语/译文关键词、`targetSource=manual|auto`（别名 `target_source`）只筛选译文非空的人工/自动来源、`page`、`pageSize`）。
- `GET /glossary/:term/frequency`（`?taskId=`/`?task_id=`）：返回 `{ok:true,term,taskId,count,lowFrequency:count<5,exists,existing:{kind,target,source:'manual'|'extracted',count}|null}`；`count` 为当前作用域源文子串命中数，`exists` 供前置拦截重复添加；异常返回 `{ok:false,term,taskId,count:0,lowFrequency:true,error}`。
- `POST /glossary/:term`：新增/编辑术语；body 支持 `kind`/`target`（可为 null 清除）/`taskId`（别名 `task_id`）/`source`/`retranslate`/`count`/`confirmLowFrequency`/`createOnly`。`createOnly=true` 且已存在返回 `{ok:false,error:'exists',message,existing}`；`kind=keep` 不保存译文；显式 `target` 视为人工译文并记录 `target_source=manual/target_node_id/reviewed_at`；人工新增（`source=manual`）且 `count<5` 未带 `confirmLowFrequency:true` 时返回 `{ok:false,lowFrequency:true,count,needsConfirm:true}` 且不入库；空 `fixed` 自动翻译，成功回填并返回 `{ok:true,reset,skippedManual,translated,nodeId,votes,sampled,autoTranslated:true}`（失败仍保存并返回 `{ok:true,reset,skippedManual,pendingTranslation:true,translationError}`）；常规返回 `{ok:true,reset,skippedManual}`。写审计 `glossary.upsert`。
- `DELETE /glossary/:term`：删除术语（无 body 或可选 JSON body；`taskId`/`retranslateAffected` 支持 query 与 body）；同步联动重置与异步标记 `retranslateAffected=1` 均默认跳过人工台账条目与 `no_translation`，`includeManual=true` 才纳入人工条目，返回或广播 `skippedManual`（异步完成广播 `glossary-retranslate-done`）；写审计 `glossary.delete`。
- `POST /glossary/batch-delete`：body `{maxCount?,max_count?,scope?,taskId?,task_id?}`（additionalProperties false），`maxCount` 必须为有限数且 ≥0，否则 `{ok:false,error:'maxCount 无效'}`。只删除 `kind=candidate`、`COALESCE(count,1) <= maxCount` 且 `source` 非 `'manual'` 的词条；`scope = body.scope ?? body.taskId ?? body.task_id`：未给出或 `'all'` 时跨全部作用域（日志/审计记 `scope:'all'`），`'global'` 或空串只处理全局术语（`task_id` 为 NULL/空），其它非空字符串作为任务 ID 限定该任务。写审计 `glossary.batch-delete`（target `batch-delete`，任务范围的 taskId 为该任务，其余为空串），返回 `{ok:true,deleted,maxCount}`。
- `POST /glossary/:term/translate`：按术语标记源文命中词条需重译（不翻译术语本身）；默认跳过人工台账条目，body/query `includeManual=true` 才强制纳入，返回 `{ok,affected,skippedManual}` 并写审计 `glossary.translate`。
- `POST /glossary/:term/translate-single`：单术语翻译。未指定翻译节点时按翻译节点优先级取前 3 个已启用翻译节点共识（`translateTermConsensus`，`glossary-term-translator.ts:101`），返回带票候选及 `attempted/errors/sampled/unanimous`，供前端区分一致共识与部分节点失败；指定翻译节点时只写 `fixed`，单节点失败默认最多尝试 5 次且仍只调用该节点；显式指定节点落库写 `target_source=manual/target_node_id/reviewed_at`；同作用域+术语在途并发返回 `{ok:false,busy:true}`。写审计 `glossary.translate-single`。**目标语言**：任务作用域使用该任务的 `target_lang`，全局/`all` 作用域使用 `zh-CN`；新增空 fixed 的自动翻译同样遵循此规则（`targetLangForScope`，`glossary-change-helpers.ts:41`）。
- `POST /glossary/translate-all`：异步一键翻译当前作用域 `fixed` 术语（多节点共识，只写 fixed；默认跳过 `target_source=manual` 人工译文，请求 `overwriteManual:true` 才覆盖与确认后传 `overwriteManual=true`）；请求的目标语言按作用域解析（任务作用域为任务语言，全局/全部为 `zh-CN`）；响应、任务进度与结果含 `skippedManual`（人工术语 + 联动重置时跳过的人工台账），返回 `{jobId,total,job}`，同作用域运行中复用任务。写审计 `glossary.translate-all`。
- `POST /glossary/translate-pending`：异步批量补译空 `fixed` 术语（只处理空 fixed，不覆盖已有译文；同作用域运行中复用任务；目标语言按每条术语所属作用域解析——任务级术语用所属任务语言、全局术语用 `zh-CN`；任务进度/结果含联动重置跳过的人工台账计数 `skippedManual`）。写审计 `glossary.translate-pending`（补译任务完成时由 `system` 写审计）。
- `GET /glossary/translate-jobs/:jobId`：查询一键翻译/批量补译任务进度与结果（含 `skippedManual`）；`POST /glossary/translate-jobs/:jobId/cancel`：取消运行中任务。
- `GET /glossary/conflicts`：术语冲突检测（kind/target 冲突 + 仅大小写不同提醒）。
- `POST /glossary/:term/retranslate-affected`（query/body `taskId` 限定范围）：同步标记受影响词条。默认跳过 `no_translation` 与人工条目（`origin='manual'`/`state_reason='manual_keep'`）；显式 `includeNoTranslation=1/true` 时含 `no_translation`，`includeManual=1/true` 时含人工条目并一并强制重置；响应含 `skippedManual`（其余计数字段以路由实际返回为准，本文未逐一展开），写审计 `glossary.retranslate-affected`（meta 含 `includeManual/skippedManual`）。

## 代理池契约（补充 `proxy-routes.ts` 入口 + `routes/proxy/` 现行实现）

- `GET /proxy`（`routes/proxy/proxy-core-routes.ts:27-40`）：实际字段为 `enabled,maxParallel,maxActive,pickStrategy,refreshIntervalMs,autoRefresh,pingIntervalMs,thresholds,endpoints,subscriptions,subscriptionUrls,refreshProgress`。`endpoints` 按健康优先、`priority` 降序、延迟升序排列，未知延迟按 99999 处理，输出不含 `username/password` 仅 `hasCredentials`。`refreshProgress` 初始 `{active:false,total:0,completed:0,currentUrl:null,startedAt:0,finishedAt:null}`，刷新订阅时更新；页面约每 700ms 轮询。
- **待应用快照语义**：`POST /proxy/settings`（`routes/proxy/proxy-core-routes.ts:83-90`）用 `validateProxySettingsPatch(req.body, effectiveProxySettings())` 校验后写入 `pendingProxySettings` 并持久化，**不立即应用到运行中的代理池**，成功返回 `{ok:true,applied:false,settings}`，`settings` 是当前有效设置；非法返回 `{error}` 且不产生部分更新；未知顶层属性由 schema 返回 400。`POST /proxy/max-parallel`、`POST /proxy/max-active` 同样只写待应用快照并返回 `{ok:true,applied:false,maxParallel}` / `{ok:true,applied:false,maxActive}`。`GET /proxy/settings` 的 `pending` 表示存在快照；`GET /proxy` 仍展示当前有效值直到应用。**快照在下一次 `POST /tasks/:id/run` 时由 `applyProxySettingsSnapshot()` 应用**（`run-translation.ts:162`）。
- `POST /proxy/settings` 可部分合并字段：`refreshIntervalMs?, autoRefresh?, pingIntervalMs?, maxProxyRetries?, thresholds?, maxParallel?, maxActive?, pickStrategy?`。范围：`refreshIntervalMs` 60000–86400000；`pingIntervalMs` 10000–2147483647；`maxProxyRetries` ≥0；`maxParallel/maxActive` ≥1；`pickStrategy` 仅 `latency_rr/round_robin/fastest`；阈值仅允许 `pingDegraded/pingUnhealthy/pingRemove/subscriptionFailRemove` 且均为安全整数 ≥1，前三者须满足 降级 ≤ 不健康 ≤ 移除。整数字段须为安全整数；schema 已声明顶层数字/布尔字段，沿用默认 AJV 配置时顶层数字字符串会先被强制转换（如 `"60000"` 转为 60000），转换后仍须通过校验；`thresholds` 子字段未声明 schema 类型，不参与强制转换，须直接传数字。详见 [32-proxy-pool.md](32-proxy-pool.md)。
- `POST /proxy/enabled`（`routes/proxy/proxy-core-routes.ts:42-48`）：schema `{enabled:boolean}` 必填、additionalProperties false；独立即时切换 `enabled` 并保存，返回 `{enabled}`（不进入待应用快照）。
- `POST /proxy/max-parallel` / `max-active`：schema number、additionalProperties false；非有限数或 <1 返回 `{error:'invalid maxParallel'}` / 对应错误；见上「待应用快照」。
- `POST /proxy/add-endpoint`（`routes/proxy/proxy-core-routes.ts:72-81`）：schema 必填 `host`（string）、`port`（number）、`protocol`（string），可选 `username`/`password`（string），additionalProperties false。`host` 只接受主机名/IPv4/方括号 IPv6（去空白、转小写），`port` 为 1–65535 的整数，`protocol` 仅 `http/socks5`；凭据可选，密码不能脱离用户名。成功保存并返回 `{ok:true,endpoint,total}`，`endpoint` 只含 `hasCredentials` 不回传凭据明文；业务校验失败（含同协议+主机+端口已存在、覆盖原端点被拒绝）返回 `{error}`；缺必填/类型不符/未知字段由 Fastify schema 返回 400。详见 [32-proxy-pool.md](32-proxy-pool.md) §2.0。
- `POST /proxy/import` `{yaml, subscriptionUrl?}`；`POST /proxy/import-url` `{url}` → `{imported,updated,total,subscription}`；`POST /proxy/remove-subscription` `{url}`（可选 `removeEndpoints`）→ `{removedSubscription,affectedEndpoints,subscriptions}`（默认不删端点）；`POST /proxy/refresh` `{url?}` → `{imported,updated,removedSubscriptions,failures:[{url,error,failCount,removed}],total}`，刷新全部进行中再次请求返回 `{error,busy:true,refreshProgress}`；`POST /proxy/refresh-subscription` `{url}` → 成功 `{url,imported,removed:false,removedSubscriptions:[],failures:[],total}`，失败必返 `error/lastError/failCount`，达阈值自动移除时 `removed:true` 且 `error` 明示原因、不再返回成功。
- `POST /proxy/health`（`routes/proxy/proxy-core-routes.ts:108-117`）：`await proxyPool.healthCheck()`（ping 降级/补齐/兜底），自动移除端点写 `system` 审计 `endpoint_removed_ping_failed`，保存并返回 `{endpoints}`。
- `POST /proxy/delete-endpoint`：缺 `id` 返回 `{error:'id required'}`，成功 `{total}`；`POST /proxy/set-active`：缺 id 报错，活动池已满（上限 10）返回 `{error:'active pool full (max 10)'}`，成功 `{ok:true}`；`POST /proxy/pick` 返回 `{endpoint}`（可能 null）。
- **出口 IP 限流与选路策略（现行）**：`src/application/proxy/proxy-fetch.ts:153-169` 实现按出口的令牌桶 `acquireIpToken(key)`：`PROXY_IP_RATE_PER_SEC` 默认 **10** 令牌/秒（≤0 关闭限流），`PROXY_IP_BURST` 默认 **20**（下限 1）；桶按时间补充至上限，不足时 50–100ms 轮询等待令牌。调用点约 :187 显式传入 proxy 时以 `proxy.host:proxy.port` 为键，:206 从池取得的端点以 `endpoint.id` 为键。`src/application/proxy/proxy-pool.ts:274` 默认 `pickStrategy = 'latency_rr'`；`:699-711` 的 `pick()` 仅考虑启用且健康端点，优先已激活健康端点（为空回退全部健康端点，再为空返回 undefined），先取未达 `maxParallel` 软门控的候选，全达上限回退全集；`fastest` 取延迟最低者，`round_robin` 按原序轮转，`latency_rr` 按延迟升序后轮转。旧文档「无 per-IP 令牌桶/轮换策略配置/代理启用默认」相关断言已过时：现已有 IP 桶与三种选路策略；仍没有独立凭据管理/轮换端点。
- 翻译失败类型不新增路由，通过 `ledger.error` 前缀（如 `node_error: timeout`）暴露。

## 最终产物管理

- `GET /artifacts`：分页查询仍在保留期内的产物。query 支持 `limit`（别名 `pageSize`/`page_size`，默认 20、范围 1–100）、`offset`（非负安全整数）、`page`（从 1 开始，范围 1–100000000，未传 `offset` 时据此计算偏移；同时传入时响应按实际 offset 返回）、`taskId`（别名 `task_id`）、`lang`（目标语言精确匹配，不区分大小写）、`format`（别名 `ext`，`all`/`json`/`txt`/`zip`/`other`；`other` 排除 json/txt/zip，空或 `all` 不过滤）与 `q`（去除首尾空白后取前 200 字符，对 id、任务 ID、任务名、产物文件名、源文件名做不区分大小写的字面包含匹配）。标量参数必须为单个字符串，非法值返回 400 `{error}`。按 `createdAt + 当前 retentionDays 天` 实时判断过期并在分页前过滤；`sizeBytes` 取记录值，`available` 取磁盘文件存在性；`expiresAt` 为按当前保留期计算的到期时间。响应 `{items,total,limit,offset,page,pageSize,hasMore,retentionDays}`；`items` 每项含 `id/taskId/taskName/fileName/sourceFileName/kind/sizeBytes/targetLang/createdAt/expiresAt/downloadUrl/available`。`hasMore` 表示当前偏移后仍有匹配记录，`page` 为按实际 offset/limit 计算的下标页。
- `GET /artifacts/:id`：产物详情，`:id` 支持产物 ID 或兼容按文件名查找（URL 编码）；响应在列表项字段基础上以磁盘实际大小覆盖 `sizeBytes`，文件存在时 `available:true`。空/无效 id 或路径返回 400；记录不存在、已删除、文件不是普通文件或不存在返回 404；超过当前保留期返回 410；读取异常返回 500，均为 `{error}`。
- `GET /artifacts/:id/download`：下载文件；查找与过期规则同上，但已过期、已删除或磁盘缺失统一返回 404。成功响应按扩展名设置 `Content-Type`（json/txt/zip，其他为 `application/octet-stream`；json/txt 带 UTF-8 charset）、`Content-Length`、`Cache-Control: private, no-store`，并发送 `Content-Disposition: attachment; filename="ASCII 回退"; filename*=UTF-8''编码文件名`。读取异常返回 500；路径非法返回 400。
- `DELETE /artifacts/:id`：按产物 ID 删除；记录不存在/已删除返回 404，未找到或删除失败返回 500。仅当没有其他未删除产物引用同一个规范化输出路径时删除磁盘文件（被引用时保留共享文件，文件本就缺失也继续清理记录）；`unlink` 的 ENOENT 视为已清理，其他文件错误返回 500 且保留记录。成功返回 `{ok:true,id}`。
- `POST /artifacts`：创建产物记录（内部/任务完成时调用）。body 支持 `sourceFileName`（别名 `source_file_name`；也兼容 `fileName`）、`fileName`（别名 `filename`/`file_name`；默认 `{sourceFileName}.{lang}`）、`lang`/`suffix`（默认 `zh`）、`taskId`/`task_id`、`taskName`/`task_name`、`targetLang`/`target_lang`（默认同 `lang`）、`filePath`/`file_path`（默认 `data/output/{fileName}`，须解析到允许的输出目录内）、`kind`（仅允许 `final`）；`id` 由服务端生成，客户端传入返回 400。`sizeBytes` 以磁盘文件实际字节数为准，文件必须已存在且为普通文件。成功写入新的 `expiresAt = now + 当前 retentionDays 天`，返回 `{ok:true,id,fileName,sizeBytes,expiresAt}`；缺源文件名、空/非法路径、非 final、文件不存在等返回 400，落库异常返回 500。Fastify 默认 AJV 可能把可转换的数值/布尔标量强转成 schema 声明的 string/number，数组等结构非法值在路由前返回通用 400 `Bad Request`，转换后仍按上述规则校验。
- `GET /settings/artifacts`：`{retentionDays}`，默认 7 天，读取时规范到 1–3650 的整数范围。
- `POST /settings/artifacts`：body `{retentionDays}`，schema 仅允许该字段且为数字；路由要求整数且在 1–3650 内，非法返回 400 `{error:'retentionDays must be an integer between 1 and 3650'}`，持久化异常返回 500 `{error:'failed to save artifact retention'}`，成功返回 `{ok:true,retentionDays}`。按 Fastify 默认 AJV 配置，可转换的数字字符串会先被强转再校验；新保留期会立即影响列表、详情/下载及后台清理的到期计算。
- 后台清理：清理任务按当前保留期处理到期产物；若同一文件仍被任一未删除记录引用则保留，成功删除或文件已缺失时才移除记录，非 ENOENT 的删除错误保留记录待重试。任务删除只清理 `data/tasks`、`data/work` 下任务归档/工作目录，不删除最终产物；产物大小、保留期和到期时间均不依赖任务记录是否仍存在。

## 运行日志与日志设置

- `GET /logs`：无任何 `limit`/`offset`/`date`/`q`/`level`/`tail` 参数时保持旧契约，返回最近最多 100 条原始日志行数组（不返回 `total`）。带任一上述参数时返回 `{date:string|null,lines:string[],total:number,offset:number,limit:number}`。
  - `limit` 默认 100，范围 1–1000；`offset` 默认 0；`date=YYYY-MM-DD` 筛选本地日界内或行文本包含该日期的记录；`q` 为整行字面、不区分大小写的关键词；`level` 为最低写入级别门槛（`debug`/`info`/`warn`/`error`，也接受 pino 数字/trace/fatal，`all` 等同不过滤）。
  - `tail=1`（或 `true`）只读主日志文件，返回末尾最多 `limit` 条匹配记录，忽略 `offset`；从末尾 4MB 窗口起按需扩展，超 64MB 时为避免全量扫描，`total` 仅为窗口内计数下界。非 tail 的日期或关键词查询会纳入匹配的轮转文件（`.gz` 流式解压）；单文件读取失败跳过其余仍尽量返回。
  - 查询结果带文件 mtime/size 指纹缓存，最多 32 个参数组合；读取异常时有分页时返回空页结构（`total:0`），旧模式返回空数组。
- `POST /logs/refresh`：仅返回刷新确认 `{ok:true,refreshedAt:number}`，不读文件、不执行清理。
- `GET /settings/logs`：`{retentionDays}`（默认 30，运行日志与审计记录共用）。`POST /settings/logs {retentionDays:number}`：必须为正整数（Fastify 默认会把数字字符串等可转换值强转）；不合法返回 400 `{error:'retentionDays must be a positive integer'}`，保存失败 500 `{error:'failed to save log retention'}`；成功 `{ok:true,retentionDays}` 并落库。
- `GET /settings/log-level`：返回 `{level, saved, levels}`（当前生效级别、已保存值或 null、可选项）；`POST /settings/log-level`：body `{level}` 或 `{value}` 取合法级别（`silent,error,warn,info,debug,trace`），非法 400 `{error:'invalid log level'}`；成功持久化并调用 `setLogLevel` 即时生效（更新根 logger 与已创建子 logger），返回 `{ok:true,level}`。
- 轮转写入/异步清理与保留期清理细节见 [10-logging-audit.md](10-logging-audit.md)。

## 设置：代码片段过滤开关（现行实现）

- `GET /settings/code-filter` → `{enabled}`，读 `app_settings.filterCodeSnippets`（`'0'` 为关闭），默认 `true`。
- `POST /settings/code-filter`：**没有 Fastify body schema**（刻意去掉，避免默认 AJV `coerceTypes` 把 `"false"`/`0`/`null`/`"no"` 强转成 boolean），handler 手写严格校验：body 必须是普通对象、仅含 `enabled` 键、且 `typeof enabled === 'boolean'`；字符串、数字、null、数组、缺字段、额外字段、非对象一律返回 400 `{error:'enabled must be boolean'}` 且不落库。成功返回 `{ok:true,enabled}` 并保存；保存失败返回 500 `{error:'failed to save code filter setting'}`。
- 生效语义：关闭后仅放行 `skipReason='code'` 的跳过规则（`numeric`/`id`/`command` 仍照常跳过）；对之后的新导入（含增量复用释放 `no_translation/code`）与下一次全量校验生效，已落库存量需重新导入或手动全量校验才会释放。详见 [30-filtering-and-gates.md](30-filtering-and-gates.md) §1。

## 设置：全局导入默认目标语言（现行实现）

- `GET /settings/target-lang` → `{targetLang}`，读 `app_settings.defaultTargetLang`（经 `normalizeTargetLang` 归一）；缺省或值损坏时回落 `zh-CN`。`DEFAULT_TARGET_LANG_KEY` 定义在 `src/infrastructure/storage/repositories/settings.ts`，与 `getDefaultTargetLang`/`setDefaultTargetLang` 一起维护。
- `POST /settings/target-lang`：无 Fastify body schema，handler 手写严格校验（避免默认 AJV `coerceTypes` 放宽类型）：body 必须为普通对象且仅含 `targetLang` 键、值为字符串；字符串先归一化为 19 种白名单语言（大小写/首尾空白不敏感，常见中文别名归一）。对象/数组/额外键/缺字段返回 400 `{ok:false,error:'targetLang must be a supported language code'}`；合法字符串但不在白名单或非字符串返回 400 `{ok:false,error:'unsupported-target-lang',message}` 且不落库。成功返回 `{ok:true,targetLang}` 并写入 `app_settings`；持久化异常返回 500 `{ok:false,error:'failed to save default target language'}`。Web 在任务页切换下拉框时调用本接口，失败回滚到上次服务端确认值。
- 生效语义：该设置**只作为之后新建/导入任务未显式指定 `targetLang` 且无 `baseTaskId` 时的缺省值**。解析顺序为 显式 `targetLang` → 基任务语言 → 全局导入默认；任务一旦创建，`tasks.target_lang` 独立持久化，之后修改全局默认不影响该任务、运行、重译或术语翻译。`POST /tasks/:id/run` 对旧任务无保存语言时仍回落 `zh-CN`，不读取本设置。前端的新建示例任务、JSON/TXT/import API、ZIP multipart 均不再携带 `targetLang` 或写入 localStorage，留给后端按以上顺序解析。

## 账本、审校与审计

- `GET /ledger?taskId=`：账本查询（原整表回包保持兼容；`paged=1` 时支持 `page`/`pageSize`、`status`、`sourceKeyword`、`targetKeyword` 与 `regex=1`，返回 `{rows,total,page,pageSize,counts}`；超大任务拒绝未分页整表拉取）。
- `POST /ledger/:taskId/:idx/retranslate`：标记单条需重译；传 `{keepOriginal:true}` 则人工保留原文（写 `origin=manual`、`state_reason=manual_keep`；清空候选版本并返回 `changed`/`skipped`/`backupSaved`/`backupTarget`）。保留前备份：若台账有与原文不同的旧译文则备份它；若当前是待选择（台账 target 为原文回退）则备份最新一条非空候选译文（候选条目的 `node_id` 缺省记 `manual`）；无可用译文时 `backupSaved:false`、`backupTarget:null`。`no_translation` 幂等跳过且不产生备份/审计。传 `{retranslate:true,includeNoTranslation:true}` 可显式强制把 `no_translation` 条目改为 `needs_retranslate` 并入队。业务错误仍以 HTTP 200 `{error}` 返回，客户端必须检查 `ok`/`changed`/`error`。
- `POST /ledger/:taskId/:idx/translate-candidates`：并行请求已启用翻译节点生成候选，返回 `{ok:true,source,candidates:[{nodeId,text}],missingNodes}`；单节点超时由 `REVIEW_CANDIDATE_TIMEOUT_MS` 控制（默认 20000ms，最小 1000ms），慢节点不阻塞其余节点；无节点可用时回退已注册适配器。仅生成候选，不修改账本。
- `POST /ledger/:taskId/:idx/apply-translation`：手工采纳译文，body `{text,nodeId?}`；文本等于原文时落 `kept_original/manual_keep`，否则一律落 `translated/origin=manual`，均清队列与候选版本。采用前若存在不同且非源文的旧译文则先写 `entry_backups`；返回 `{ok:true,changed,backupSaved}`，未变化不写假成功。`POST /ledger/:taskId/:idx/restore-backup` 恢复备份后清队列、候选版本与备份，返回 `{ok:true,target}`。
- `POST /ledger/batch-keep-original`、`/batch-retranslate`、`/batch-translated`：仅处理当前页提交的 `entries` 并返回可核对计数。保留原文返回 `{ok,affected,unchanged,skipped,invalid,backupsSaved}`（无需翻译计 `skipped`，不存在计 `invalid`，同输入重复调用 `affected:0/unchanged:1`）；设为需重译返回 `{ok,affected,unchanged,skippedManual,invalid,includeManual}`；设为翻译完成仅对 `needs_retranslate` 生效，返回 `{ok,affected,unchanged,invalid}`。
- `POST /ledger/validate-all`：同步全量校验保持原返回；传 `async:true` 返回 202 `{ok:true,jobId,taskId,status:'running',total}` 并后台执行（进程内单飞，已有任务运行中返回 `{error,jobId,status:'running'}`）。`GET /ledger/validate-all/:jobId` 返回进度/最终 `summary`/`error`（含 `processed,total,etaMs,status`）；`GET /ledger/validate-all/current` 返回运行中或最近任务；`POST /ledger/validate-all/:jobId/cancel` 请求取消。`GET /ledger/validate-all/:jobId` 与取消接口业务失败以 HTTP 200 `{error}` 返回。
- `POST /ledger/:taskId/:idx/restore-backup`：找回人工保留原文前的备份译文（消耗单条备份、清队列与候选版本、写审计 `ledger.restore-backup`；恢复译文 `origin=manual`，`node_id` 采用备份记录的真实翻译节点）。备份可能来自旧台账译文（`backupSource=ledger`）或最新非空候选译文（`backupSource=candidate`）。
- `POST /ledger/batch-keep-original`：批量人工保留原文（逐条按单条保留规则备份旧译文或最新非空候选、清候选版本、写审计 `ledger.keep-original`，审计 meta 含 `backupSource`）。
- `POST /ledger/batch-retranslate`：批量设为需重译（body `{entries:[{taskId/task_id,idx}],includeManual?}`）；默认跳过人工条目（`origin='manual'` 或 `state_reason='manual_keep'`），仅显式 `includeManual:true` 时强制处理，返回 `{ok,affected,skippedManual,includeManual}`。
- `GET /audit`：审计日志分页查询。query：`limit`（默认 50，最大 200）、`offset`（默认 0）、`actor`（`user` 人工；`system` 含空串与 NULL 的历史系统记录）、`action`、`result`、`taskId`（别名 `task_id`）、`from`/`to`（毫秒时间戳，`from` 含、`to` 不含）、`q`（对 id/task_id/actor/action/target/result/meta/ts 做字面 `LIKE` 搜索，转义 `%`/`_`，最长 200 字符）。返回 `{items,total,limit,offset,hasMore,retentionDays}`；排序 `ts DESC, id DESC`；无 `date` 参数，也不支持 `nodeId`/`entryId`。
- `GET /audit/export`：按与 `/audit` 相同的筛选参数导出全部匹配记录（忽略 `limit`/`offset`）；`text/csv; charset=utf-8`、`Content-Disposition: attachment; filename="audit.csv"`、`Cache-Control: no-store`；带 UTF-8 BOM，列为 `id,ts,task_id,actor,action,target,result,meta`，RFC 4180 引号转义与 CRLF，对以 `=`/`+`/`-`/`@` 开头的文本前置 `'` 防表格公式注入（纯数字 `ts` 保持原值）。**没有** Markdown/JSON 轨迹报告导出路由；DuckDB 导出只是离线函数 `exportLedgerForDuckDb`，无对应 HTTP 端点。

## WebSocket 契约

- `GET /ws`：唯一的实时信道（WebSocket）；**不存在 SSE `/events`，也没有事件回放/补发**。
- 连接前认证：认证开启时先 `POST /auth/ws-ticket`（Bearer）→ `{ticket,expiresIn:60}`，再连 `ws(s)://<host>/ws?ticket=<ticket>`；ticket 一次消费，缺/错/过期返回 401 `{error:'unauthorized'}`。认证关闭时直接连 `/ws`。连接建立后服务器立即发 `{type:'hello'}`。
- 服务器定时广播：`src/presentation/http/ws-push.ts` 约 :10-20 每 3000ms 向所有连接广播 `{type:'progress',tasks,nodes,ts:number}`。任务相关事件（如 `task-import-progress`、`task-imported`、`task-created`、`task-done`、`task-failed`）由路由/运行时另行广播；不推送日志流。
- 前端现状（静态核对，未浏览器实测）：`web/src/main.ts:231-405` 已有 `fetchWsTicket()`、`connectWs()`（ticket 握手、onopen/onclose 维护 `state.wsConnected` 与断线横幅、首次失败清票立即重试一次、其后 3000ms 重连）以及对应消息处理；但 `web/src/main.ts` **没有首次调用 `connectWs()`**，当前页面不会实际建立 WS，`state.wsConnected` 持续为 false。任务页由约 4000ms 的 `tasksFallbackPoller` 轮询兜底（仅存在活跃任务且页面可见时），导入由 `web/src/import-flow.ts` 的 `waitForImportCompletion` 轮询兜底，其余页面按进入/手动刷新加载。详见 [11-web-ui.md](11-web-ui.md)「实时推送」。

## 未实现 / 规划（旧文档提及但无路由）

- `/tasks/:id/incremental/preview`、`/tasks/:id/incremental/apply`（增量匹配预览未实现）。
- `/nodes/:id/health-check`、`/nodes/:id/stats`。
- `/terms/promote`（跨任务提升）。
- 任何 SSE `/events`、WebSocket 事件回放、审计 Markdown/JSON 轨迹报告、DuckDB HTTP 导出端点、调试模式/每阶段人工卡点端点、过程日志表 `process_log`。
- 普通短词条（<30 字符）多次翻译确认无实现；仅术语单条翻译有前 3 节点共识（见术语节）。

## 限制与约束

- 路由无 `/api` 前缀；认证默认开启（仅 `AUTH_ENABLED=false` 关闭）；token 为内存随机串（24h TTL，重启失效），单管理员模型。
- `POST /proxy/settings`、`/proxy/max-parallel`、`/proxy/max-active` 是待应用快照，**下次 `POST /tasks/:id/run` 才生效**；`/proxy/enabled` 独立即时生效。
- 代理出口已有按 IP/端点的令牌桶限流（默认 10 次/秒、突发 20）与 `latency_rr`（默认）/`round_robin`/`fastest` 选路策略；凭据仅添加端点时传入且不回传明文，无独立凭据管理/轮换接口。
- 任务删除的立即/延迟语义、zip 导出 manifest 404 与 JSON 产物规则见上文与 [29-zip-import-export.md](29-zip-import-export.md)；日志/审计细节见 [10-logging-audit.md](10-logging-audit.md)。
- 任务状态、表结构与模块边界见 [system.md](../architecture/system.md)；本文只维护 API 层契约。
