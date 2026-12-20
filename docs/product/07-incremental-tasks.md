# 07 · 增量翻译与任务场景

## 任务创建场景

1. **全新文本**：正常流程（classify → terms → translate → QA → merge）。
2. **基于已有任务的新文本**：先从已有任务生成已翻译文本，然后走场景 3。
3. **新文本 + 已翻译文本**：额外解析已翻译词条，正式翻译前迁移已翻译内容。
4. **导入已翻译文本 + 人工标记**：用户导入一个已翻译的文本，人工标记哪些条目需要重新翻译；仅对标记部分执行翻译，其余复用。支持用户对部分条目再次翻译标记。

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
   │     hash 相同但无 target → changed（重新翻译，不保留旧译文）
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

- `hash`（已实现）：source text SHA-256；`matchIncremental` 仅按 hash 匹配。
- `fuzzy`（未实现/规划）：相似度 ≥ 阈值视为相同。
- `id-only`（未实现/规划）：仅按 id。

### 匹配语义（以代码为准）
- hash 相同且旧条目有 target → `reused`（复用译文）。
- hash 相同但旧条目无 target → `changed`（重新翻译，**不保留**旧 target 引用）。
- 仅新源 → `toTranslate`。
- 仅旧输出 → `removed`（记录，不删输出，标记 orphan）。

### 限制
- 增量匹配仅 hash，不支持 ID/模糊匹配。
- 格式校验（kind）：复用候选还须通过格式 kind 匹配（防 JSON 结构译文误用到 txt 等异格式同文条目）；但基任务格式**未知时通配放行**——存量任务没有 `manifest.json`（无格式记录）时 `baseKinds` 为空，source_hash 精确命中已证明同一原文，不得默认仅放行 json 类（历史上该默认导致 txt 基任务复用命中被全过滤）。通配放行时导入日志记 `base task format unknown, allowing hash-exact reuse`。
- `changed` 不保留旧目标引用（旧文档描述有误）。
- 增量预览端点 `incremental/preview` **未实现**；当前无对应路由。

## 重新翻译链路（已实现）
- `entry_versions` 表记录历史译文版本（`task_id, idx, target, node_id, selected, created_at`）。
- 路由：
  - `POST /tasks/:id/retry-failed`：重置失败队列条目为 pending，失败台账 target 清空，保存旧译文为版本。
  - `POST /tasks/:id/retranslate-marked`：对 `ledger.retranslate=1` 的词条重新翻译（保留 source）。
  - `GET /tasks/:id/versions`（可选 `?managed=1`）：列出词条版本与当前译文。
  - `POST /tasks/:id/versions/:versionId/select`：选择版本替换当前译文并清理其余版本。
  - `POST /tasks/:id/versions/:idx/clear-selection`：清除版本选择。
  - `POST /ledger/:taskId/:idx/retranslate`：标记单条需重译。
- `retranslate-marked` 仅处理已标记词条；未标记不会重译。

## 崩溃恢复与延迟删除（server.ts runCleanup）
- 启动时执行 `runCleanup`：
  - 将状态为 `running` 的任务重置为 `pending`（崩溃恢复）。
  - 清理孤儿文件：`data/tasks/`、`data/output/` 中无对应 DB 记录的 `.json`。
