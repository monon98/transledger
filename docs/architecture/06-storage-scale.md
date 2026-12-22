# 06 · 存储策略（高规模）

现状基线：2026-12-22（HEAD e621eca）

## 规模目标（历史设计目标，未实测）

> 旧文列出的规模为设计目标，不是实测结果；当前没有性能压测数据背书（见 [20-performance.md](20-performance.md)）。

- 旧目标：条目 10⁵~10⁷；字符 10⁸~10⁹。对应设计意图是避免全量 JSON 解析、内存全载、单文件 IO 瓶颈、O(n) 扫描。**未验证**。
- 现状能力：主存储为单个 SQLite 数据库（`node:sqlite`，WAL），条目原文/译文保存在 `ledger.source`/`ledger.target`；未实现流式 JSON 解析、内容寻址/冷存储、通用 LRU。高规模目标是否可达未验证。

## 表结构（`MIGRATION_SQL` 实测 15 张）

`src/infrastructure/storage/migrations.ts` 的 `MIGRATION_SQL` 定义当前 15 张表：

| 表 | 说明/关键点 |
|---|---|
| `tasks` | 任务元数据与状态（`status` 等；`tasks.run_started_at`/`run_finished_at` 由 ensureColumns 补列） |
| `queue` | 待翻译队列，主键 `(task_id, idx)`；`priority`、`preferred_node`、`avoid_node`、`status` |
| `ledger` | 条目账本，主键 `(task_id, idx)`；含 `source_hash`、`source`、`target`、`origin`、`node_id`、`attempts`、`error`、`duration_ms`、`state`、`state_reason`、`validate_sig` 等 |
| `checkpoint` | 任务阶段进度（`task_id` 主键、`stage`、`data`、`checksum`、`updated_at`） |
| `nodes` | 翻译节点配置与运行统计字段（enabled、priority、max_chars、max_concurrent、adult、batch 等） |
| `audit_log` | 审计日志表 |
| `glossary` | 术语表，主键 `(term, task_id)`；`task_id=''` 为全局行；含 `kind`、`target`、`retranslate`、`count`、`source`、`normalized_key`、`cluster_id`、`target_source`、`target_node_id`、`reviewed_at` 等 |
| `proxy_endpoints` | 代理端点配置（`username`/`password` 列由 ensureColumns 补） |
| `proxy_subscriptions` | 代理订阅 |
| `proxy_settings` | 代理设置 |
| `entry_versions` | 条目历史版本 |
| `entry_backups` | 条目备份 |
| `artifacts` | 导出产物记录 |
| `app_settings` | 应用配置键值 |
| `glossary_translate_jobs` | 术语批量翻译任务 |

- **没有 `process_log` 表**（旧文如此列出为过时）。旧日志不写 SQLite；日志落轮转文件并输出到 stdout。
- `glossary_new` 不是常驻表：它只在 `upgradeGlossaryPk()`（`migrations.ts:313-327`）中临时重建并随后 `RENAME` 为 `glossary`，不计入表数。
- 版本化迁移：`PRAGMA user_version` 记录 `MIGRATIONS` 版本（v1…v8）；`runMigrations` 顺序为 `ensureColumns → MIGRATION_SQL → ensureColumns → seedDefaults → MIGRATIONS`。迁移要点：v2 增 `ledger.state/state_reason`；v3 拆分 `untranslatable → kept_original/gate_failed`；v4 增 `gate_failed` 终态；v5 `artifacts.fingerprint`；v6 取消 `gate_failed` 终态；v7 回填 `glossary.normalized_key`；v8 增审计筛选索引。

### 主要索引（`MIGRATION_SQL` / v8 实测）

