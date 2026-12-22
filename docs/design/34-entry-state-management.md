# 34 · 词条状态管理（统一）

现状基线：2026-12-22（HEAD e621eca）

> 本文是词条状态的**单一权威入口**：上半部分（§0 概览）一页看懂状态与转移；下半部分（§1–§6 详细）按现行代码逐层展开。
> 门禁判据（结构/语义/术语检查什么、保留原文自动判定条件）维护在 [30-filtering-and-gates.md](30-filtering-and-gates.md)，本文只定义状态语义、转移与操作面，二者不重复定义。
> 维护约定（2026-12-13）：词条状态主题全局只维护本文一份，后续新增状态/转移只补本文对应层。

## 0. 概览：一页看懂状态机

```mermaid
stateDiagram-v2
    [*] --> untranslated: 导入未翻译条目
    untranslated --> translated: 首次翻译门禁全过
    untranslated --> no_translation: 导入命中跳过规则
    untranslated --> kept_original: 保留判定/无可译形态
    untranslated --> retranslated: 全翻译节点遍历仍未过门禁（待选择）
    translated --> needs_retranslate: 人工设为需重译/全量校验未过
    needs_retranslate --> retranslated: 重译全翻译节点遍历仍未过门禁（待选择）
    needs_retranslate --> kept_original: 重译中保留判定命中
    needs_retranslate --> no_translation: 全量校验重分类命中跳过
    retranslated --> needs_retranslate: 人工设为需重译
    retranslated --> no_translation: 全量校验重分类命中跳过
    kept_original --> needs_retranslate: 删保留术语联动/人工设为需重译
    no_translation --> untranslated: 全量校验重判不再命中
    retranslated --> translated: 选择版本采纳
    untranslated --> failed: 翻译节点失败终态
    untranslated --> untranslated: 空译文门禁失败（保留队列行，下次运行重领）
    retranslated --> needs_retranslate: 零候选降级（全节点全败且无版本行）
```

| 层 | 回答的问题 | 代码 | 详细节 |
| --- | --- | --- | --- |
| 值域与语义 | 每个 state 是什么、写什么 target、计不计完成、导不导出 | `ENTRY_STATES`、`ledger.state/state_reason` | §1 |
| 转移表 | 什么事件把状态改成什么 | `resolveEntryState` + 各写入点 | §2 |
| 结算优先级 | 一次尝试多信号并存听谁的 | `src/infrastructure/storage/ledger.ts` | §4 |
| 配套字段 | origin/queue/tasks.status/selected 各自语义 | 仓储层与各路由 | §3 |
| 版本留痕 | 历史译文何时留、何时不删 | `entry_versions` 写入点 | §5 |
| 操作面 | 页面/API 动作触发哪些转移 | ledger/glossary/tasks 路由 | §6 |

## 1. 详细：状态值域与语义

`ledger.state`（`ENTRY_STATES`，snake_case），配套诊断列 `state_reason` 与自由文本 `error`：

| state | 含义 | target 约定 | 计完成 | 导出 |
| --- | --- | --- | --- | --- |
| `untranslated` | 未翻译：尚未有采纳译文（待首次翻译；含空译文门禁失败回落、空目标术语联动回落） | NULL 或空/空白（不保留有效译文） | 否 | 不导出 |
| `translated` | 翻译完成：首次翻译或重译采纳成功（或导入/增量复用带入、人工应用，门禁通过） | 非空译文 | 是 | 导出译文 |
| `needs_retranslate` | 需重译：有译文或候选译文但被标需重译（人工/术语变更/全量校验未过/零候选降级时保留旧译文或回落原文） | 非空旧译文、候选译文或源文 | 否 | 导出接口以源文替代（`tasks-routes.ts` `resolveTarget`）；不按已采纳译文导出 |
| `retranslated` | 待选择：全翻译节点遍历仍未过门禁（首译/重译同一终态），有候选版本保留供挑选；无候选版本（如占位符严格校验失败未入册）结算为 `needs_retranslate` | = 原文 | 否 | 同 `no_translation`（导出源文） |
| `no_translation` | 无需翻译：系统按当前跳过规则判定（§跳过规则，30 号 §1）；全局代码片段过滤开关关闭时 `code` 类规则不生效；规则可能随版本调整，可经人工强制重译重置 | = 原文（trim 后） | 是 | 带出（JSON 导出带出；rvpacker 不回填槽位） |
| `kept_original` | 保留原文：保留原文自动判定、无可译形态原样返回、人工「保留原文」 | = 原文 | 是 | 同 `no_translation` |
| `failed` | 翻译失败：结算时节点失败（`failureType`）终态，可经 retry-failed 重试；运行中的运输失败先回队重试，不直接落 `failed` | 可为 NULL 或保留的旧译文（不导出） | 否 | 不导出 |

