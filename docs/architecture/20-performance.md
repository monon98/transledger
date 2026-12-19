# 20. 性能与压测

## 基线
- SQLite WAL + busy_timeout 5000ms
- 批量翻译：翻译节点 maxChars ~80% 阈值拼接
- QBS 初始值 1

## 压测场景
- 10^4 条目：内存预算 < 256MB，完成时间 < 5min（单免费翻译节点）
- 10^5 条目：分批 claim，内存稳定
- 10^6 条目：需流式读取 + LRU 缓存（待实现）

## 状态标注
- SQLite WAL + busy_timeout 5000ms：✅ 已实现
- 批量翻译 maxChars 80%：✅ 已实现（scheduler.assembleBatch）
- LRU 缓存术语表：❌ 未实现
- 流式读取：❌ 未实现
- fsync 调优/checkpoint 间隔 1000 条：⚠️ 未见显式实现
- 性能测试：`tests/perf/basic.test.ts`、`bench.test.ts` 存在，但大规模场景未覆盖

## 限制与约束
- `node:sqlite` 同步 API；高并发 DB 操作可能阻塞事件循环。
- 无 LRU/流式读取，大规模（10^6）场景可能内存/IO 瓶颈。
- 批量写入 ledger（事务）
- fsync 调优：checkpoint 间隔 1000 条
- LRU 缓存术语表（待实现）

## 报告
- tests/perf/ 目录预留，待添加 vitest bench
