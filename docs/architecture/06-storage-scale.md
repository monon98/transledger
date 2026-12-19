# 06 · 存储策略（高规模）

## 规模目标

条目 10⁵~10⁷；字符 10⁸~10⁹。避免全量 JSON 解析、内存全载、单文件 IO 瓶颈、O(n) 扫描。

## 分层存储

| 层 | 技术 | 用途 |
|---|---|---|
| 元数据/状态 | SQLite (WAL) | 任务、checkpoint、翻译节点、审计、索引 |
| 账本 | SQLite 表 `ledger` + 索引 | 追加写、按 idx/id 查询、幂等 |
| 队列 | SQLite 表 `queue` | 状态机、批量 claim |
| 大文本/源文件 | FS (分片) + 内容寻址 | 避免 DB 膨胀 |
| 术语 | SQLite + JSON 导出 | 频率聚合、跨任务 |
| 日志 | 滚动文件 (pino) + 可选 SQLite | 追溯 |
| 分析/导出 | 可选 DuckDB/Parquet | 离线报表 |

## 关键设计（状态标注）

| 设计点 | 状态 | 说明 |
|---|---|---|
| WAL 模式 | ✅ 已实现 | `openDb` 设置 `PRAGMA journal_mode = WAL` |
| 批量事务 | ✅ 已实现 | 调度器/worker 批量写入 |
| 索引 | ✅ 已实现 | `idx_ledger_task_idx`、`idx_ledger_task_hash`、`idx_queue_task_status`、`idx_versions_task_idx`、`idx_entry_backups_task` |
| SQLite 主存储 + JSON 导出 | ✅ 已实现 | ledger/checkpoint/queue/tasks/glossary/proxy/entry_versions/entry_backups |
| 权威状态机 | ✅ 已实现 | pipeline 状态持久化 + checkpoint |
| 任务队列按任务 id | ✅ 已实现 | queue PK `(task_id, idx)` |
| 有界缓存 (LRU) | ⚠️ 未实现/规划 | 代码未见 LRU 容量控制 |
| 异步进程 (async spawn) | ⚠️ 未实现/规划 | 代码使用同步 spawn? 未见 |
| Watchdog argv 数组 | ⚠️ 未实现/规划 | 未见 argv 数组传参 |
| 分页/游标 claim | ⚠️ 部分 | queue claim 未见 keyset pagination 实现 |
| 内存预算/LRU 热点 | ⚠️ 未实现/规划 |  |
| 内容寻址 (hash→文件) | ⚠️ 未实现/规划 | 大文本仍存 DB/内存，未见内容寻址 |
| 流式 JSON 解析 | ⚠️ 未实现/规划 |  |
| DuckDB/Parquet 归档 | ⚠️ 部分 | `duckdb-export.ts` 提供导出入口，详见 docs/21 |
| 冷存储归档 | ⚠️ 未实现/规划 |  |

### 限制与约束
- 规模目标 (10⁵~10⁷ 条目) 为设计目标，当前实现以 SQLite 为主，未实现内容寻址/LRU/流式解析，高规模下可能内存与 IO 瓶颈。
- WAL + busy_timeout=5000ms；高并发写入可能 `SQLITE_BUSY`，需重试。
- `node:sqlite` 同步 API，所有 DB 操作在事件循环内执行。

## 一致性

ledger 写入与 checkpoint 在同一事务（先 ledger commit，再 checkpoint upsert）。崩溃恢复以 ledger 为准。

## 模块补充：storage（合并自 `docs/design/modules/storage.md` · Round4 文档整合）

## 模块：Storage

**职责**：持久化抽象。

- `Storage` Port：KV/文档/账本。
- 实现：`node:sqlite`（同步 API，WAL + busy_timeout 5000ms + foreign_keys）+ FS。
- 账本追加式；索引支持；**无流式读取**（未实现）。
- 表：tasks, ledger, entry_versions, entry_backups, glossary, nodes, proxy_subscriptions, proxy_endpoints, audit_log, process_log。
- 迁移：`ALTER TABLE ... ADD COLUMN` 兼容旧库。
- 未实现：LRU 缓存、内容寻址、异步 spawn、JSONL 导出自动。
- 测试：`tests/integration/storage/storage.test.ts`。

## 模块补充：checkpoint（合并自 `docs/design/modules/checkpoint.md` · Round4 文档整合）

## 模块：Checkpoint

**职责**：断点快照（部分实现）。

- 原子写入（temp + rename）：⚠️ 未见显式实现。
- 校验 checksum；不一致回退上一个有效：⚠️ 未见显式实现。
- 恢复：以 ledger 为准重建进度：✅ server runCleanup + 任务状态。
- 未实现：独立 CheckpointStore/Port。
- 测试：`tests/integration/checkpoint/recovery.test.ts`。
