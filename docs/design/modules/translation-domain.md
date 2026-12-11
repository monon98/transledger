# 模块：TranslationDomain

**职责**：纯领域逻辑，无 IO 依赖（部分实现）。

- `Entry` 值对象：`{ id, source, context?, placeholders[], kind }`
- `TranslationResult`：`{ entryId, target, node, confidence, timestamp, version }`
- `TranslationJob`：一组 Entry 的翻译执行单元（可切片）。
- 纯函数：
  - `classifyEntry(text) -> EntryKind`（`src/domain/translation/classify.ts`）
  - `maskTerms(text, glossary) -> masked` / `unmaskTerms`（`mask.ts`）
  - `validateResult(result) -> boolean`（`validate.ts`）
- 未实现：`maskTerms` 严格校验 maybe; QualityGate 未实现。
- 测试：`tests/unit/text/special.test.ts`、`tests/unit/quality/qa-gate.test.ts`。