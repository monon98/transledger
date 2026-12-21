# 07 · 增量翻译与任务场景

> 现状基线：2026-12-22（HEAD e621eca）。术语对照见 [英文术语表](../glossary.md)；导入完成后的质量校验与计数口径见 [35-task-import-completion-flow.md](../implementation/35-task-import-completion-flow.md)；状态语义以 [34 号文档](../design/34-entry-state-management.md) 为准，接口以 [12-api.md](../design/12-api.md) 为准。

## 任务创建场景

1. **全新文本**：导入（`POST /tasks` 或 `POST /tasks/import-zip`）→ 文本分流（跳过形态直接记 `no_translation`）→ 术语抽取/派生 → 自动质量校验 → 翻译运行（`POST /tasks/:id/run`）→ 导出。
2. **基于已有任务的新文本**：`POST /tasks` 或 `POST /tasks/import-zip` 时携带 `baseTaskId`（或 `base_task_id`），导入服务直接读取基任务 `ledger` 按 source hash 匹配复用（`task-import-service.ts` 约 :241-288），不再走 `exportTranslated(task)` 生成中间文本的旧流程。仅当 `baseTaskId` 非本任务且基任务存在时生效。
3. **新文本 + 已自带译文**：请求 `entries` 中带 `target` 的条目直接写入台账（`origin='imported'`、`state='translated'`），不入队；导入结束前的自动质量校验会再按 R1–R5 复判（可能落为 `no_translation`、`kept_original`、`needs_retranslate`、`retranslated` 等，见 35）。
4. **导入已翻译文本 + 人工标记**：导入后通过单条 `POST /ledger/:taskId/:idx/retranslate`、批量 `POST /ledger/batch-retranslate`，或对已标记为 `needs_retranslate` 的条目调用 `POST /tasks/:id/retranslate-marked` 触发重译；仅处理被标记条目，其余复用/保留。

### 场景 2 → 3 的旧流程（历史说明）

`src/application/incremental/export.ts` 的 `exportTranslated(entries)` 仍存在（筛选已有译文且非 `failed`/`untranslated` 的条目；`retranslated`/`needs_retranslate` 以待选择/需重译时以源文展示、不导出未采纳译文），但当前导入链路不调用它生成基任务中间文本，只在单测与重译测试中使用；现行复用由导入服务直接按 hash 读取基任务台账完成。

## 增量匹配策略

- `hash`（已实现）：source text SHA-256（`hashSource`）；`matchIncremental(oldEntries, newEntries)`（`src/application/incremental/matcher.ts`）按 source hash 匹配，不比较 id。
- `fuzzy`（未实现/规划）：相似度 ≥ 阈值视为相同。
- `id-only`（未实现/规划）：仅按 id。
- 增量预览端点 `incremental/preview` **未实现**，当前无对应路由。

### 匹配语义（以 `matcher.ts` 为准）

- 旧条目 hash 不在新集合中 → `removed`（只在返回值中记录；不改库、不删输出文件、不标记 orphan）。
- 仅新源（旧集合无此 hash）→ `toTranslate`。
- hash 相同且旧条目有 `target`，且旧 `state` 不是 `failed`/`untranslated`/`retranslated` → `reused`（复用译文并原样继承旧 `state`）。
- hash 相同但不满足复用条件（无 `target`，或旧状态为 `failed`/`untranslated`/`retranslated`）→ `changed`，**同时加入 `toTranslate`**（重新翻译，不把旧译文作为新行 `target`）。

### 导入服务对匹配结果的落地（`task-import-service.ts`）

