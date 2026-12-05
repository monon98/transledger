# 模块：Storage

**职责**：持久化抽象。

- `Storage` Port：KV/文档/账本。
- 实现：SQLite (WAL) + FS + 可选 JSONL 导出。
- 账本追加式；索引支持；流式读取。

**测试**：integration/storage.