- `idx_ledger_task_idx(task_id, idx)`、`idx_ledger_task_hash(task_id, source_hash)`、`idx_ledger_task_state(task_id, state)`、`idx_ledger_task_state_done(task_id, state, (target IS NOT NULL AND target != ''))`
- `idx_queue_task_status(task_id, status)`
- `idx_versions_task_idx(task_id, idx)`、`idx_entry_backups_task(task_id)`、`idx_artifacts_task(task_id)`、`idx_artifacts_expires(expires_at)`
- `idx_tasks_status(status)`、`idx_tasks_created_at(created_at)`
- `idx_glossary_task_id(task_id)`、`idx_glossary_normalized_key(normalized_key)`
- `idx_nodes_priority(priority DESC, id ASC)`
- `idx_audit_created(ts)`；v8 另加 `idx_audit_task_ts(task_id, ts DESC, id DESC)`、`idx_audit_action_ts(action, ts DESC, id DESC)`
- `idx_glossary_translate_jobs_status(status, started_at DESC)`

## 分层存储：现状与目标

| 层 | 现状（已验证） | 目标/未实现 |
|---|---|---|
| 元数据/状态 | SQLite 15 张表（见上），WAL | — |
| 账本 `ledger` | SQLite 表 + 索引；翻译运行以事务写结算状态；历史/备份在 `entry_versions`/`entry_backups` | 旧文“追加式”仅可作设计意图；代码中存在更新结算与迁移，不是严格只追加 |
| 队列 `queue` | SQLite 表；主键 `(task_id, idx)`；`enqueueMany` 单事务；`claimNext` 按 `priority DESC, idx` 取 1 行并置 `claimed`；运行期 `claimBatch` 预读 `LIMIT 200` pending 行，按批置 `claimed` | 未见 keyset/游标分页；旧文“分页/游标 claim”仍未实现 |
| 大文本/源文件 | 条目文本存 SQLite（`ledger.source/target`、队列相关表）；ZIP 任务输入源文件按需落盘（`data/tasks`/`data/work`） | 内容寻址（hash→文件）和 FS 分片**未实现**（`src` 中未见） |
| 术语 | SQLite `glossary` 表，含全局/任务级作用域、`normalized_key`/`cluster_id`；运行时快照 5s TTL（`run-translation.ts:324-347`） | 旧文“JSON 导出”未见专门导出实现；离线导出仅面向上游传入的 ledger 行（见 [21-duckdb.md](21-duckdb.md)） |
| 日志 | pino JSON → stdout + 同步轮转文件（默认单文件 10MB）；旧文件由 `cleanup-jobs.ts` 异步 gzip（>1h）并删除（>30 天，`logRetentionDays` 可配置） | 无 SQLite 日志表；无异步文件写入 |
| 分析/导出 | 仅离线函数 `exportLedgerForDuckDb` 生成 JSONL+SQL；无 HTTP/CLI 接线、无自动触发 | DuckDB 执行/Parquet 未实现、未验证；详见 [21-duckdb.md](21-duckdb.md) |

## 关键设计（状态标注）

