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

## 跨任务提升

- 术语在 ≥2 任务出现 → confirmed。
- frequency ≥ 阈值 → high_frequency。
- confirmed + high_frequency → 提升为 global_term，新任务自动加载。
- 全局术语库：`work/shared/global_terms.json`。

## 术语闸门

翻译后校验：keep_english 术语不得被译成中文；fixed_renderings 必须按固定译文。不通过 → 自动修复或标记 QA 失败。

## 避坑对应

- **单一数据源**：术语仅存于 SQLite `terms` 表（按 scope: task/profile/global），导出 JSON 仅作兼容；避免 never_names/keep_in_source/fixed_renderings 多文件重叠。
- **数据驱动**：adult/术语映射不硬编码，profile 作用域可配置。
- **遮罩严格校验**：token 必须完整往返，位置式修复禁止。
- **术语归一化/聚类**：旧版仅设计未实现；新版 v1 不实现，如需在 M5 决策，避免悬空设计。

## UI 管理

术语可在 Web UI 查看/确认/拒绝/提升，支持批量操作。
