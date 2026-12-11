# 08 · 术语管理

## 术语类型

| 类型 | 处理 | 示例 |
|---|---|---|
| 专有名词/人名/地名 | 保留原文 (keep_english) | Meredith, Elara |
| 缩写 | 保留原文 | HP, OK |
| 技术术语 | 保留原文 | PIXI, renderer |
| 固定译文 | 按 fixed_renderings 翻译 | HP → 生命值（仅 fixed 中） |
| 公用术语 | 自动抽取 → 候选 → 确认 → 提升 | - |

## 自动抽取

- N-gram 统计（1-3 gram），频率过滤（min-freq）。
- 人名识别：大写开头 + 非常见词。
- 多词组合：空格分隔专有名词短语。
- 自动分类 → keep_english / candidate。

## 跨任务提升（未实现）

- 文档描述的 ≥2 任务确认、frequency 阈值、global_term 提升、`work/shared/global_terms.json` **未实现**（代码无 promote/global_terms）。
- 当前术语按 `(term, task_id)` 存储，`task_id=''` 为默认/全局；无自动提升流程。

## 术语闸门

翻译后校验：keep_english 术语不得被译成中文；fixed_renderings 必须按固定译文。不通过 → 自动修复或标记 QA 失败。

## 避坑对应

- **单一数据源**：术语仅存于 SQLite `glossary` 表（按 scope: task/profile/global），导出 JSON 仅作兼容；避免 never_names/keep_in_source/fixed_renderings 多文件重叠。
- **数据驱动**：adult/术语映射不硬编码，profile 作用域可配置。
- **遮罩严格校验**：token 必须完整往返，位置式修复禁止。
- **术语归一化/聚类**：已实现（`src/application/term/term-normalizer.ts`、`src/domain/term/cluster.ts`、`normalize.ts`；DBSCAN 聚类、归一化、adaptive minCount 在 `candidate-extractor.ts`）。`glossary` 表通过迁移添加 `normalized_key`/`cluster_id` 等字段（见 `storage.ts` 迁移）。


## 术语翻译（已实现）
- `POST /glossary/:term/translate`：单术语 Google Translate 直连。
- `POST /glossary/:term/translate-single`：单术语翻译（指定）。
- `POST /glossary/translate-all`：批量术语翻译。
- `POST /glossary/:term/retranslate-affected`：重译受影响词条。
- 失败时无重试/配额控制；Google 直连可能被限流。

## 术语管理过滤（v2）

- 术语管理、检查翻译管理、重译词条管理不展示已删除或删除中的任务（`status='pending_delete'` 或记录不存在）。
- 任务管理页仍可见并显示状态。

## 自动需重译条件改进（v2）

- 术语门禁仅 fixed/keep 术语参与；candidate 不参与。
- whole-word 匹配（CJK 安全边界），避免子串误判；长术语优先于其子术语（最长匹配）。
- fixed 仅在 `translation != term` 且未被 keep 覆盖时生效。
- QA 门禁长度比例按 CJK 归一化长度计算，阈值 `0.15 ~ 8`。
- 候选术语提取对重复 token 序列（同一词重复 ≥3）、重复短语、超长短语（>6 词）进行过滤/折叠；去重基于规范化 key；含停用词短语提高阈值。
- 自动标记仅首次翻译（`isRetranslation === false`）；重译轮次不自动标记。
- 门禁失败记录 `retranslate_reason`（`term`/`qa`/`term+qa`/`none`）到 ledger。

## 限制与约束
- 跨任务提升/全局术语库未实现。
- 术语表名 `glossary`（非 `terms`）。
- 术语翻译直连 Google Translate，无代理/重试；可能失败。

术语可在 Web UI 查看/确认/拒绝/提升，支持批量操作。

## 模块补充：glossary-domain（合并自 `docs/design/modules/glossary-domain.md` · Round4 文档整合）

## 模块：GlossaryDomain

**职责**：术语纯逻辑（部分实现）。

- 术语 kind（DB）：`keep`、`fixed`、`candidate`（文档中的 keep_english/fixed_rendering 为设计名）。
- 术语条目（DB）：`{ term, kind, target, task_id, retranslate, count, created_at, normalized_key, cluster_id }`。
- 纯函数/模块：
  - `src/application/term/candidate-extractor.ts`：`extractCandidateTerms`
  - `src/application/term/term-normalizer.ts`：`processTerms`, `normalizeTermKey`
  - `src/domain/term/normalize.ts`、`cluster.ts`
- 未实现：`promoteTerm` 跨任务提升、`applyGlossary` 翻译后术语闸门。
- 测试：`tests/unit/term/term-normalize.test.ts`、`cluster-enhanced.test.ts`、`term-gate.test.ts`。