| 设计点 | 状态 | 证据/说明 |
|---|---|---|
| WAL 模式 | ✅ 已实现 | `src/infrastructure/storage/db.ts` `openDb`：`new DatabaseSync(path)` 后 `PRAGMA journal_mode = WAL`、`busy_timeout = 5000`、`foreign_keys = ON`、`synchronous = NORMAL`、`cache_size = -65536`（约 64MB）、`temp_store = MEMORY` |
| 批量事务 | ✅ 已实现 | `run-translation.ts` 结算用 `BEGIN IMMEDIATE`；`validate-all.ts` 按 100 行分块事务；`task-import-service.ts` 多处 `runInTransaction`；`queue.ts` `enqueueMany` 用 `BEGIN/COMMIT`；`createStorage` 迁移在事务内（异常 ROLLBACK） |
| 索引 | ✅ 已实现 | 见上“主要索引” |
| SQLite 主存储 + JSON 导出 | ⚠️ 部分 | SQLite 主存储为真；JSON 导出仅 `duckdb-export.ts` 离线函数（JSONL+SQL），未接 HTTP/CLI |
| 权威状态机 | ✅ 已实现 | 条目状态在 `ledger.state`/`state_reason`，任务在 `tasks.status`，队列在 `queue.status`；`audit_log`/`entry_versions`/`entry_backups` 持久化；不依赖 advisory 状态文件 |
| 任务队列按任务 id | ✅ 已实现 | `queue` 主键 `(task_id, idx)`；领取均带 `task_id` 条件 |
| WAL checkpoint | ✅ 部分/已实现 | `run-translation.ts:1152` 在 `await Promise.all(workers)` 后调用 `checkpointWal(storage.db)` → `PRAGMA wal_checkpoint(PASSIVE)`；`storage.ts` `close()` 先 `PRAGMA wal_checkpoint(TRUNCATE)` 再 `PRAGMA optimize` 再 `db.close()`。**没有**每 1000 条周期 checkpoint 的代码 |
| 崩溃恢复 | ✅ 已实现 | `src/runtime/daemon/cleanup-jobs.ts` `runCleanup`：对 `listRunningTaskIds` 的任务 `setTaskStatus(..., 'pending')` + `resetClaimedQueue(db, taskId)`（claimed 回 pending），并记录 `crash recovery: task ... reset from running to pending` |
| 有界缓存（LRU） | ⚠️ 仅特定缓存，无通用 LRU | 仅有 `ops-routes.ts:576-623` 日志读取缓存 `logsCache`：上限 32、按插入序 FIFO 淘汰（命中不刷新，并非 LRU）。另有 `validate-all.ts:117` `classifyCache`（>10000 时整表 `clear()`）、`run-translation.ts:324-347` 术语快照 5s TTL（内容不变复用）。未见通用 LRU 实现；`siblingReuseCache` 为无上限 `Map`（见 [20-performance.md](20-performance.md)） |
| 异步进程（async spawn） | ✅ 已实现（watchdog） | `src/runtime/watchdog/watchdog.ts` 使用异步 `spawn(process.execPath, ['dist/runtime/daemon/server.js'], { stdio: 'inherit', env })`；`src` 中未见 `spawnSync` |
| Watchdog argv 数组 | ✅ 已实现 | 同上，脚本路径作为数组第二元素传入，不按空白拆分；`MAX_RESTARTS=10`、2s 间隔、退出码 0 结束 |
| 分页/游标 claim | ⚠️ 未实现 | 单行 `claimNext`（`LIMIT 1`）与 `claimBatch` 窗口 `LIMIT 200`，无 keyset 分页 |
| 内存预算/LRU 热点 | ⚠️ 未见/规划 | 未见通用 LRU 或统一内存预算机制（`TRANSLATE_MEM_*` 环境变量另见 `env.ts`，与缓存容量控制不是同一实现） |
| 内容寻址（hash→文件） | ⚠️ 未实现 | 未见 hash→文件存储；条目文本在 SQLite |
| 流式 JSON 解析 | ⚠️ 未实现 | 导入用 `readFileAsync` 后 `JSON.parse`（manifest/template）或 ZIP buffer 解析；CLI `src/presentation/cli/run.ts:36` 用 `readFileSync(...).split(/\r?\n/)`。只有日志读取使用 `fs.createReadStream` + `readline`（`ops-routes.ts:586-688`，含 `.gz` gunzip 与 4MB tail 窗口），这不等于条目 JSON 流式解析 |
| 冷存储归档 | ⚠️ 未实现 | `src` 中未见冷存储/归档实现 |
| 多文件单任务 | ✅ 已实现 | `POST /tasks/import-zip`（`task-import-routes.ts:64`）→ `processZipBuffer`（`src/application/format/zip.ts`），manifest `format: 'zip'` 带 `files` 列表 |

### 限制与约束

- 规模目标（10⁵~10⁷ 条目）为设计目标，未压测；当前实现以单 SQLite 库为主，未实现内容寻址、通用 LRU、流式 JSON 解析，高规模下可能遇到内存与 IO 瓶颈（未验证）。
- `node:sqlite` 是同步 API，所有 DB 操作在事件循环内执行；WAL + `busy_timeout=5000`，高并发写入仍可能 `SQLITE_BUSY`（代码未见自动重试逻辑）。
- 日志文件同步写（`writeSync`）可能阻塞事件循环；轮转已实现，异步文件写入未实现。旧日志的 gzip/删除是异步文件操作且仅针对已轮转关闭的旧文件。
- 日志读取缓存是 `logsCache` 专用 FIFO(32)，不能当作通用 LRU 使用。

