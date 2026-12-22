# 英文术语表（与代码标识对照）

> 现状基线：2026-12-22（HEAD e621eca + A1 目标翻译语言 / A2 Web 登录页工作树改动）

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
| `target_lang` / `targetLang` | 目标翻译语言 | 任务级持久化字段（`tasks.target_lang`）与请求/响应字段：任务翻译、产物登记、审校候选与任务级术语翻译使用该语言；创建/导入时按 显式值→基任务语言→全局导入默认（`app_settings.defaultTargetLang`，初始 `zh-CN`）解析并落库，基于任务继承并须与显式值一致；任务创建后独立于全局默认，已有译文后不可改语言 |
| `defaultTargetLang` | 全局导入默认目标语言 | `app_settings.defaultTargetLang`，经 `GET/POST /settings/target-lang` 读写（白名单校验、初始/损坏回落 `zh-CN`）；只作为之后新建/导入任务未显式指定语言且无基任务时的缺省值，不影响已有任务，也不作为旧任务运行时的回退语言 |
| `TARGET_LANGS` | 目标语言白名单 | `src/domain/translation/languages.ts` 定义的 19 种目标语言（`{code,label}`），前后端共用；`normalizeTargetLang` 统一校验、裁剪空白、大小写不敏感并归一常见别名，未知值返回 null |
| `target-lang-locked` | 目标语言锁定 | `POST /tasks/:id/run` 显式语言与任务已保存语言不同且台账已有非空译文时的错误码；提示新建任务并选择目标语言 |
| `base-task-lang-mismatch` | 基任务语言不一致 | 基于任务创建/导入时显式 `targetLang` 与基任务目标语言不同返回的 400 错误码 |
| `targetLangForScope` | 术语作用域目标语言 | `glossary-change-helpers.ts` 对任务作用域取任务 `target_lang`、对全局/全部作用域用 `zh-CN` 的统一解析；新增空 fixed 自动补译、单条/一键/批量补译与按术语翻译均经此传递目标语言 |
| `pendingTranslation` | 待补译标记 | 新增/改为空 `fixed` 术语时服务端自动补译失败，行保留空译文并返回该标记，页面显示“待补译” |
| `translate-pending` | 批量补译队列 | `POST /glossary/translate-pending` 异步补译范围内空 `fixed` 术语；`GET /glossary/translate-jobs/:jobId` 查询进度，同作用域运行中复用同一任务 |
| `translate-all` | 一键翻译队列 | `POST /glossary/translate-all` 异步翻译当前作用域全部 `fixed` 术语；返回 `jobId`，复用 `GET /glossary/translate-jobs/:jobId` 查询进度与取消 |
| `translateTermConsensus` | 术语多翻译节点共识 | 单条/一键/自动/批量补译对最多 3 个已启用翻译节点并行直译并投票，最高票胜出；`votes*2 > sampled` 为一致，并列按翻译节点顺序取先出现者 |
| `detectGlossaryConflicts` | 术语冲突检测 | `GET /glossary/conflicts` 只读返回 `kind`（同词跨作用域类型冲突）、`target`（同词多个非空 fixed 译文）、`case`（仅大小写不同的拼写提醒） |
| `origin` | 条目来源 | 台账条目的译文/状态来源：`free` 自由翻译（翻译运行产出）/ `reused` 基于已有任务导入时复用 / `imported` 导入自带译文 / `manual` 人工录入或人工保留原文。旧字段 `channel`（`plain` / `glossary` / `fixed`，以及曾被误列为 `imported` / `reused` / `manual` / `retranslated` 的写法）已不再作为运行时语义；`retranslated` 只是 `state` 的取值（待选择），不是来源值 |
| `node_id` | 翻译节点 | 产出当前译文（或复用/导入时保留来源）的翻译节点 id；翻译运行写入，人工录入可空 |
| `reused` | 复用 | 基于已有任务（`baseTaskId`）导入时按 source hash 命中基任务同源条目，台账记 `origin='reused'`，继承基任务状态/节点/版本；复用行不参与导入自动校验（见 `validate-all`） |
| `entry_versions` | 译文版本表 | 候选译文版本记录（`task_id`、`idx`、`target`、`node_id`、`selected` 等）；重译失败或人工保留原文时留档供选版 |
| `entry_backups` | 译文备份表 | 保存被替换或人工保留原文时移出的旧译文备份，供恢复/对照 |
| `placeholder` | 术语占位符 | 术语占位符 `⟦T{n}⟧`（常开、无配置开关）：发送前把命中的 keep 术语原文与译文非空的 fixed 术语替换为占位符，节点返回后按严格计数还原（每个预期 token 恰出现一次、无游离 token）；失败项名 `term-placeholder`，按术语门禁失败处理 |
| `state` | 条目状态 | `translated` 翻译完成 / `untranslated` 未翻译 / `needs_retranslate` 需重译 / `retranslated` 待选择（门禁未过、候选保留供挑选）/ `failed` 翻译失败（翻译节点或传输失败终态）/ `no_translation` 无需翻译 / `kept_original` 保留原文 |
| `needs_retranslate` | 需重译 | `state` 取值：已译条目因术语/QA 门禁未过、人工标记或审校释放被标需重译，入队等待重跑；`state_reason` 记原因（`term`/`qa`/`term+qa`/`manual`/`glossary`/`revalidate` 等），导出以源文替代 |
| `kept_original` | 保留原文 | `state` 取值（终态）：保留原文自动判定、无可译形态原样返回或人工「保留原文」（`state_reason='manual_keep'`）；target=原文，导出同 `no_translation`，默认不入队但可人工设为需重译 |
| `no_translation` | 无需翻译 | `state` 取值（终态）：按当前跳过规则（`skipReason`）判定无需翻译；target=源文（trim 后），计完成、导出带出原文；规则或 `filterCodeSnippets` 变化后可由校验重判或人工强制重译重置 |
| `pending_delete` | 待删除 | 任务状态：`DELETE /tasks/:id` 对非运行中任务标记延迟删除（`delete_after`，约 5 分钟后由清理任务物理删除），期间保留最终产物；术语/审校/重译管理页不可见，不能再次运行或重复删除 |
| `state_reason` | 状态原因 | `term` 术语未过 / `qa` 质量未过 / `term+qa` 两者未过 / `manual` 人工设为需重译 / `glossary` 术语变更联动 / `revalidate` 审校释放 / `keep_original`、`manual_keep`、跳过原因 `numeric`/`code`/`command`/`id`、门禁 `structure`/`gate` 等 |
| `skipReason` | 跳过原因 | 文本分流命中项：`code` 代码 / `numeric` 纯数字 / `id` 标识 / `command` 命令形态 |
| `filterCodeSnippets` | 代码片段过滤开关 | 全局设置（`app_settings` 键，默认开启）：开启时 `skipReason='code'` 的规则照常跳过；关闭后仅放行 `code` 类规则，`numeric` / `id` / `command` 仍跳过；对外接口 `GET/POST /settings/code-filter` |
| `filterCode` | 分流过滤上下文 | `classifyEntryText` 的上下文布尔项（`EntryTextContext.filterCode`），缺省 `true`；为 `false` 时 `code` 类跳过规则不生效 |
| `classifyEntryText` | 文本分流分类 | 按注册表（R1）判定条目是否属于无需翻译形态（受 `filterCode` 影响） |
| `isUntranslatableShape` | 无可译形态判定 | R2：译文与原文相同且源文无可译形态 |
| `checkTermGate` | 术语门禁 | R3：保留术语与固定译法校验（仅 `keep`/`fixed` 参与） |
| `structureChecks` | 结构检查 | R4：空译文、占位符、长度比、特殊字符串、标签序列、含下划线词等 6 项 |
| `semanticChecks` | 语义检查 | R5：`translated` 翻译完成、`english-residue` 英文残留、固定术语命中等 |
| `validate-all` | 全量校验 | 对整任务全部条目逐条复判的动作（接口 `POST /ledger/validate-all`，支持同步与 async job 模式）；导入结束后的自动校验在带 `baseTaskId` 且存在复用行时改为增量范围（`scope:'incremental'`，跳过全部复用 idx，meta 记 `reusedSkipped`），无基任务或零复用行时全量；手动 validate-all 始终全量。实现入口 `validateAllEntries`（`src/application/quality/validate-all.ts`） |
| `queue` | 翻译队列 | `untranslated` / `needs_retranslate` 等条目入队等待翻译（队列行不等于状态） |
| `idx` | 词条序号 | 条目在导入包中的序号 |
| `byReason` | 按原因分组 | 校验结果的 `term`/`qa`/`term+qa` 三维计数（兼容口径） |
| `byCheck` | 按检查项分组 | 校验结果按失败检查项名计数（可重叠、不可与条目数相加） |
| `byDisposition` | 按分流处置分组 | 校验中 R1 转无需翻译条数、R2 转保留原文条数 |
| `error` | 失败原因列 | 门禁/校验失败时存失败检查项名（逗号拼接，术语门禁记 `term-gate` 置首），翻译运行结算与全量校验同口径 |