- 延迟删除：状态 `pending_delete` 且 `delete_after <= now` 的任务，删除 DB 记录与文件（含 `data/work/:id`）。
- 定时每 5 分钟执行一次。
- 任务删除同时清理该任务的术语、版本、队列、台账与断点；每轮清理还会删除指向已不存在任务的孤儿任务级术语行（保留全局术语行）。
- 运行控制与状态门禁：开始翻译仅接受 `pending/paused/failed/done`（且术语分析已完成），把状态原子改成 `running` 后才异步启动 worker；运行中、导入中、已取消、待删除均不能重复启动或由旧 `/resume` 伪装成运行。暂停/取消只对真正运行中的任务登记停止请求，旧 `/resume` 返回 `use-run`；worker 在当前批次边界停止并回滚未完成的认领后才写入 `paused/cancelled`；若停止请求导致异常，也不会被误写成 `failed`。暂停全部只向运行中的任务发请求。`retry-failed`/`retranslate-marked` 同样只接受 `failed/done/pending/paused`，不覆盖已取消或待删除状态。
- 删除任务：正在导入 → 先取消导入并立即删除；`pending` 且无已翻译词条 → 立即删除；其余任务（已暂停、失败、完成、已取消，或 `pending` 但已有译文）先原子标记 `pending_delete`，再尽力生成最终 JSON 产物并登记到产物管理页，约 5 分钟后物理删除。运行中的任务必须先暂停并等待批次停止；已 `pending_delete` 不可重复删除。删除不会弹窗下载或删除最终产物文件，最终产物保留至保留期（默认 7 天），可在产物管理页下载/删除；导出失败也不会撤销删除标记。
- 删除中的任务（`pending_delete`）在术语管理、翻译审校、重译管理中不可见；任务列表仍可见并显示状态。

## 任务命名与产物命名（v2）

- 任务名默认：`{上传文件名}` + 序列化时间（ISO8601 去非法字符，如 `report.txt-20261207T083000`）；用户可覆盖。
- 产物名默认：`{原始文件名}.{语言后缀}`，语言后缀默认 `zh`（如 `report.txt.zh`）；用户可覆盖。

## 重译管理（v2）

- v2 历史口径：重译管理页仅展示 `entry_versions` 计数 >= 2 的 idx；首次翻译设为需重译但未产生第二版本的词条不出现。现行只展示待选择与需重译词条，支持服务端分页、全局分组计数与失败重试；展示与保留原文备份语义以 [34-entry-state-management.md](../design/34-entry-state-management.md)、[12-api.md](../design/12-api.md) 与现行实现为准。
- `GET /tasks/:id/retranslate-entries` 返回条件：`COUNT(entry_versions) >= 2`，字段含 `versionCount`；支持 `?includePendingDelete=false`（默认 false）。
- 自动设为需重译时记录 `retranslate_reason`（`term`/`qa`/`term+qa`/`none`），写入 ledger，便于分析。
- 增量匹配仅 hash；无模糊/ID 匹配。
- 重新翻译依赖 `entry_versions` 与 `retranslate` 标记，版本管理在 UI/手动调用。
- 崩溃恢复仅重置 running→pending，不恢复中途批次；需重新运行任务。

- 任务完成后可清理过程文件（queue/checkpoint/中间文件）。
- 清理前 **必须生成已翻译文本**（最终输出文件）。
- 任务删除不再强制用户导出已翻译文件；最终产物统一在产物管理页管理（下载/删除/保留期）。

## 增量预览（未实现）

UI 设计提供 `incremental/preview`：展示 toTranslate/reused/changed/removed 计数与样例，但当前无对应路由，属于规划。

## 模块补充：incremental-matcher（合并自 `docs/design/modules/incremental-matcher.md` · Round4 文档整合）

## 模块：IncrementalMatcher

**职责**：增量匹配（部分实现）。

- 输入：新源文件 + 已有输出/账本。
- 输出：`{ toTranslate[], reused[], changed[], removed[] }`（实现仅 reused/toTranslate）。
- 匹配键：内容哈希（source text hash）+ id；**无 fuzzy**（exact only）。
- 迁移 reused 译文到新任务 ledger（channel='reused'）。
- 未实现：changed/removed 检测、fuzzy 匹配、preview 端点。
- 相关：`src/application/incremental/matcher.ts`、`src/infrastructure/storage/entry_versions`（routes 中 retranslate/retranslate-marked/retranslate-versions）。
- 测试：`tests/unit/incremental/matcher.test.ts`、`scenario.test.ts`。
