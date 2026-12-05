# 模块：Checkpoint

**职责**：断点快照。

- 原子写入（temp + rename）。
- 校验 checksum；不一致回退上一个有效。
- 恢复：以 ledger 为准重建进度。

**测试**：integration/application/checkpoint.