- 复用行写入台账 `origin='reused'`，沿用基任务的 `state`、`state_reason`、`node_id`、`attempts`、`duration_ms`，并按 `source_hash` 映射的基 idx 复制基任务 `entry_versions` 版本行（含原节点与选中标记）。
- 复用分流为待翻译的条目（基任务旧行为 `failed`/`untranslated` 且带 `target`），先把旧 `target` 作为 `selected=0` 的版本行存入 `entry_versions` 备份，再以未翻译状态重新入队。
- 复用行不参与导入自动校验：`validateIdxFilter` 排除全部复用 idx，仅校验非复用条目，校验/断点 meta 记 `scope:'incremental'`、`reusedSkipped`；无基任务或零复用行时退化为全量。手动 `POST /ledger/validate-all` 仍始终全量。复用行不再用新任务术语表重过门禁，存量任务可手动全量校验兜底。
- 匹配异常（try/catch）时记 warn 日志并把全部词条按未翻译处理，不再静默跳过复用。
- 复用统计 `importMatchStats`（toTranslate/changed/removed/kindFilteredOut/hashCollisions）写入日志；导入完成 meta 含 `reusedByState`。

### 格式 kind 限制

- 复用候选还须通过格式 kind 匹配（`kindsMatch`，防 JSON 结构译文误用到 txt 等异格式同文条目）。基任务 `manifest.json` 记录的文件 kind 组成 `baseKinds`；若 `manifest` 缺失但任务模板格式为 `txt`/`rvpacker-txt`，按分隔符补入 `txt-pipe`/`txt-tab`/`txt-sep`。
- 基任务格式未知（`baseKinds` 为空）时通配放行——`source_hash` 精确命中已证明同一原文，不得默认仅放行 json 类；此时若存在复用行，导入日志记 `base task format unknown, allowing hash-exact reuse`。
- JSON 类 kind 之间按 `json-array`/`json-map` 互认；其余要求精确相等。

### 代码片段过滤开关与复用行

- 导入时读取一次 `filterCodeSnippets` 设置（`isCodeSnippetFilterEnabled`）作用于本次导入的文本分流。
- 关闭该开关后，继承自基任务、状态为 `no_translation` 且 `state_reason='code'` 的复用行按当前开关重判：不再命中跳过规则的转为 `untranslated`、清掉 `state_reason`/`target` 并入队；仍命中的保持原状。

## 术语继承与派生（基于已有任务导入）

- `baseTaskId` 指向存在且非本任务的任务、且未传 `forceReanalyzeTerms=true` 时：先把基任务的术语行 `INSERT OR IGNORE` 继承到新任务（保留 target/target_source/target_node_id/reviewed_at 等）；随后除非 `skipTermAnalysis=true` 或没有词条，否则对本次文本补跑一轮术语抽取（新文本可能带来基任务没有的术语）。显式跳过时只继承不抽取；`forceReanalyzeTerms=true` 时不继承、只重新分析。
- 抽取：分片统计跨片频次与大小写次数，候选上限为 `min(500, max(50, ceil(文本数/20)))`；**导入期不联网自动翻译术语**，仅按完全同名复用已有译文（优先全局术语行），缺失留空，之后由手动分析/一键翻译补译。
- 全局术语派生：仅把 `task_id=''`/NULL 的全局术语中**在本任务文本里实际出现**的条目派生进本任务（单 token 按词元集合精确匹配，多词/非 ASCII 走子串匹配）；不是无条件全量复制。没有跨任务自动提升或自动共享候选流程。
- 术语阶段失败（非导入中止）只记 `task-term-error` 并继续导入；任务删除导致的中止信号向上穿透。

## 重新翻译链路（已实现）

