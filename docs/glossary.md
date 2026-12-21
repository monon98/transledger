# 英文术语表（与代码标识对照）

> **本表为全局唯一权威版本，全仓只维护这一份。** 各文档正文以中文名称为主、代码标识首次出现时括注，不再自维护术语对照表；需要对照时链接本表。新增代码标识 / 状态值 / 字段名时，先在本表登记一行，再在文档中使用。

## 维护约定

1. **唯一来源**：英文标识 ↔ 中文名称的定义只出现在本表；其他文档只引用中文名称（括注英文标识），不复制整表。
2. **命名原则**：正文优先用中文名称表述（如「台账」「断点记录」「全量校验」），英文标识用反引号括注在中文名之后（如 台账（`ledger`)）；状态值、字段名、检查项名等代码字面量保持英文原样并加反引号。
3. **登记时机**：新增标识、状态值、字段、检查项，或既有条目的中文名称 / 含义变更时，同步更新本表对应行。
4. **与代码冲突时**：以代码实际标识为准回写本表（本表为文档侧索引，不是代码命名依据）。

## 对照表

| 英文标识 | 中文名称 | 含义 |
|---|---|---|
| `ledger` | 台账 | 逐词条存原文、译文与状态的主表 |
| `checkpoint` | 断点记录 | 任务导入 / 运行进度落盘（`checkpoint` 表的 `data` 列） |
| `audit_log` | 审计日志 | 导入与校验等关键动作的记录表 |
| `glossary` | 术语库 | 术语表（`glossary` 表）；`keep` 保留原文术语、`fixed` 固定译文术语（存量 `candidate` 按 `keep` 处理） |
| `target_source` | 术语译文来源 | `manual` 人工确认 / `auto` 自动翻译；默认自动流程不得覆盖 `manual` |
| `target_node_id` | 术语译文翻译节点 | 产生当前术语译文的翻译节点 id（人工确认与自动翻译均保留真实来源翻译节点）；无则 NULL |
| `reviewed_at` | 术语人工确认时间 | 人工写入或确认术语译文的时间戳（毫秒）；未确认为 NULL |
| `overwriteManual` | 一键翻译覆盖人工译文 | `POST /glossary/translate-all` 显式布尔选项；默认跳过 `target_source='manual'` 行，仅 `true` 时纳入 |
| `includeManual` | 强制处理人工条目 | `retranslate-affected`、术语删除异步标记、按术语设为需重译与 `POST /ledger/batch-retranslate` 的显式选项；默认跳过的台账人工条目指 `origin='manual'` 或 `state_reason='manual_keep'`；需覆盖 `target_source='manual'` 的术语译文仍由 `overwriteManual` 控制 |
| `skippedManual` | 人工跳过计数 | 默认跳过的人工台账条目/人工术语数量；响应与异步任务进度中返回，显式 `includeManual=true` / `overwriteManual=true` 后不再跳过 |
| `targetSource` | 术语译文来源筛选 | `GET /glossary` 查询参数 `targetSource=manual` 或 `auto`（别名 `target_source`）：只返回译文非空的人工/自动来源术语，省略或 `all` 不过滤 |
| `pendingTranslation` | 待补译标记 | 新增/改为空 `fixed` 术语时服务端自动补译失败，行保留空译文并返回该标记，页面显示“待补译” |
| `translate-pending` | 批量补译队列 | `POST /glossary/translate-pending` 异步补译范围内空 `fixed` 术语；`GET /glossary/translate-jobs/:jobId` 查询进度，同作用域运行中复用同一任务 |
| `translate-all` | 一键翻译队列 | `POST /glossary/translate-all` 异步翻译当前作用域全部 `fixed` 术语；返回 `jobId`，复用 `GET /glossary/translate-jobs/:jobId` 查询进度与取消 |
| `translateTermConsensus` | 术语多翻译节点共识 | 单条/一键/自动/批量补译对最多 3 个已启用翻译节点并行直译并投票，最高票胜出；`votes*2 > sampled` 为一致，并列按翻译节点顺序取先出现者 |
| `detectGlossaryConflicts` | 术语冲突检测 | `GET /glossary/conflicts` 只读返回 `kind`（同词跨作用域类型冲突）、`target`（同词多个非空 fixed 译文）、`case`（仅大小写不同的拼写提醒） |
| `channel` | 来源渠道 | `imported` 导入 / `reused` 复用 / `manual` 人工 / `retranslated` 重译恢复 |
| `state` | 条目状态 | `translated` 翻译完成 / `untranslated` 未翻译 / `needs_retranslate` 需重译 / `retranslated` 待选择（门禁未过、候选保留供挑选）/ `failed` 翻译失败（翻译节点或传输失败终态）/ `no_translation` 无需翻译 / `kept_original` 保留原文 |
| `state_reason` | 状态原因 | `term` 术语未过 / `qa` 质量未过 / `term+qa` 两者未过 / `manual` 人工设为需重译 / `revalidate` 审校释放 / `keep_original`、`manual_keep`、`skipReason` 值等 |
| `skipReason` | 跳过原因 | 文本分流命中项：`code` 代码 / `numeric` 纯数字 / `id` 标识 / `command` 命令形态 |
| `filterCodeSnippets` | 代码片段过滤开关 | 全局设置（`app_settings` 键，默认开启）：开启时 `skipReason='code'` 的规则照常跳过；关闭后仅放行 `code` 类规则，`numeric` / `id` / `command` 仍跳过；对外接口 `GET/POST /settings/code-filter` |
| `filterCode` | 分流过滤上下文 | `classifyEntryText` 的上下文布尔项（`EntryTextContext.filterCode`），缺省 `true`；为 `false` 时 `code` 类跳过规则不生效 |
| `classifyEntryText` | 文本分流分类 | 按注册表（R1）判定条目是否属于无需翻译形态（受 `filterCode` 影响） |
| `isUntranslatableShape` | 无可译形态判定 | R2：译文与原文相同且源文无可译形态 |
| `checkTermGate` | 术语门禁 | R3：保留术语与固定译法校验（仅 `keep`/`fixed` 参与） |
| `structureChecks` | 结构检查 | R4：空译文、占位符、长度比、特殊字符串、标签序列、含下划线词等 6 项 |
| `semanticChecks` | 语义检查 | R5：`translated` 翻译完成、`english-residue` 英文残留、固定术语命中等 |
| `validate-all` | 全量校验 | 对整任务全部条目逐条复判的动作（接口 `POST /ledger/validate-all`） |
| `queue` | 翻译队列 | `untranslated` / `needs_retranslate` 等条目入队等待翻译（队列行不等于状态） |
| `idx` | 词条序号 | 条目在导入包中的序号 |
| `byReason` | 按原因分组 | 校验结果的 `term`/`qa`/`term+qa` 三维计数（兼容口径） |
| `byCheck` | 按检查项分组 | 校验结果按失败检查项名计数（可重叠、不可与条目数相加） |
| `byDisposition` | 按分流处置分组 | 校验中 R1 转无需翻译条数、R2 转保留原文条数 |
| `error` | 失败原因列 | 门禁/校验失败时存失败检查项名（逗号拼接，术语门禁记 `term-gate` 置首），翻译运行结算与全量校验同口径 |
