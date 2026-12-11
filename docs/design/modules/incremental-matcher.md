# 模块：IncrementalMatcher

**职责**：增量匹配（部分实现）。

- 输入：新源文件 + 已有输出/账本。
- 输出：`{ toTranslate[], reused[], changed[], removed[] }`（实现仅 reused/toTranslate）。
- 匹配键：内容哈希（source text hash）+ id；**无 fuzzy**（exact only）。
- 迁移 reused 译文到新任务 ledger（channel='reused'）。
- 未实现：changed/removed 检测、fuzzy 匹配、preview 端点。
- 相关：`src/application/incremental/matcher.ts`、`src/infrastructure/storage/entry_versions`（routes 中 retranslate/retranslate-marked/retranslate-versions）。
- 测试：`tests/unit/incremental/matcher.test.ts`、`scenario.test.ts`。