# 模块：GlossaryDomain

**职责**：术语纯逻辑（部分实现）。

- 术语 kind（DB）：`keep`、`fixed`、`candidate`（文档中的 keep_english/fixed_rendering 为设计名）。
- 术语条目（DB）：`{ term, kind, target, task_id, retranslate, count, created_at, normalized_key, cluster_id }`。
- 纯函数/模块：
  - `src/application/term/candidate-extractor.ts`：`extractCandidateTerms`
  - `src/application/term/term-normalizer.ts`：`processTerms`, `normalizeTermKey`
  - `src/domain/term/normalize.ts`、`cluster.ts`
- 未实现：`promoteTerm` 跨任务提升、`applyGlossary` 翻译后术语闸门。
- 测试：`tests/unit/term/term-normalize.test.ts`、`cluster-enhanced.test.ts`、`term-gate.test.ts`。