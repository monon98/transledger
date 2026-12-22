# 17 · 旧版代码审视：经验与避坑点

现状基线：2026-12-22（HEAD e621eca）

> 来源：`old/` 代码审计（2026-12-05）。以下内容是**历史经验/教训**，不等于当前实现。每条已按 2026-12-22 代码现状标注：**现行**（有对应代码）、**未实现/未检出**、**历史/未逐项验证**。引用设计细节见 [31-glossary-rules.md](../design/31-glossary-rules.md) 等现行设计文档；Round 4/5 审计报告已归档，不再作为现行依据（[architecture-audit-archive.md](../audits/architecture-audit-archive.md)）。

## A. 可借鉴（设计已采纳/历史经验）

| # | 旧经验 | 2026-12-22 核对结果 |
|---|---|---|
| A1 | 引擎与项目配置分离（profile 驱动） | 现行 `config/profiles/<pname>.json` 由 `src/config/profile-loader.ts` 加载 profile 开关（localEnabled/paidEnabled/batchEnabled 等）；环境变量由 `src/config/env.ts` 校验 |
| A2 | 账本追加式 + “最后成功为准”，支持重试与迁移 | 现行 `ledger` 表 + `entry_versions`/`entry_backups` 持久化；条目状态由 `ledger.state/state_reason` 表达（迁移拆分 kept_original/gate_failed 等）；“追加式”是历史设计意图，代码中存在结算更新与迁移，不应写成严格 append-only |
| A3 | 按敏感度的内容路由（adult 不送审查型翻译节点） | 现行以成人检测结果参与节点选择：`src/application/translation/run-translation.ts` 优先 adult 能力节点，无可用节点时回退全池；调度器见 `src/application/scheduler` |
| A4 | 批量编号请求 `[i] text` 提升吞吐，配合保真校验 | 现行批量能力：`claimBatch` 按节点 `maxChars × 0.8` 合并，`scheduler.assembleBatch` 同阈值；`run-translation.ts` 有结构/占位符/术语门禁等保真校验。旧“编号 `[i] text`”格式未逐项验证（历史描述），批量占位符用 `⟦T{n}⟧`（见 [31-glossary-rules.md](../design/31-glossary-rules.md) §4.2） |
| A5 | 术语闸门作为 provider 补充，提升准确率 | 现行：术语快照/门禁索引由 `glossary-snapshot.ts` 等构建，`run-translation.ts` 有 `validateEntryPlaceholders` 与门禁失败判定（`term_gate` 相关）；详见 [31-glossary-rules.md](../design/31-glossary-rules.md) |
| A6 | Keep-English 遮罩 token 保护专有名词 | 现行代码存在 `termPlaceholders`/`protectedTags` 与占位符校验（`run-translation.ts`）；占位符 `⟦T{n}⟧`，发送适配在 `src/application/translation/send-text.ts`；逐条边界细节未全量复核 |
| A7 | 本地模型与 API 工作集分离避免事件循环饥饿 | 本地节点 `local-llama` 存在且默认 `enabled: 0`（`seeds.ts`）；是否用独立工作集/线程隔离本次未逐项验证 |
| A8 | Watchdog 进程守护 | 现行 `src/runtime/watchdog/watchdog.ts`：异步 `spawn(process.execPath, ['dist/runtime/daemon/server.js'], { stdio: 'inherit', env })`，`MAX_RESTARTS=10`，重启间隔 2s，子进程退出码 0 则结束 |

## B. 避坑清单（逐条现状）

### 并发与 IO

1. **Google 并发 ≤4 / per-IP 全局限流（历史：并发 12 被封数小时）**
   - 现状：`src` 中**未见 Google 专用并发 ≤4 的硬编码**，也未见全局锁串行化 batch 与 scheduler。节点并发由 `nodes.max_concurrent`（表默认 5，可配）配置；`run-translation.ts` 用 AIMD 调节并发（初始 1，上限 `effectiveConcurrency`）并配合 `src/application/translation/global-budget.ts` 的全局并发预算。代理请求另有 per-IP 令牌桶：`src/infrastructure/proxy/proxy-fetch.ts:153-169` 按代理 `host:port` 限流，`PROXY_IP_RATE_PER_SEC` 默认 10（0 关闭）、`PROXY_IP_BURST` 默认 20（`src/config/env.ts:41-42`）。
   - 该教训保留为历史运营经验；不要把“≤4”“全局锁”写成现行机制。

