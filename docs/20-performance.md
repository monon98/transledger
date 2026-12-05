# 20. 性能与压测

## 基线
- SQLite WAL + busy_timeout 5000ms
- 批量翻译：节点 maxChars ~80% 阈值拼接
- QBS 初始值 1

## 压测场景
- 10^4 条目：内存预算 < 256MB，完成时间 < 5min（单免费节点）
- 10^5 条目：分批 claim，内存稳定
- 10^6 条目：需流式读取 + LRU 缓存（待实现）

## 优化点
- 批量写入 ledger（事务）
- fsync 调优：checkpoint 间隔 1000 条
- LRU 缓存术语表（待实现）

## 报告
- tests/perf/ 目录预留，待添加 vitest bench