## 一致性

- 翻译结算在显式事务内批量写 `ledger`（`run-translation.ts` 约 :662 起 `BEGIN IMMEDIATE`，成功 `COMMIT`）；状态以 `ledger.state/state_reason` 为准。
- 任务导入阶段进度写入 `checkpoint` 表：生产路径走 `src/infrastructure/storage/repositories/checkpoint.ts` 的 `upsertCheckpoint(db, taskId, stage, dataText, now)`（`checksum` 写空串），调用点包括 `src/presentation/http/routes/index.ts` 的导入处理器（`importing`）、`task-import-service.ts:455/478`（`imported`/`import-error`）、`task-import-routes.ts:170`；进度读取见 `task-import-routes.ts:161`、`tasks-routes.ts:299`。**未见 `ledger` 写入与 `checkpoint` 写入处于同一事务的代码保证**（旧文所称“同一事务、先 ledger commit 再 checkpoint upsert”未找到对应证据，不应作为现状）。
- 崩溃恢复以 SQLite 中的持久状态为准：`cleanup-jobs.ts` 启动清理将 `running` 任务置回 `pending`，并将对应 `claimed` 队列行复位为 `pending`；清理孤儿 `entry_backups`、任务级孤儿术语（保留全局 `task_id=''` 行）、过期产物/审计（审计默认保留 30 天）。

## 模块：Checkpoint（历史合并小节，按现状重写）

> 原“模块补充：checkpoint”来自 Round 4 整合（历史，见 [architecture-audit-archive.md](../audits/architecture-audit-archive.md)）；以下为按当前代码核对后的现状。

- **职责**：任务阶段进度快照（当前用于任务导入/术语分析阶段进度；不是独立文件存储）。
- **生产实现**：`checkpoint` 表 + `repositories/checkpoint.ts`：
  - `upsertCheckpoint(db, taskId, stage, dataText, now)` 写 `checksum=''`；
  - `getCheckpoint` / `getCheckpointData` 读取；`deleteCheckpointByTask` 清理（任务删除/清理时调用）。
- **校验实现**：`src/infrastructure/storage/checkpoint.ts` 另有 `saveCheckpoint`（写入前 `JSON.stringify` 并算 SHA-256 checksum）与 `loadCheckpoint`（重算 SHA-256，不一致 `throw new Error('checkpoint checksum mismatch')`；`CheckpointPayloadSchema` 校验 payload，schema 不合法返回 `data: null`）。**这两个函数当前仅被测试引用**（`tests/integration/checkpoint/recovery.test.ts`、`tests/integration/storage/storage.test.ts`、`tests/integration/http/schema-validation.test.ts`），生产路径未用它们计算/校验 checksum。
- **原子写入 temp + rename**：不适用（checkpoint 存于 SQLite 表，无独立文件 temp+rename）；旧文的“原子写入（temp + rename）”未实现。
- **校验不一致回退上一有效**：未实现。`loadCheckpoint` 在不一致时直接抛错，没有回退逻辑。
- **恢复**：`cleanup-jobs.ts` 将 `running` 任务置 `pending` 并复位 `claimed` 队列；条目进度/状态以 `ledger` 为准。
- **独立 CheckpointStore/Port**：未实现。
- **测试**：`tests/integration/checkpoint/recovery.test.ts`（另行引用见上）。

## 历史文档说明

- 原 storage/checkpoint 模块小节来自 Round 4 文档整合，其中旧表名（含不存在的 `process_log`）、无 rotation、LRU/流式/spawn 等状态描述已过时；现行以本页为准。Round 4/5 报告已归档为历史，见 [architecture-audit-archive.md](../audits/architecture-audit-archive.md)（`#round-4`、`#round-5`）。
- 旧文中的 `docs/21` 指向已废除的编号路径；DuckDB 现行说明见同目录 [21-duckdb.md](21-duckdb.md)。