- `entry_versions` 表记录候选译文版本（`task_id, idx, target, node_id, selected, created_at`）；`entry_backups` 保存被替换/保留原文路径的旧译文备份。选版即采纳：`POST /tasks/:id/versions/:versionId/select` 把选中译文落台账并置 `translated`、清队列行、删除该 idx 其余版本记录，必要时把原译文存入 `entry_backups`（响应含 `nodeId`、`backupSaved`）。
- 路由（`src/presentation/http/routes/tasks-routes.ts`）：
  - `POST /tasks/:id/retry-failed`：仅接受任务状态 `failed/done/pending/paused` 且当前无运行/导入；读取台账 `state='failed'` 行，若带 target 先存为未选中版本，再重置为 `untranslated`、清空 target 并入队；最后把任务状态置 `pending`。返回 `{ ok, count }`。
  - `POST /tasks/:id/retranslate-marked`：同样只接受 `failed/done/pending/paused`；读取 `state='needs_retranslate'` 的行，补/更新队列为 pending（避让原节点）、标记为需重译（`markLedgerRetranslate`），任务状态置 `pending`；不处理 `untranslated` 或未标记行。
  - `GET /tasks/:id/versions`（`?managed=1`、`?paged=1&page=&pageSize=`、`?includePendingDelete=`）：列出词条版本与当前译文；`managed` 时只返回 `retranslated`/`needs_retranslate` 并附 `stateCounts`。
  - `GET /tasks/:id/retranslate-entries`：只返回 `state` 为 `retranslated`（待选择）或 `needs_retranslate` 的词条，含 `versionCount`、`versions`、`backupTarget`；默认过滤 `pending_delete` 任务（`includePendingDelete=true/1` 可包含）。
  - `POST /tasks/:id/versions/:versionId/select`：选择版本（见上）。
  - `POST /tasks/:id/versions/:idx/clear-selection`：清除版本选中标记（`clearSelectedByIdx`）。
  - `POST /ledger/:taskId/:idx/retranslate`（及批量、按术语联动）：人工/联动标记需重译，见 [34 号文档](../design/34-entry-state-management.md) 与 [12-api.md](../design/12-api.md)。
- 旧口径中 `ledger.retranslate=1` 标记列与 `retranslate_reason` 字段已不再作为现行语义：现行以 `state`（`needs_retranslate`/`retranslated`）+ `state_reason`（`term`/`qa`/`term+qa`/`manual`/`revalidate` 等）表达；不要再按 `retranslate` 列筛选或写 `retranslate_reason`。

## 崩溃恢复、清理与延迟删除（`server-app.ts` + `cleanup-jobs.ts`）

- 启动时执行一次 `runCleanup`，之后每 300000ms（5 分钟）执行一次（`server-app.ts:76-78`）：
  - 崩溃恢复：将 `running` 任务重置为 `pending`，并把残留 `claimed` 队列行回滚为 `pending`（`cleanup-jobs.ts:57-66`）；不恢复中途批次，需重新运行任务。
  - 孤儿清理：删除任务已不存在的 `entry_backups` 行；删除任务级孤儿术语行（保留 `task_id=''` 全局行）；清理 `data/tasks/` 中无对应任务记录的 `.json`（`data/output` 由产物保留期统一管理，不在此按孤儿删除）。
  - 延迟删除：`pending_delete` 且 `delete_after <= now` 的任务，删除 `tasks/queue/ledger/checkpoint/entry_versions/entry_backups/glossary` 记录与 `data/tasks/:id*.json`、`data/work/:id`、`data/tasks/:id`；已登记的最终产物保留至产物保留期，不随任务立即删除。
  - 产物保留期清理（默认 7 天，`artifactRetentionDays`）；审计日志保留期清理（默认 30 天，`logRetentionDays`）；轮转日志清理（超过保留期删除、超过 1 小时未压缩文件 gzip）。
- 删除任务（`DELETE /tasks/:id`，`tasks-routes.ts:497-592`）：
  - 正在导入 → 先置取消标记，删除台账/队列/断点/版本/备份/术语并立即删除任务与文件，返回 `{ deleted: true, immediate: true, cancelledImport: true }`。
  - `pending` 且无已翻译词条 → 立即删除，不导出、不延迟。
  - 运行中 → 拒绝（先暂停并等待当前批次停止）；已 `pending_delete` → 拒绝重复删除。
  - 其余（已暂停、失败、完成、已取消，或 `pending` 但已有译文）→ 原子标记 `pending_delete`（`deleteAfter = now + 5 分钟`），尽力生成最终 JSON 产物并登记到产物管理页，返回 `{ pendingDelete: true, exported, deleteAfter }`；不弹窗下载、不强制用户导出，导出失败也不撤销删除标记。到期由 `runCleanup` 物理删除。