`state_reason` 取值：`numeric` / `code` / `command` / `id`（跳过规则命中）、`keep_original`（自动保留判定）、`manual_keep`（人工保留，与自动分源）、`structure` / `gate`（门禁结算）、`term` / `qa` / `term+qa`（全量校验复检未过）、`manual`（人工设为需重译）、`glossary`（术语变更联动）、`revalidate`（全量校验审校释放）、失败分类前缀（`failed` 时，见 [33-node-management.md](33-node-management.md) §3.4）。`error` 列保留最近失败详情：`failed`（失败分类+错误）、`retranslated`（失败检查名列表；全翻译节点收集全部失败时更新为最后一个被评估候选的失败名）、以及校验/零候选降级后的 `needs_retranslate`（保留失败检查名）；采纳或恢复后清空。

关键区分（2026-12-13 状态拆分后口径）：
- `no_translation` 按**当前跳过规则**自动判定（含全局 `filterCodeSnippets` 开关：关闭时仅放行 `code` 类规则；见 30 号 §1），自动联动（术语变更/删除等）不重置；人工可经显式强制入口（`POST /ledger/:taskId/:idx/retranslate` 或 `retranslate-affected` 传 `includeNoTranslation`）重置为未翻译/需重译并入队；若仍命中现行跳过规则，后续全量校验可能再次判回 `no_translation`；
- `kept_original` 与 `retranslated` 是**结算结果**（保留是主动决定、待选择是回落），默认不入队，但允许人工设为需重译（`needs_retranslate`）重新入队；`retranslated` 只有在存在候选版本时才保留，零候选降级为 `needs_retranslate`（error 保留失败检查名，下一次运行入口自动补队列）；
- `needs_retranslate` 已有可用译文或候选、只是不满意或待复检；`retranslated`（待选择）没有可通过的译文、target 回落原文，版本行保留各翻译节点候选供人工挑选；
- `failed` 是结算层记录的翻译节点失败终态（可重试；运行期运输错误先回队不落此态）；`retranslated`（待选择）是内容侧门禁未过、已串行遍历全部可用翻译节点（人工挑一版采纳，或设为需重译重跑）。

## 2. 详细：状态转移表（写入侧唯一权威）

