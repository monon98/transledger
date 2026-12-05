# 模块：IncrementalMatcher

**职责**：增量匹配。

- 输入：新源文件 + 已有输出/账本。
- 输出：`{ toTranslate[], reused[], changed[], removed[] }`。
- 匹配键：内容哈希（source text hash）+ id；支持 fuzzy。
- 迁移 reused 译文到新任务 ledger。

**测试**：integration/application/incremental.
