# 07 · 增量翻译与任务场景

## 任务创建场景

1. **全新文本**：正常流程（classify → terms → translate → QA → merge）。
2. **基于已有任务的新文本**：先从已有任务生成已翻译文本，然后走场景 3。
3. **新文本 + 已翻译文本**：额外解析已翻译词条，正式翻译前迁移已翻译内容。
4. **导入已翻译文本 + 手动标记**：用户导入一个已翻译的文本，手动标记哪些条目需要重新翻译；仅对标记部分执行翻译，其余复用。支持用户对部分条目再次翻译标记。

### 场景 3 流程

```
新源文件 S_new + 已翻译文件 T_old
   │
   ▼
IncrementalMatcher
   ├── 解析 T_old 的译文映射 (source hash → target)
   ├── 计算 S_new 每条 source hash
   ├── 匹配：
   │     hash 相同 → reused（复用译文，迁移）
   │     id 相同 hash 不同 → changed（重新翻译，保留旧译文为参考）
   │     仅新源 → toTranslate
   │     仅旧输出 → removed（记录，不删输出，标记 orphan）
   └── 迁移 reused 译文到新任务 ledger
   │
   ▼
仅翻译 toTranslate/changed；合并 reused + 新译文 → 最终输出
```

### 场景 2 → 3 转换

基于已有任务：调用 `exportTranslated(task)` 生成已翻译文本文件（source+target），再按场景 3 处理。

## 增量匹配策略

- `hash`（默认）：source text SHA-256。
- `fuzzy`：相似度 ≥ 阈值视为相同。
- `id-only`：仅按 id。

## 任务完成与清理

- 任务完成后可清理过程文件（queue/checkpoint/中间文件）。
- 清理前 **必须生成已翻译文本**（最终输出文件）。
- 删除任务时 **强制用户导出一份已翻译文件**（UI 弹窗确认 + 导出按钮），未导出不可删除。

## 增量预览

UI 提供 `incremental/preview`：展示 toTranslate/reused/changed/removed 计数与样例。