| 事件 | 前置 state | 结果 state | target | queue |
| --- | --- | --- | --- | --- |
| 导入·未翻译词条 | — | `untranslated` | NULL | 入队 pending |
| 导入·命中跳过规则（30 号 §1；当前 22 条 skip，关闭代码片段过滤时 `code` 类不命中） | — | `no_translation`（reason=规则原因） | 原文 trim | 不入队 |
| 导入·自带译文 | — | `translated`，origin=imported | 导入译文 | 不入队 |
| 增量复用命中 | 旧行 state ∈ translated/retranslated/no_translation/kept_original | **原样继承** | 旧 target | 不入队 |
| 增量复用命中 | 旧行 needs_retranslate | `needs_retranslate`（继承 reason） | 旧 target | 入队 pending |
| 增量复用命中 | 旧行 failed/untranslated | `untranslated` | NULL（旧 target 如有，先存版本行） | 入队 pending |
| 领取批次 | untranslated/needs_retranslate | 不变（仅 queue→claimed） | 不变 | claimed |
| 翻译节点成功+门禁全过（首次） | untranslated | `translated` | 新译文（删除全部版本行） | 删行 |
| 翻译节点成功+门禁全过（重译采纳） | needs_retranslate 等 | `translated`（采纳即清版本） | 新译文 | 删行 |
| 翻译节点成功+门禁未过+空译文（trim 后为空，`targetEmpty`） | 任意 | `untranslated`（不落待选择/需重译/失败） | 本次空/空白候选（不保留有效译文）；error 记失败检查名 | **保留原队列行**（不删）；不进 `pendingCollect`；下次运行入口把 claimed 回滚 pending 后重领 |
| 翻译节点成功+术语/QA 门禁未过（非空译文；结算先落 `retranslated`/gate，error=失败检查名，再串行遍历未试翻译节点收集） | 任意 | 任一候选通过→`translated`；全败且 `countEntryVersions>0`→保留 `retranslated`（error=最后评估候选失败检查名）；全败且版本数为 0→`needs_retranslate`（保留 error） | 待选择阶段回落原文；零候选降级时若重译前有非空旧译文（≠原文）则恢复旧译文；有候选时版本行保留各候选，零候选无版本 | 结算为待选择时删行；零候选降级后由下次运行入口补 pending（收集阶段不补，避免原地循环） |
| 翻译节点成功+结构检查未过、换翻译节点重试耗尽 | 任意 | 任一候选通过→`translated`；全败且有候选版本→保留 `retranslated`（reason=structure，error 记录 QA 明细）；零候选→`needs_retranslate`（保留 error） | 同上门禁行（待选择回落原文；零候选降级恢复旧译文如有）；有候选时版本行保留各候选 | 同上门禁行 |
| 翻译节点失败（全部可用翻译节点返回节点/内容失败，由 `failureType` 分类） | 任意 | `failed`（error=失败分类） | 保留旧 target（如有；不导出） | 删行 |
| 保留原文自动判定命中（keep 术语、任一版本都不含保留词；首次翻译同样判定；门禁未过且翻译节点成功时；术语占位符失败仅 keep 类失败且 fixed 完整时允许） | 任意 | `kept_original`（reason=keep_original） | 回落原文，删除全部版本行 | 删行 |
| 译文等于原文且无可译形态（untranslatable 逃生门：小写占比 <0.45 / 词重复≥3 / 全标识符词元，30 号 §3） | 任意（翻译节点成功时） | `kept_original`（reason=keep_original） | 原文 | 删行 |
| 人工「保留原文」 | 任意（no_translation 除外，幂等） | `kept_original`（reason=manual_keep，`origin=manual`） | 回落原文，旧译文与来源翻译节点写入 `entry_backups` 备份后删除全部版本行 | 删行 |
| 术语变更联动（新增/改类/改 fixed 译文/删除命中；`resetEntriesForGlossaryChange`；`manual_keep`/manual 恒跳过并计 `skippedManual`） | `translated`/`retranslated`/`kept_original`/`failed`（已结算；运行中在飞的 `untranslated`/`needs_retranslate` 不重置） | target 非空（trim）→`needs_retranslate`（reason=glossary）；target 为空/空白→`untranslated`（reason 清空）；已满足新约束者跳过 | **不变** | 清版本行并确保 pending 入队；done 任务回置 pending；**不会自动启动运行**，详见 31 号 §5 的「术语变更联动」小节 |
| 人工/批量/术语设为需重译标记 | translated/retranslated/failed/kept_original | `needs_retranslate`（reason=manual 或 glossary） | 不变 | 入队/置 pending，避开原 node_id |
| 同上 | no_translation | 默认**拒绝**；仅显式 `includeNoTranslation` 时改判 `needs_retranslate`（reason=manual；空 target 则 `untranslated`） | 不变 | 强制时入队 pending |
| 同上 | untranslated | 不变（仍为未翻译） | NULL | 已 pending |
| 设为翻译完成（取消需重译标记） | needs_retranslate | target 非空→`translated`；空→`untranslated`（reason 清空） | 不变 | 按结果：translated 删队列行；untranslated 留队列 |
| 人工应用译文（apply-translation） | 任意（见上表外） | 文本==原文→`kept_original`（reason=manual_keep，`origin=manual`，旧译文/旧翻译节点先入 `entry_backups`）；否则一律 `translated`（`origin=manual`，`node_id` 记实际翻译节点 id），删除全部版本行 | 应用文本 | 删行 |
| 选择历史版本（select version） | 任意 | 一律 `translated`（`origin=manual`，实际 `node_id` 保留所选版本翻译节点，删除全部版本行） | 选中版本 target | 删行 |
| retry-failed | failed | `untranslated`（旧 target 先落版本行 selected=0，再清 target） | NULL | 入队 pending |
| 结构失败但还有翻译节点可换 | 任意 | 不变（留在 claimed 循环内换翻译节点，不写 ledger 终态） | 不变 | 仍 claimed |
| 运行复用命中（同 hash 翻译完成兄弟，30 号 §5） | untranslated/needs_retranslate | 按同一门禁与结算规则（通过→`translated` 并清版本行；未过→`retranslated` 待选择；origin=reused，node_id 记兄弟翻译节点） | 兄弟译文（待选择回落原文） | 按结算结果（终态删行，untranslated/needs_retranslate 保留行） |

