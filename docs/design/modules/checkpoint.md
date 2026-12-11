# 模块：Checkpoint

**职责**：断点快照（部分实现）。

- 原子写入（temp + rename）：⚠️ 未见显式实现。
- 校验 checksum；不一致回退上一个有效：⚠️ 未见显式实现。
- 恢复：以 ledger 为准重建进度：✅ server runCleanup + 任务状态。
- 未实现：独立 CheckpointStore/Port。
- 测试：`tests/integration/checkpoint/recovery.test.ts`。