2. **避免 fsync 每小批**：批量 fsync 或依赖 OS；SQLite WAL + 批量事务。
   - 现状：已采用 SQLite WAL + `synchronous = NORMAL` + `busy_timeout = 5000` + 批量事务（`run-translation.ts` 结算 `BEGIN IMMEDIATE`、`validate-all.ts` 100 行分块、`enqueueMany` 单事务、导入 `runInTransaction`；见 `src/infrastructure/storage/db.ts`）。未见每小批显式 fsync 的代码；旧的“checkpoint 每 1000 条”没有实现。

3. **避免同步读取大 JSONL 全文件**：流式 + 索引（SQLite）。
   - 现状：**条目 JSON 的流式解析未实现**。导入路径用 `readFileAsync` 后 `JSON.parse`（manifest/template）或 ZIP buffer 解析（`task-import-service.ts`、`task-import-routes.ts`），CLI `src/presentation/cli/run.ts:36` 用 `readFileSync(...).split(/\r?\n/)`。索引已实现（见 [06-storage-scale.md](06-storage-scale.md)）。仅日志查询使用流式 `createReadStream + readline`（`ops-routes.ts:586-688`），不是同一件事。

4. **避免 `spawnSync` 阻塞编排器**：异步 spawn + 超时。
   - 现状：现行 watchdog 守护为异步 `spawn(execPath, [script], { stdio: 'inherit', env })`；`src` 中未见 `spawnSync`。watchdog 本身是否有超时封装未逐项验证（历史建议以经验保留）。

5. **避免事件循环饥饿**：隔离 CPU/IO 密集车道或用 worker threads。
   - 现状：本地模型节点默认停用（`local-llama enabled: 0`）；DB 仍是 `node:sqlite` 同步 API，在事件循环内执行。是否使用 worker threads / 独立工作集**未逐项验证**；不能写成已完全隔离。相关资源阈值见 `env.ts` `TRANSLATE_MEM_*`、`TRANSLATE_LOOP_*`。

6. **Watchdog 命令拆分**：不要按空白拆分命令（路径含空格）；用数组参数。
   - 现状：已实现——`watchdog.ts` 用 `spawn(process.execPath, ['dist/runtime/daemon/server.js'], ...)` argv 数组。

### 缓存与状态

7. **避免无界缓存**：必须考虑数据变更与内存上限。
   - 现状：部分改善，但**没有通用 LRU**。已实现：`ops-routes.ts:576-623` 的 `logsCache` 上限 32、插入序 FIFO（命中不刷新）；`quality/validate-all.ts:117` 的 `classifyCache` 超过 10000 条时整体 `clear()`；`run-translation.ts:324-347` 的术语快照 5s TTL（内容不变才复用）。仍无界/无上限：`run-translation.ts` 中的 `siblingReuseCache`（`Map`）等。详见 [06-storage-scale.md](06-storage-scale.md)、[20-performance.md](20-performance.md)。

8. **避免 advisory-only 状态文件**：状态机必须权威且可恢复。
   - 现状：条目/任务/队列状态已持久化在 SQLite 表（`ledger.state/state_reason`、`tasks.status`、`queue.status`、`checkpoint`、`audit_log`）；`cleanup-jobs.ts` 做崩溃恢复（`running → pending`、`claimed → pending`）。未再见依赖旧 `pipeline_state` 文件的代码路径（本次未全仓搜索该文件名，旧版文件是否残留未验证）。