注：全量校验（`POST /ledger/validate-all`）复检全部条目（人工录入译文/人工保留原文等最终状态除外），转移见 30 号 §4.3：翻译完成类复检未过→`needs_retranslate`(term/qa/term+qa)（进入需重译清译文版本行，只留台账原文与译文）；`needs_retranslate` 复检通过→恢复翻译完成，译文为空→`untranslated`；自动 kept 不再命中 keep 词→`needs_retranslate`(revalidate)；`kept_original`（非 `manual_keep`）若源文按当前跳过规则应判 `no_translation`，则走 `settleNoTranslationEntry` 释放为 `no_translation`（`releasedToNoTranslation` 计数），`manual_keep` 不释放；待选择/人工标记/未翻译存量重分类命中跳过→`no_translation`，无候选版本的待选择其余存量→`needs_retranslate`(revalidate) 入队重跑（`releasedZeroCandidate` 计数），有候选版本继续保留供人工选版、不强制重译；无需翻译重判不命中→`untranslated` 并入队（全局代码片段过滤开关关闭时，`skipReason='code'` 的存量 `no_translation` 属此类，`numeric`/`id`/`command` 不受影响）。校验汇总区分 `needsRetranslate`（本次新置）、`existingNeedsRetranslate`（复检仍未过）并返回当前状态计数 `currentNeedsRetranslate/pendingSelection/untranslatedRemaining`，以及 `releasedToNoTranslation/releasedZeroCandidate/releasedKept/restoredNeeds/resetUntranslated/skipped` 等处置计数（`routes/ledger/ledger-validate-routes.ts` `validateSummaryPayload`，`:28`）。跳过规则、校验逻辑或过滤开关变化时须使增量校验签名失效（当前 `RULES_VERSION = 'rv6'`，签名含过滤开关值；rv5 为 2026-12-19 第三轮扩展 code-expression/shader-code/plugin-diagnostic/css-declaration/quote-fragment/id-token）以重判存量 `no_translation` 释放。

审校页的批量动作只提交当前页词条，后端逐条按上表规则处理并回报实际结果：设为需重译区分 `affected/unchanged/skippedManual/invalid`，保留原文区分 `affected/unchanged/skipped（无需翻译）/invalid/backupsSaved`（重复保留同一词条为无变化，不重复写备份或审计），设为翻译完成只处理 `needs_retranslate` 并区分 `affected/unchanged/invalid`。候选翻译仅生成建议、不写台账；人工采纳候选与手工输入同走 `apply-translation`，只有 `changed` 明确为真才视为保存成功。全量校验异步执行时仅允许一个后台任务运行，取消由任务状态确认，进度获取失败不改变词条状态。

