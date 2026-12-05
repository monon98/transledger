# 模块：GlossaryDomain

**职责**：术语纯逻辑。

- 术语类型：`keep_english`、`fixed_rendering`、`candidate`、`rejected`。
- 术语条目：`{ term, type, aliases[], scope, frequency, taskCount, confirmed, variants[] }`。
- 纯函数：`extractCandidates(texts)`, `promoteTerm(term, stats)`, `applyGlossary(text, glossary)`。

**测试**：unit/domain/glossary。