9. **避免任务队列按类型而非 id 去重**：应按任务 id。
   - 现状：`queue` 主键 `(task_id, idx)`；`enqueue`/`enqueueMany` 用 `INSERT OR IGNORE`；领取、删除、复位均带 `task_id` 条件（`src/infrastructure/storage/queue.ts`）。按任务 id 隔离已实现。

### 文本与遮罩

10. **避免位置式 token 修复**（unmask 时按位置插入）；严格校验标记，失败则重翻。
    - 现状：存在 `termPlaceholders` 与 `validateEntryPlaceholders` 校验（`run-translation.ts`），占位符 `⟦T{n}⟧`（[31-glossary-rules.md](../design/31-glossary-rules.md) §4.2）；是否彻底消除“位置式修复”未逐项审计（历史经验，未验证）。

11. **避免把任意大写词当作专有名词**（passthrough 误判）；需术语表确认。
    - 现状：旧 `/^[A-Z][a-zA-Z]+$/` passthrough 启发式在当前 `src` 中未检出（`grep` 无命中）；现行分类入口为 `src/domain/text/rules.ts` 的 `classifyEntryText`（规则注册表），术语候选/确认由 `src/application/term` 与 `glossary` 表处理；具体候选规则见 [31-glossary-rules.md](../design/31-glossary-rules.md) §2。

12. **UTF-8 损坏**：批量拼接可能切分多字节字符；保留防御层 + per-entry fallback。
    - 现状：**未逐项验证**是否仍有专门防御/逐条 fallback 实现；保留为历史风险提示，不作为已解决事实。

13. **遮罩 regex 的 `lastIndex` 风险**：避免复用带 `g` 标志的 regex 的 `.test()`。
    - 现状：**未逐项审计**现行 regex 用法（未验证）；保留为编码注意事项。

### 翻译节点与调度

14. **避免把已禁用翻译节点混入 scheduler 顺序**；仅启用节点参与路由。
    - 现状：已实现——`run-translation.ts:318-322` 先 `dbNodes.filter(n => !!n.enabled)`，再按 profile 的 `localEnabled/paidEnabled/batchEnabled` 过滤本地/付费/批能力节点；停用节点不参与节点选择。

15. **避免顺序执行 `/translate/batch`**：必须真正批量。
    - 现状：已实现批量合并：`run-translation.ts` `claimBatch` 预读 pending 窗口并按节点 `maxChars × TARGET_RATIO`（`0.8`）累积批量，逐条置 `claimed`，通过 `send-text.ts` 的 `joinBatch` 发送；`scheduler.assembleBatch` 也按 `maxCharsTargetRatio=0.8` 组装（`scheduler.ts:204-215`，测试 `tests/unit/scheduler/scheduler.test.ts`）。

16. **避免 MyMemory 配额耗尽后仍反复调用**：12h 禁用 + 记录。
   - 现状：不是节点静态禁用，而是调度器冷却：`run-translation.ts:652/868` 对 `failureType === 'quota_exhausted'` 调用 `sched.recordFailure(nodeId, ..., 12 * 60 * 60 * 1000)`（12h）；`rate_limited` 走 proxy+node 配对冷却 60000ms（`recordPairFailure`）。调度器默认 `cooldownMs: 30000`，`failures >= 3` 时升级为 `max(cooldownMs, 5min)`（`src/application/scheduler/scheduler.ts:218-224`、`types.ts`）。冷却状态保存在调度器内存 Map（`cooldowns`/`pairCooldowns`），重启即丢失（未见持久化实现）。

17. **避免 Google lock 串行化 batch 与 scheduler**：按 per-IP 限流而非全局锁。
    - 现状：未见该全局锁；现行以节点并发上限（`nodes.max_concurrent`）、AIMD/`globalBudget` 调度、代理 per-IP 令牌桶（`proxy-fetch.ts:153-169`，见 B.1）控制。历史教训保留。

### 术语

18. **避免多文件重叠术语源**（never_names/keep_in_source/fixed_renderings）；单一数据源。
    - 现状：术语主数据在 SQLite `glossary` 单一表（全局与任务级行用 `task_id` 区分；主键 `(term, task_id)`）；旧的多文件术语源不再出现于当前源码（未做完整历史文件比对）。类型语义与匹配规则见 [31-glossary-rules.md](../design/31-glossary-rules.md) §1、§4。