## 3. 详细：配套字段语义

- **`origin` 纯溯源**（不表达状态）：`free`（翻译节点翻译）/ `reused`（增量复用与运行复用）/ `imported`（导入带译文）/ `manual`（人工应用/人工编辑）。真实翻译节点 id 写在 `node_id` 列，不写入 origin；禁止再写 `pending`、`no-translation`。
- **`queue` 纯调度**：`status` 只用 `pending`/`claimed`；领取置 claimed，终态（`translated`/`kept_original`/`no_translation`/`failed`）**删除队列行**，结果一律记 `ledger.state`；结算为 `untranslated`/`needs_retranslate` 时保留原队列行，其中下次 `runTask` 入口会把残留 `claimed` 回滚为 `pending` 并给缺失队列行的 `needs_retranslate` 补 pending（碰撞恢复与可重跑兜底）。
- **`tasks.status` 任务级聚合缓存**：值域 `importing/pending/running/paused/done/failed/cancelled/pending_delete`，仅在导入完成、运行结束、暂停/取消、重试/重译标记、删除标记等边界由任务级动作置位；终态聚合改读 `ledger.state`（如 failed 数 = count(state='failed')）。禁止用它反推词条状态。
- **`entry_versions.selected` 指针语义**：采纳（自动过门禁/运行复用/人工应用/选版）统一删除该条目全部版本行，译文只存台账 target；待选择条目版本行 selected 恒 0（候选留痕）。前端「版本数 ≥2」只用于展示待选择候选，不再推导状态。`glossary.retranslate` 是术语级脏标记，与词条状态无关。
- **`entry_backups` 单条备份**：主键 `(task_id, idx)`，保存人工保留原文前的旧译文（与原文不同的台账 target）或待选择时最新一条非空候选译文及其来源翻译节点；不参与待选择/版本列表/门禁判定，独立于 `entry_versions` 生命周期，可经受 `POST /ledger/:taskId/:idx/restore-backup` 恢复并消耗；重译标记、全量校验、自动需重译不删除，任务删除/清理时随任务删除。
- **人工来源判定（`isManualLedgerEntry`，`src/domain/translation/manual-entry.ts`）**：`origin='manual'` 或 `state_reason='manual_keep'` 视为用户明确决定过的人工条目；自动需重译/删除/术语联动默认跳过人工条目，强制入口需显式 `includeManual=true`。`origin` 与真实翻译节点分离：`node_id` 始终保留实际产生译文的翻译节点，人工动作不再把翻译节点手写为 `manual`。

## 4. 详细：结算优先级（摘要）

`resolveEntryState`（`src/infrastructure/storage/ledger.ts`）为纯函数，下游实现必须经它单次结算（每条目每次尝试只写一次 ledger），禁止散落 UPDATE 顺序竞争。优先级（先命中先定）：

1. 运输失败 → `requeue`（不结算，回队 pending）；
2. 保留原文自动判定 `keepOriginalHit` → `kept_original`；
3. 译文等于原文且无可译形态（`identicalUntranslatable`）→ `kept_original`；
4. **空译文（`targetEmpty`，trim 后为空）且术语门禁未过或结构/语义检查未过 → `untranslated`**（无有效译文可留存；调用方保留队列行，不删除；不登记待选择补译）；
5. 结构耗尽（`ok && qaStructureFailed && qaStructureExhausted`）→ `retranslated`（reason=structure）；
6. 术语/QA 未过（`ok` 且任一未过）→ `retranslated`（reason=gate）；
7. 成功采纳 → `translated`（清版本行）；
8. 节点失败 `failureType` → `failed`（reason=失败分类）；
9. 其余保持前置状态。