- 运行控制与状态门禁：开始翻译仅接受 `pending/paused/failed/done`（且术语分析已完成），把状态原子改成 `running` 后才异步启动本次运行循环（`runTask`；源码注释/日志称 worker，并非独立线程或子进程）；运行中、导入中、已取消、待删除均不能重复启动或由旧 `/resume` 伪装成运行。`POST /tasks/:id/pause`、`/cancel` 只对真正运行中的任务登记停止请求（返回 `{ ok: true, stopping: true }`，不提前写终态）；worker 在当前批次边界停止并回滚未完成的认领后才写入 `paused`/`cancelled`；旧 `/resume` 返回 `use-run`。`POST /tasks/pause-all` 只向运行中任务发请求。`retry-failed`/`retranslate-marked` 同样只接受 `failed/done/pending/paused`，不覆盖已取消或待删除状态。
- 删除中的任务（`pending_delete`）在术语管理、翻译审校、重译管理中不可见；任务列表仍可见并显示状态。

## 任务命名与产物命名（现状）

- 任务名默认：`<原文件名（去后缀）>-YYMMDD.hhmmss`（本地时间，见 `src/application/task/task-name.ts` 的 `buildDefaultTaskName`，无文件名时基名为 `task`）；显式传入 `name`/`taskName` 优先。任务 id 默认同默认名（可显式传 `id`）。旧文档的 `report.txt-20261207T083000` ISO 风格示例已过时。
- 产物文件名现行按任务 id：导出产物为 `${id}.zip`、`${id}.txt`（rvpacker）、`${id}.json`（`tasks-routes.ts` 约 :144-281）；产物记录登记在 `artifacts` 表，默认保留 7 天。旧文档的 `{原始文件名}.{语言后缀}` 命名未在现行导出代码中采用。

## 重译管理（现状）

- 现行只展示待选择（`retranslated`）与需重译（`needs_retranslate`）词条，支持服务端分页、按状态计数（`stateCounts`）与失败重试；已采纳的 `translated` 不再出现在管理列表。展示与保留原文备份语义以 [34-entry-state-management.md](../design/34-entry-state-management.md)、[12-api.md](../design/12-api.md) 与现行实现为准。
- v2 历史口径：曾只展示 `entry_versions` 计数 >= 2 的 idx；该口径已被「按 state 展示」取代，`versionCount` 仅作为返回字段保留。
- 自动设为需重译时记录 `state_reason`（`term`/`qa`/`term+qa`/`manual`/`revalidate` 等）写入 ledger，便于分析；旧的 `retranslate_reason` 字段不再使用。
- 重新翻译依赖 `state` 标记与 `entry_versions`/`entry_backups`，版本选择在 UI/手动调用。

## 模块：IncrementalMatcher（现状）

**职责**：按 source hash 对新旧条目分类，供导入复用与测试使用。

- 输入：旧条目（`idx, sourceHash, target?, state?`）+ 新条目（`idx, source, sourceHash`）。
- 输出：`{ toTranslate[], reused[], changed[], removed[] }`；`changed` 同时进入 `toTranslate`；`removed` 仅记录。
- 匹配键：source text SHA-256；无 id、无 fuzzy。
- 复用落地在 `task-import-service.ts`：写 `origin='reused'`、继承基任务状态与版本行；不是 matcher 自身写库。
- 相关文件：`src/application/incremental/matcher.ts`、`src/application/incremental/export.ts`、`src/application/task/task-import-service.ts`。
- 测试：`tests/unit/incremental/matcher.test.ts`、`tests/unit/incremental/scenario.test.ts`。