19. **避免硬编码术语表**：数据驱动、profile 作用域。
    - 现状：术语门禁/匹配索引由 `glossary` 快照派生（`glossary-snapshot.ts`、`run-translation.ts` 5s TTL 快照），未检出旧 `term_gate` 硬编码映射；全局与任务级作用域已实现。

20. **术语归一化/聚类**：新版已实现（DBSCAN + 归一化 + adaptive minCount）。
    - 现状：**现行已实现**。领域层 `src/domain/term/{normalize,cluster,term-matcher,term-conflicts}.ts`，应用层 `src/application/term/{candidate-extractor,term-normalizer,term-consensus,term-service}.ts`；`glossary` 通过迁移拥有 `normalized_key`/`cluster_id`。`cluster.ts` 支持可选 DBSCAN（`enableDbscan` 默认 `false`，`dbscanEps: 0.3`，`dbscanMinPts: 2`）、编辑距离/词元重叠等阈值与 `canonicalStrategy: 'mostFrequent'`；`candidate-extractor.ts` 的 `adaptiveMinCount` 按 N 分段取 1/2/3 或 `min(8, 3 + floor(log10(N/50)))`。详见 [31-glossary-rules.md](../design/31-glossary-rules.md) §2。

### 成人内容

21. **避免模糊词导致误判**（come/back/kill/hit）；成人关键词需精确并可配置/可审计。
    - 现状：**已被后续实现取代**——当前成人检测使用 `content-shield` 的 `ContentShieldDetector`（`run-translation.ts` 顶部）：`languages: ['en','zh','ja']`、`categories: ['sexual']`、`fuzzyMatching: false`；检测结果瞬时用于标记/路由，不落库；不是可配置关键词列表，`package.json` 也无 `google-profanity-words` 依赖。精确率/误判率本次未实测（未验证）。

22. **Bilibili/index-translate 实为聊天模型**：会改写/拒翻；成人内容必须路由到 capable 翻译节点。
    - 现状：历史观察（旧版聊天模型/索引翻译陷阱）保留。当前 `src/infrastructure/nodes/free/bilibili-node.ts` 已改为未实现桩：翻译直接返回 `{ text: '', ok: false, error: 'not implemented' }`；`seeds.ts` 中 `bilibili enabled: 0`。成人内容按检测结果选择具备 adult 能力的节点，无可用时回退全池（`run-translation.ts`）；其他“聊天型/会改写译文”的节点风险需按实际节点逐一验证。

### 日志与审计

23. **日志同步写入技术债**：旧 `pino.destination({ sync: true })`，无 rotation。
     - 现状（已改写）：**轮转已实现**；`logger.ts` 用 `FanoutStream([process.stdout, new RotatingFileStream(logPath, env.LOG_MAX_BYTES)])`，在 `RotatingFileStream._write` 中 `writeSync` 同步写文件，超 `LOG_MAX_BYTES`（默认 10MB）时 rename 为 `<path>.YYYYMMDD-HHmmss`（重名追加 `.2` 等）再开新文件。仍是**同步写文件**（高并发可能阻塞事件循环，技术债仍在）；**纯异步文件写入未实现**。`server.ts`/`routes/index.ts` 不直接写文件，统一走 pino。`cleanup-jobs.ts` 对已轮转旧文件异步 gzip（>1h）并按 `logRetentionDays`（默认 30）删除。

24. **避免无 rotation/无 per-entry 审计**：结构化日志 + 审计表。
    - 现状：rotation 已实现（见 B.23）；结构化日志 pino JSON；审计表 `audit_log` 存在，另有 `entry_versions`/`entry_backups` 记录条目历史/备份；`cleanup-jobs.ts` 清理过期审计（默认 30 天，`logRetentionDays` 可配置）。是否对每个条目所有变更都写审计，未逐项验证。