结算落库由 `run-translation.ts` 调用 `appendLedger` 完成（upsert 覆盖 target/origin/node_id/attempts/error/duration_ms/state/state_reason/created_at，不改 source）。结算为 `retranslated` 的条目还要经“失败收集阶段”：串行补译全部未试翻译节点，任一候选全门禁通过即改落 `translated` 并清版本；全败时若版本数为 0（候选均未入册）则只把 `state='retranslated'` 的行降级为 `needs_retranslate`（重译前有非空旧译文则恢复），收集阶段不补队列，留待下次运行入口处理；有版本则保持 `retranslated`。状态定义与落库如下，门禁判据见 [30-filtering-and-gates.md](30-filtering-and-gates.md) §2–§3。

## 5. 详细：版本留痕规则

- 待选择留痕：每次尝试的候选译文（占位符/标签还原后文本）即入册 `entry_versions`（同文本去重、selected=0）；全翻译节点串行遍历仍未过门禁时，各翻译节点候选全部保留在 `retranslated` 条目上供人工挑选。例外：术语占位符严格校验失败（`missing`/`duplicate`/`unexpected`，失败项名 `term-placeholder`）的候选不入册，失败原因写入 warn 日志与翻译节点 `placeholderStats`（`placeholderChecks/Passed/Failed/reasons/strings`）；占位符通过而其他门禁失败仍保留版本。若全翻译节点失败后该条目候选版本数为 0，则不定格在待选择，降级 `needs_retranslate` 并保留 error（否则既无版本可选、队列又已删除）；重译前若有非空旧译文（≠原文），降级时恢复该旧译文而非保留待选择阶段的原文；下一次开始运行/重译时由任务入口为缺失队列行的 `needs_retranslate` 补 pending。占位符实现与发送侧见 33 号 §4；改形归一化与门禁判据见 30 号 §2。
- 空译文门禁失败：`targetEmpty` 且任一门禁未过直接结算为 `untranslated`（不进入待选择/补译收集），没有可入册的候选，不写 `entry_versions`；其队列行保留到下次运行入口回滚再领取（§2 表）。
- 采纳即清版本：任一候选通过门禁（自动翻译节点/运行复用/人工应用/选版采纳）→ `translated`，删除该条目全部版本行，译文只存台账 target，不再保留历史版本。
- 保留原文（自动/人工）：删除全部版本行，target 回落原文。
- 人工保留原文备份：仅人工保留原文（单条/批量/人工译文=源文）在清版本前写入 `entry_backups`。台账存在不同于原文的旧译文时备份旧译文（`backupSource=ledger`）；待选择条目的台账 target 是原文回退值，此时备份最新一条非空候选译文（按 `created_at DESC, id DESC`，`backupSource=candidate`；候选无 `node_id` 时记 `manual`）。无旧译文且无候选时不生成备份，响应 `backupSaved:false`。每词条只保留最近一次备份，重复保留原文不覆盖首次备份；恢复后消耗。自动保留原文不生成备份。
- 存量历史版本行（`translated` 条目上旧口径留下的行）：不回溯批量删除，下次采纳/清版本路径触发时随统一口径清除。

## 6. 详细：操作面（谁触发什么转移）

| 入口 | 触发的转移 |
| --- | --- |
| 导入（普通/ZIP/增量） | 本地分流四路（复用继承/自带译文/跳过/未翻译）见 §2 前段 |
| 翻译运行结算 | §4 优先级（`run-translation.ts` 与 `queue-service.ts` 两路径共用 `resolveEntryState`；`run-translation.ts` 另有 `appendLedger` 落库、待选择补译收集与零候选降级） |
| 人工设为需重译/设为翻译完成、保留原文 | §2 人工行（`routes/ledger/ledger-{batch,entry}-routes.ts`/`repositories/ledger.ts`） |
| 人工应用译文 | §2 apply-translation 行（采纳即清版本行） |
| 选择历史版本 | §2 select version 行 |
| retry-failed / retranslate-marked | failed→untranslated 并入队；needs 行避开原 node 入队 |
| 术语变更联动（新增/改类/改 fixed 译文/删除） | 重置命中已结算词条：清版本行、target 不变、入队 pending、done→pending（目标为空则 untranslated）；不自动启动运行；全局删除的异步分支与扫描口径见 31 号 §5 的「术语变更联动」小节 / 30 号 §4.3 |
| 全量校验 | §2 注的复检与释放/恢复/降级（细节 30 号 §4.3） |
| 重新术语分析 | 仅更新术语与 checkpoint 术语状态，不动词条状态（31 号 §3） |

