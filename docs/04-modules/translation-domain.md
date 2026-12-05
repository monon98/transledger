# 模块：TranslationDomain

**职责**：纯领域逻辑，无 IO 依赖。

- `Entry` 值对象：`{ id, source, context?, placeholders[], kind }`
- `TranslationResult`：`{ entryId, target, node, confidence, timestamp, version }`
- `TranslationJob`：一组 Entry 的翻译执行单元（可切片）。
- 纯函数：`classifyEntry(text) -> EntryKind`、`maskTerms(text, glossary) -> masked`、`unmaskTerms(text, map) -> restored`、`validateResult(result) -> boolean`。

**测试**：unit/domain/translation。