25. **`channel` 字段语义需明确**（glossary vs plain），避免歧义。
    - 现状：`ledger` 现行字段为 `origin`（`run-translation.ts` 写 `'free'`/`'reused'`；导入路径 `task-import-service.ts` 写 `'reused'`/`'imported'`/`null`）。旧 `channel` 仅迁移兼容：`migrations.ts:434` 起优先读 `origin`，否则回退旧 `channel`，并把旧 `channel='pending'` 清理（`channelPendingCleared`）。旧经验仍可作为字段语义应显式命名的历史教训。

### 其他

26. **`term_gate` 硬编码 adult 术语映射矛盾**（cock 同时出现在接受与错误列表）。
    - 现状：**旧硬编码已不在当前源码**（`src` 中 `grep` 未检出 `term_gate` 硬编码映射）；门禁索引由 `glossary` 快照派生；术语数据驱动。保留“数据驱动避免硬编码冲突”的历史教训。

27. **Passthrough 启发式 `/^[A-Z][a-zA-Z]+$/` 误判**；改为术语表确认。
    - 现状：同 B.11——该启发式在当前 `src` 未检出；现行入口 `classifyEntryText`（`src/domain/text/rules.ts`）按注册规则跳过 numeric/code/id/command 等，术语确认依赖 `glossary` 与术语服务，而非大写词启发式。旧教训保留。

## C. 旧版未实现但新版已实现的能力（现状更正）

- **多文件单任务**：旧版未实现，**现行已实现 ZIP 导入**——`POST /tasks/import-zip`（`src/presentation/http/routes/task-import-routes.ts:64`）调用 `processZipBuffer`（`src/application/format/zip.ts`），manifest `format: 'zip'` 带 `files` 列表，支持一个任务多文件。
- **跨任务全局术语**：旧版未实现，**现行已实现**——`glossary` 以 `task_id=''` 表示全局（部分查询兼容 `NULL`/空串），任务级行以 `task_id=<任务id>` 区分；运行时快照 `run-translation.ts:324-347` 执行 `SELECT term, kind, target FROM glossary WHERE task_id = '' OR task_id=? ORDER BY (task_id=?) DESC`（5s TTL），按 term 精确去重、任务级覆盖全局；任务导入时由 `task-import-service.ts:114-141` 从全局派生并保留 `target_source`/`target_node_id`/`reviewed_at` 溯源；`cleanup-jobs.ts` 清理任务级孤儿行时保留全局行。设计细节见 [31-glossary-rules.md](../design/31-glossary-rules.md)（§4.4 作用域与运行期快照缓存）。术语归一化/聚类同样已实现（见 B.20）。

## D. 旧“更新建议”的核对结果（历史建议 → 现状）

| 旧更新建议 | 现状核对 |
|---|---|
| 存储：SQLite WAL + 流式 + 索引（B.2/B.3） | WAL 与索引已实现；批量事务已实现；**流式 JSON 解析未实现**（B.3） |
| 调度器：Google 并发 ≤4、per-IP 限流、失败冷却 30s（B.1/B.16/B.7） | 无 Google 专用 ≤4 硬编码；现行节点 `max_concurrent` + AIMD/globalBudget；代理 per-IP 令牌桶（默认 10/s、burst 20）；失败冷却默认 30s（`failures>=3` 升到 ≥5min），`quota_exhausted` 12h，`rate_limited` 配对 60s |
| 术语：单一数据源 + 数据驱动（B.18/B.19） | 已实现：`glossary` 单表 + 全局/任务级作用域 + `normalized_key`/`cluster_id` + 归一化/聚类；见 [31-glossary-rules.md](../design/31-glossary-rules.md) |
| 日志：异步 + rotation + 审计表（B.23/B.24） | rotation 与 `audit_log` 已实现；**异步文件写入未实现**（仍同步 `writeSync`） |
| 调试开关与卡点：避免 advisory 状态（B.8） | 现行状态持久化于 SQLite，`cleanup-jobs.ts` 崩溃恢复；不依赖旧 advisory 文件 |