## 7. 历史迁移记录（摘要）

- **v1 时代**：ledger 以 `channel` 双载状态、`ok`/`retranslate`/`retranslated`/`retranslate_reason` 布尔组表达状态（旧列至今仍物理存在于存量库，为死列）；queue.status 的 done/failed 与之互为镜像必然漂移；前端另有第五套推导状态机。
- **v2**：新增 `state`/`state_reason` 列与 `idx_ledger_task_state` 索引（结构迁移，不含数据回填）；代码全量切换单写 `state`（Round 6 落地）。
- **一次性回填脚本**（不提交，已执行）：按旧列映射九条规则、附带清 error、处理 queue 行与重复 selected；验收口径为各规则命中计数与快照逐格核对（细节见 git 历史存档）。
- **v3 状态拆分**（2026-12-13）：删除 `untranslatable` 值，拆为 `kept_original`（reason=keep_original）与 `gate_failed`（reason=gate/structure 等其余）；存量行由迁移 v3 按 `state_reason` 转换。两新态完成计数与导出行为与旧值一致（注：`gate_failed` 已于 2026-12-16 迁移 v6 退休，见 §8）。
- **backfillLedgerState**（代码内回填函数）：对旧库按规则重算 state（含规则 2 数字串分流与 v3 拆分），幂等重跑只重算无译文行。
- **二期项落地**：origin 改名（旧 `channel` 列不再作为现行字段）、DROP 旧死列、`entry_versions` 按 `source_hash` 回填去重迁移均已在 §8 记录为完成。

## 8. 详细：存储二期、待选择语义与增量校验（2026-12-15）

- origin 改名：ledger.channel 全仓改名 origin（API 字段同步），迁移回填保留旧列名双兼容读取；生产库经一次性脚本备份后 RENAME COLUMN（分布核对不变）。
- 版本去重：entry_versions 加 source_hash 列（insertEntryVersion 按台账行回填），一次性脚本回填存量并按 (task_id, idx, source_hash, target) 去重，待选择条目版本不参与去重；存量无重复行。
- 删死列：DROP ok/retranslate/retranslated/retranslate_reason 四列（一次性脚本备份后执行）；新建库规格不含死列，旧库回填守卫自动跳过。
- retranslated 待选择语义：门禁失败（首译/重译）统一 retranslated 表示待选择（全部引擎候选入册、无选中版本、导出以源文、增量复用与全量校验不按已采纳处理）；存量已采纳 retranslated 行已迁 translated；过门禁重译与选版恒落 translated 并清版本行。重译管理筛选只含待选择+需重译；重译率改版本>=2 历史口径。
- gate_failed 退休与全翻译节点收集（2026-12-16）：迁移 v6 将存量 gate_failed/retranslated 转 untranslated（清 target/state_reason/error、删版本行、补 queue pending、任务 done→pending）；运行期门禁失败先串行遍历未试翻译节点收集候选，任一通过即采纳清版，全败待选择且 error 为最后一个被评估候选的失败名。人工应用/选版采纳同口径清版本。
- 增量校验签名：ledger.validate_sig 存 sigOf(source,target)（含适用术语集摘要 termsDigest 与 RULES_VERSION），仅 translated 行参与；签名一致跳过文本规则与门禁、计数口径不变，术语集/原文/译文/规则版本任一变化即失效重检。
- 版本对比：重译管理每版本「对比」双栏词元高亮（diffTokens）；版本号回滚经确认取消不做（选版删其他版本即采纳路径）。
## 附录：与旧文档的关系

| 旧文档 | 与本文关系 |
| --- | --- |
| [30-filtering-and-gates.md](30-filtering-and-gates.md) | 门禁判据与保留链路细节的权威在 30 号；本文 §4/§6 只做状态侧摘要与指针 |
