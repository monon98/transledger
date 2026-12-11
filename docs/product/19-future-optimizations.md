# 未来优化点（Future Optimizations）

## 1. 重译与原版本对比（Retranslation Diff）

- **状态**：部分实现。`entry_versions` 表记录历史译文；`/tasks/:id/versions` 提供版本列表与选择；`retranslate-marked` 重译标记词条。无独立 `retranslate-diff` 端点/UI diff 视图。
- **剩余**：UI diff 视图、采纳/回滚。
- **优先级**：中（体验优化）。

## 2. 术语生成自动翻译（Term Auto-Translate）

- **状态**：部分实现。`config/default.json` 的 `termAutoTranslate` 开关；开启时对无译文术语直连 Google Translate 生成译文（最多 50 个候选）。
- **限制**：仅 Google 直连，无代理/重试；开关读取方式脆弱（globalThis/config 文件）。
- **优先级**：低（可选增强）。
