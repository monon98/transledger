# 06 · 存储策略（高规模）

## 规模目标

条目 10⁵~10⁷；字符 10⁸~10⁹。避免全量 JSON 解析、内存全载、单文件 IO 瓶颈、O(n) 扫描。

## 分层存储

| 层 | 技术 | 用途 |
|---|---|---|
| 元数据/状态 | SQLite (WAL) | 任务、checkpoint、节点、审计、索引 |
| 账本 | SQLite 表 `ledger` + 索引 | 追加写、按 idx/id 查询、幂等 |
| 队列 | SQLite 表 `queue` | 状态机、批量 claim |
| 大文本/源文件 | FS (分片) + 内容寻址 | 避免 DB 膨胀 |
| 术语 | SQLite + JSON 导出 | 频率聚合、跨任务 |
| 日志 | 滚动文件 (pino) + 可选 SQLite | 追溯 |
| 分析/导出 | 可选 DuckDB/Parquet | 离线报表 |

## 关键设计

- WAL 模式：并发读 + 单写，fsync 控制（每 N 条或定时）。
- 批量事务：每批 N 条在一个事务内写入。
- 索引：`ledger(taskId, idx)`、`ledger(taskId, sourceHash)`、`queue(taskId, status)`。
- 流式读取：源文件用流式 JSON 解析，不全量加载。
- **权威状态机**：pipeline 状态（Prepare/Translate/QA/Merge/Finalize）持久化于 SQLite，checkpoint 可恢复；避免 advisory-only 状态文件。
- **任务队列按任务 id** 去重/依赖，而非按类型。
- **有界缓存**：术语/翻译缓存使用 LRU + 容量上限 + 数据变更失效，避免无界内存增长。
- **异步进程**：编排器使用 async spawn + 超时，避免 `spawnSync` 阻塞；Watchdog 使用 argv 数组传参，避免按空白拆分。
- 分页/游标：队列 claim 用 keyset pagination。
- 内存预算：worker 仅持有当前批次；LRU 缓存热点术语。
- 避免 JSONL 解析瓶颈：账本主存 SQLite；保留 JSONL 导出用于兼容/备份。
- 内容寻址：大文本按 hash 存文件，DB 只存 hash+指针。
- 归档：已完成任务 ledger 可导出 Parquet 并冷存储。

## 一致性

ledger 写入与 checkpoint 在同一事务（先 ledger commit，再 checkpoint upsert）。崩溃恢复以 ledger 为准。
