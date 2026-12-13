# 26 词条统一状态模型（Round 6 · t1 盘点与设计）

基线：`a9b9c4a`。本文是唯一权威：下游实现任务的代码切换、测试与一次性回填脚本都以本文为准。

约束（用户定）：现网库 `data/translate.sqlite` 允许用**一次性脚本**回填（跑一次、脚本不提交）；
提交内**不留任何兼容 shim**——代码直接切换到统一状态字段；schema 结构变更走版本化迁移；
存量数据回填由一次性脚本负责。

## 1. 现状盘点（a9b9c4a）

### 1.1 ledger 表承载了两套语义

`ledger` 列：`channel / ok / retranslate / retranslated / retranslate_reason / error / target / attempts / node_id`
（建表见 [src/infrastructure/storage/migrations.ts:27](../../src/infrastructure/storage/migrations.ts)）。

- **`channel` 被双重占用**：既是来源溯源（`free`/`reused`/`imported`/`manual`/节点 id），
  又是状态（`pending`/`no-translation`）。写点：导入分流
  [src/application/task/task-import-service.ts:262](../../src/application/task/task-import-service.ts)（四路）、
  运行期 [src/application/translation/run-translation.ts:275](../../src/application/translation/run-translation.ts)（`free`）、
  保留原文 [src/infrastructure/storage/repositories/ledger.ts:133](../../src/infrastructure/storage/repositories/ledger.ts)、
  手动应用 [src/presentation/http/routes/ledger-routes.ts:103](../../src/presentation/http/routes/ledger-routes.ts)（`manual` 或节点 id）。
- **`ok`/`retranslate`/`retranslated` 三布尔互相覆盖**：运行期单条结果在
  [src/application/translation/run-translation.ts:247](../../src/application/translation/run-translation.ts) 一段内被
  顺序写四次（275 行 append、287 行采纳、305 行采纳、324 行保留原文自动判定），靠执行顺序决定最终值；
  且 280/301 行读到的 `autoNoTrans` 在 279 行声明后恒为 `false`（赋值点在 322 行，永远读不到）——既有 bug，
  统一写入函数必须一并修正。
- **`error` 非空 ≠ 失败**：成功时也写 `rr.error ?? ''`（275 行），前端却以 error 非空判 failed（见 §1.4）。
- 重译执行时避开原节点靠读 `retranslate`（run-translation.ts:144、363），状态与调度纠缠。

### 1.2 queue.status 与 ledger 状态重复镜像

`queue.status ∈ pending/claimed/done/failed`（[src/infrastructure/storage/queue.ts:9](../../src/infrastructure/storage/queue.ts)）。
`done/failed` 与 ledger 的 `ok` 互为镜像、必然漂移；读者包括任务终态判定
（run-translation.ts:443 按 queue failed 数置 tasks failed）、`resetFailedQueue` 重试入口
（[src/presentation/http/routes/tasks-routes.ts:152](../../src/presentation/http/routes/tasks-routes.ts)）。

### 1.3 tasks.status 是任务级聚合，不是词条状态

值域：`importing/pending/running/paused/done/failed/cancelled/pending_delete`。写点见 §7.3。
它由导入/运行边界置位（run-translation.ts:94/445/448、task-import-service.ts:324/337），
与词条状态没有函数关系（例如 `paused` 只写 DB、不被运行循环读，靠内存 `taskStopFlags`）。
**结论：不进统一枚举**，保留为任务生命周期字段，仅在 §4.3 定聚合规则。

### 1.4 entry_versions.selected 不是状态，是版本指针

`selected` 只表示「哪一版译文被选」；无版本行 ≠ 未翻译（首次翻译成功才写版本行，run-translation.ts:276）。
现行代码却拿版本数推导状态：`retranslated = (!!r.retranslated || vs.length >= 2) && !vs.some(selected)`
（[tasks-routes.ts:217](../../src/presentation/http/routes/tasks-routes.ts)、:255），与前端推导不一致（见下）。
同一 (task,idx) 可存在多行 selected=1（DB 无约束，仅靠查询 ORDER BY created_at DESC LIMIT 1 兜底）。

### 1.5 前端 reviewStatusOf 是第五套状态机

[web/src/utils.ts:76](../../web/src/utils.ts) 自行推导六值，优先级：
`no_translate`（channel/reason/status 多别名）> `failed`（error 非空或 r.failed）> `retranslated`
> `needs_retranslate` > `completed`（ok&&target）> `untranslated`。
与后端 versions API 的推导（§1.4）和 `failed > retranslated` 的后端语义互相矛盾，
同一行数据在不同页面可能显示不同状态。`web/src/pages/retranslate.ts:47` 还自造行对象喂给它。

### 1.6 现网库快照（只读统计，2026-12-12）

`data/translate.sqlite`，user_version=1：ledger 39,392 行全部 `ok=1, target 非空, error 空`；

| channel | ok | retranslate | retranslated | 行数 |
| --- | --- | --- | --- | --- |
| reused | 1 | 0 | 0 | 38,243 |
| reused | 1 | 0 | 1 | 1,147 |
| reused | 1 | 1 | 0 | 2 |

queue 空表；tasks 仅 1 行 `done`；entry_versions：selected=1 共 1,219 行、=0 共 10,522 行；
retranslate_reason 全 NULL。回填脚本须对上表逐格计数核对（§6.4）。

另注意：`glossary.retranslate` 是**术语级**脏标记（术语改译后置位），与词条状态无关，不在本模型范围，
仅在清单中标注防误改。`nodes.adult` 等节点字段同理不在范围。

## 2. 统一枚举：`ledger.state`

新增列 `state TEXT NOT NULL DEFAULT 'untranslated'`，取值（snake_case，与前端 CSS 类名、`status-*` 约定一致）：

| 值 | 含义 | target 约定 | 进度「完成」 | 导出 |
| --- | --- | --- | --- | --- |
| `untranslated` | 从未译成功（待首次翻译） | NULL | 否 | 不导出 |
| `translated` | 首次翻译成功（或导入/复用带入、手动应用，门禁通过） | 非空译文 | 是 | 导出译文 |
| `needs_retranslate` | 有译文但被标记需重译（手动/术语变更/门禁未过） | 非空旧译文或门禁未过的候选译文 | 是（保持现行：ok 完成计数） | 导出当前 target |
| `retranslated` | 重译已采纳（已被接受的新译文） | 非空译文 | 是 | 导出译文 |
| `no_translation` | 系统确定性判定无需翻译：纯数字/编号/纯代码/命令词（`isNoTranslationText` 与特殊文本规则） | = 原文（trim 后） | 是 | JSON 导出带出；rvpacker 不回填槽位（保持现行分工） |
| `kept_original` | 主动保留原文：保留原文自动判定命中、手动「不翻译」 | = 原文 | 是 | 同 `no_translation` |
| `gate_failed` | 门禁未过结算：结构检查全节点失败、QA 门禁耗尽后回落原文（不是「不可翻译」，可置重译挽回） | = 原文 | 是 | 同 `no_translation` |
| `failed` | 节点/传输失败（可经 retry-failed 重试） | 可为 NULL 或保留的旧译文（不导出） | 否 | 不导出 |

配套诊断列 **`state_reason TEXT`**（可空），取值：`numeric` / `code` / `id` / `command`（跳过规则细分）/ `keep_original`（自动判定保留原文）/ `manual_keep`（手动保留原文，与自动分源）/ `structure` / `gate` / `term` / `qa` / `term+qa` / `manual` / `glossary` / `revalidate`（全量校验复核释放）/ 失败分类前缀（复用 failure-classifier 输出）。`error` 列保留为最近失败详情自由文本，仅 `failed`/`gate_failed` 有意义。

关键区分：
- `no_translation` vs `kept_original`/`gate_failed`：前者是**确定性规则**（纯数字/编号/纯代码/命令词），永不入队、前端不给「置为重翻译」；
  后两者是**判定/结算结果**（主动保留原文、门禁未过回落），默认不入队，但允许手动置 `needs_retranslate` 重新入队。
- `needs_retranslate` vs `kept_original`/`gate_failed`：前者已有可用旧译文、只是不满意；后两者没有可通过的译文、target 回落原文。
- `failed` vs `gate_failed`：failed 是传输/节点侧瞬时失败（重试可能成功）；gate_failed 是内容侧门禁未过（换节点也无用，直到人工介入改标/重译）。

> **v3 状态拆分（2026-12-13）**：原 `untranslatable` 一值混装「主动保留原文」与「门禁未过结算」两种语义且名称误导（门禁未过不等于不可翻译，纯英文叙事段落也会因门禁假阴性落入），故删除该值拆为 `kept_original`（reason=keep_original）与 `gate_failed`（reason=gate/structure 等其余）。存量行由迁移 v3 按 `state_reason` 转换（keep_original→kept_original，其余→gate_failed）。两新态的完成计数与导出行为与旧值一致（target=原文、导出带出、不计入待办）。§7 实施计划为历史记录，状态名以本节与 §3 现行表为准。

### 2.1 channel 语义收窄

`channel` 列保留列名，语义收窄为**纯溯源**：`free`（节点翻译）/ `reused`（增量复用）/ `imported`（导入带译文）/ `manual`（手动应用）/ 具体节点 id（手动应用选节点时）。**禁止再写 `pending`、`no-translation`**——那两个值由 state 表达。是否改名 `origin` 留待二期（§6.5），本轮不动列名以免扩大改动面。

### 2.2 queue 收窄为纯调度

`queue.status` 本轮起只用 `pending/claimed` 两个值：领取置 claimed，终态（成功/失败/不可译）**删除队列行**，结果一律记 `ledger.state`。理由：`done/failed` 是 ledger 的镜像副本，正是现行漂移之源。所有「按 queue failed 计数/重试」的读者改读 `ledger.state`（清单见 §7）。崩溃恢复 `claimed -> pending` 逻辑不变。

### 2.3 tasks.status 不变（聚合规则）

保留现值域与写点，仅明确：它是**聚合缓存**，只在导入完成、运行结束、暂停/取消、重试/重译标记、删除标记等边界由任务级动作置位，禁止用它反推任何词条状态。终态聚合改读 ledger.state：`failed 数 = count(state='failed')`（替代 run-translation.ts:443 的 queue 口径）。

### 2.4 entry_versions.selected 不变（指针语义）

保留。新增不变式（代码层维护）：同一 (task,idx) 至多一行 selected=1（沿用 clear+select 两步写）。选版本/自动采纳是**状态事件**：目标状态按 §4 计算后写入 ledger.state，selected 本身不携带状态。前端「版本数 ≥2」只用于展示历史版本列表，不再推导状态。

**重译版本留痕**：条目此前没有版本行（存量导入译文/修复前行为）时，重译采纳须先把旧译文（priorTarget）插入为 v1（`selected=0`），再插入新版本——不得只剩新译文一版导致版本列表不可见。判定「是否重译」以 priorState ∈ {needs_retranslate, retranslated} 为准，不只看版本行是否存在（`run-translation.ts` 提前捕获 priorState/priorTarget）；手工 apply-translation 路径（`ledger-routes.ts`）无历史时同样先留痕 priorTarget 版本。存量已重译但只有一版的条目不回溯补造。保留原文（手动/自动）同样不删版本行：仅取消选中，无历史时留痕旧译文为未选中版本（`ledger-routes` 三处手动路径、`run-translation`/`queue-service` 自动结算）。

**全量校验复核**（`POST /ledger/validate-all`）：除 translated/retranslated 的术语/质量门禁复检外，复核释放三类终态误判——自动 `kept_original` 源文不再命中当前 keep 术语（`manual_keep` 不自动释放，用户显式决定可手动置重译）→ `needs_retranslate`（reason=revalidate）；`gate_failed` 全量 → `needs_retranslate`（reason=revalidate，由重译运行重新过门禁）；`no_translation` 按当前跳过规则重判、不再命中 → `untranslated` 并入队。释放计数 `releasedKept/releasedGate/releasedNoTranslation` 独立于门禁复检计数返回。该复核同时纠正「基于已有任务导入」时增量复用继承来的错误终态（在新任务上跑全量校验即可）。

## 3. 状态转移表（运行时唯一权威）

下表是写入侧的完整转移定义；实现必须落为一个纯函数（建议 `resolveEntryState(prior, outcome) → {state, reason}`）集中维护，禁止散落 UPDATE 顺序竞争。

| 事件 | 前置 state | 结果 state | target | queue |
| --- | --- | --- | --- | --- |
| 导入·待译词条 | — | `untranslated` | NULL | 入队 pending |
| 导入·纯数字/编号/纯代码/命令词/ID token | — | `no_translation`（rule=numeric/code/id/command） | 原文 trim | 不入队 |
| 导入·自带译文 | — | `translated`，channel=imported | 导入译文 | 不入队 |
| 增量复用命中 | 旧行 state ∈ translated/retranslated/no_translation/kept_original/gate_failed | **原样继承** | 旧 target | 不入队 |
| 增量复用命中 | 旧行 needs_retranslate | `needs_retranslate`（继承 reason） | 旧 target | 入队 pending |
| 增量复用命中 | 旧行 failed/untranslated | `untranslated` | NULL（旧 target 如有，先存版本行） | 入队 pending |
| 领取批次 | untranslated/needs_retranslate | 不变（仅 queue→claimed） | 不变 | claimed |
| 节点成功+门禁全过（首次） | untranslated | `translated` | 新译文+存版本行 | 删行 |
| 节点成功+门禁全过（重译采纳：有历史版本或前置 needs_retranslate/retranslated） | needs_retranslate 等 | `retranslated`，版本自动采纳（selected=新版、删旧版） | 新译文 | 删行 |
| 节点成功+术语门禁未过 | 任意 | `needs_retranslate`（reason=term） | 存本次候选译文（现行行为，导出仍带出） | 删行 |
| 节点成功+语义 QA 未过（结构过、术语过） | 任意 | `needs_retranslate`（reason=qa；与上叠加为 term+qa） | 存本次候选译文 | 删行 |
| 节点成功+结构检查未过、换节点重试耗尽 | 任意 | `gate_failed`（reason=structure，error 记录 QA 明细） | 回落原文 | 删行 |
| 节点失败（全部节点/传输失败） | 任意 | `failed`（error=失败分类） | 保留旧 target（如有；不导出） | 删行 |
| 保留原文自动判定命中（keep 术语、任一版本都不含保留词；首次翻译同样判定，keep 词匹配用词边界防子串误命中） | 任意（门禁未过且节点成功时） | `kept_original`（reason=keep_original） | 回落原文，版本行保留仅取消选中（无历史时留痕旧译文） | 删行 |
| 手动「不翻译/保持原文」 | 任意（no_translation 除外，幂等） | `kept_original`（reason=manual_keep，与自动分源） | 回落原文，版本行保留仅取消选中（无历史时留痕旧译文） | 删行 |
| 手动/批量/术语置重译标记 | translated/retranslated/failed/kept_original/gate_failed | `needs_retranslate`（reason=manual 或 glossary） | 不变 | 入队/置 pending，避开原 node_id |
| 同上 | no_translation | **拒绝**（不变更，API 计 affected=0） | 不变 | 不入队 |
| 同上 | untranslated | 不变（已待译；batch 记 affected 照旧计数与否由实现定，须在测试里钉死） | NULL | 已 pending |
| 取消重译标记（前端「置为已翻译」） | needs_retranslate | target 非空→`translated`；空→`untranslated`（reason 清空） | 不变 | 按结果：translated 删队列行；untranslated 留队列 |
| 手动应用译文（apply-translation） | 任意（见上两行外） | 文本==原文→`kept_original`（reason=manual_keep）；否则前置有历史版本/needs_retranslate→`retranslated`，否则 `translated`（channel=manual/节点 id） | 应用文本 | 删行 |
| 选择历史版本（select version） | 任意 | 版本数≥2 或前置 needs_retranslate/retranslated→`retranslated`，否则 `translated` | 选中版本 target | 删行迎合现行（现行 select 不删队列；切换后须删，以免被再次领取——实现时钉死） |
| retry-failed | failed | `untranslated`（旧 target 先落版本行 selected=0，再清 target） | NULL | 入队 pending |
| 结构失败但还有节点可换 | 任意 | 不变（留在 claimed 循环内换节点，不写 ledger 终态） | 不变 | 仍 claimed |

「重译采纳」判定沿用现行两个自动采纳分支（相同译文直采、门禁全过直采），但统一收进 §4.1 的单次结算，消除顺序依赖与 `autoNoTrans` 未赋值 bug。

## 4. 优先级规则

### 4.1 运行时单次结算优先级（同一条目一次尝试内多信号并存时）

从高到低，先命中先定（每条目每次尝试只写一次 ledger）：

1. **保留原文自动判定命中** → `kept_original`（keep_original）
2. **结构检查未过且全部节点耗尽** → `gate_failed`（structure）
3. **术语/语义 QA 门禁未过** → `needs_retranslate`（term / qa / term+qa）
4. **成功且可采纳** → 前置 needs_retranslate 或有历史版本 ? `retranslated` : `translated`
5. **节点失败** → `failed`
6. 其余 → 保持前置 state（领取中不变）

注：结构失败与门禁未过的分界——结构检查（[src/application/quality/qa-gate.ts:23](../../src/application/quality/qa-gate.ts) `structureChecks`）失败走 2，语义检查失败走 3。

### 4.2 迁移推导优先级（旧行 → 新 state，仅一次性脚本使用，§6）

依次命中即止（细节见 §5 映射表）：
`no-translation 判定` > `retranslated` > `needs_retranslate` > `failed` > `translated` > `untranslated`。

### 4.3 读取优先级（任何读者）

**`ledger.state` 是唯一状态来源。** queue.status 只许判断 pending/claimed；selected 只许在版本列表/导出回填时选目标文本；tasks.status 只许任务列表展示与边界判定。禁止再存在任何「channel/ok/三布尔/版本数/error 非空 → 状态」的推导（前端 reviewStatusOf 整段删除，改为直读 `state` 字段）。

## 5. 旧 → 新映射表（一次性脚本规则，行序即优先级）

输入列须在脚本运行前仍存在（§6 顺序保证）。逐行命中：

| # | 条件（旧列） | 新 state | 备注 |
| --- | --- | --- | --- |
| 1 | `channel='no-translation'` 且 `isNoTranslationText(source)` | `no_translation`（reason=numeric） | 脚本内复刻域名规则正则（special.ts:77） |
| 2 | `channel='no-translation'` 且非数字串 | `kept_original`（reason=keep_original） | 旧行无法区分「导入数字」与「保留原文/手动不翻译」，以文本规则分流 |
| 3 | `retranslated=1 AND retranslate=0 AND ok=1 AND target 非空` | `retranslated` | |
| 4 | `retranslate=1 AND retranslated=0`（任意 ok/target，规则 1–2 除外） | `needs_retranslate`（reason=retranslate_reason，none/NULL→manual） | 含现网 2 行 reused+retranslate=1 |
| 5 | `retranslate=1 AND retranslated=1`（矛盾行） | `needs_retranslate` | 安全优先；脚本报告计数，下游人工抽查 |
| 6 | `ok=0 AND (attempts>0 OR error 非空 OR queue.status='failed')` | `failed`（error 保留原文当详情） | 含 target 被保留旧译文的失败行 |
| 7 | `ok=1 AND target 非空`（余） | `translated` | 现网 38,243 行 reused 落此 |
| 8 | `ok=1 AND target 空` 且存在 selected 版本行（target 非空） | `translated`，target 回填选中版本 | 异常自愈；脚本报告计数 |
| 9 | 其余（ok=0 从未尝试、channel='pending'、target 空） | `untranslated` | |

附带清理（脚本内，与映射同事务）：
- `error`：新 state ∉ {failed, gate_failed} 者清空（旧行成功也可能带 error）；`gate_failed` 旧行 error 若为空则留空、reason 已表意。
- queue 行：`done/failed` 全删（结果已进 ledger.state）；`claimed`→置 `pending`（崩溃残留）；`pending` 且对应 ledger.state ∈ {translated, retranslated, no_translation, kept_original, gate_failed, failed} 者删行留痕报告；`pending` 且 state ∈ {untranslated, needs_retranslate} 保留。
- `channel='pending'` 的行：channel 置 NULL（溯源未知），state 由规则 9 得 `untranslated`。
- 不一致 selected 多行（同 idx 多 selected=1）：每个 (task,idx) 仅保留 created_at 最新一行 selected=1、其余清 0；报告计数（现网 1,219 行 selected=1 是否有多选需脚本先报再定）。

## 6. 迁移计划

### 6.1 版本化迁移 v2（进提交，结构变更）

[migrations.ts](../../src/infrastructure/storage/migrations.ts) 内：
1. `MIGRATION_SQL` 新鲜建库口径：ledger 增加 `state TEXT NOT NULL DEFAULT 'untranslated'`、`state_reason TEXT`；索引 `idx_ledger_retranslate` 改为 `idx_ledger_task_state (task_id, state)`；新鲜表定义删除 `ok/retranslate/retranslated/retranslate_reason` 四列。
2. `ensureColumns` 的 ledger spec 同步：加 `state`/`state_reason`，删四列（否则旧库/新库会被愈合逻辑把已删列加回）。
3. v1 迁移的 ledger ALTER 列表里对 `retranslate/retranslated/retranslate_reason` 的三条 `alter()` 删掉（[migrations.ts:177](../../src/infrastructure/storage/migrations.ts)、:178、:190）——v1 只在 user_version=0 时跑，删之可防新鲜库被加回死列；存量库已过 v1 无影响。
4. 新增 `MIGRATIONS v2`：仅结构——`ALTER TABLE ledger ADD COLUMN state …` / `state_reason`（try/catch 幂等，与 v1 同风格）、`CREATE INDEX IF NOT EXISTS idx_ledger_task_state …`。**v2 不写任何数据回填**（回填是脚本的职责）；新列默认 `untranslated`。删除旧索引 `idx_ledger_retranslate` 可在 v2 顺手做（结构变更、无数据依赖）。
5. `QueueRowSchema` 的 status 收窄校验（可选，z.enum(['pending','claimed'])）与 `LedgerRowSchema` 增加 `state`（`z.enum(ENTRY_STATES)`）、`state_reason`，删除 `ok/retranslate/retranslated/retranslate_reason` 字段定义（schema 是代码面，不是 shim 兼容层，[api-schemas.ts:151](../../src/domain/translation/api-schemas.ts)）。

### 6.2 代码切换（同一提交内完成，无双写期）

新代码只读写 `state/state_reason/channel(溯源)/target/error/attempts/node_id`；
`appendLedger` 与各路直接 SQL 改为写 `state`；旧四列在代码中**零引用**（grep 门禁：`retranslate` 仅剩 `glossary.retranslate` 与路由路径名/前端按钮文案）。
旧列在存量库中物理保留为死列（见 §6.5），不读写。

### 6.3 一次性回填脚本（不提交，运维手动跑一次）

顺序（不可颠倒）：**停守护进程 → 备份 `data/translate.sqlite` → 跑新代码使 v2 生效（或手动执行 v2 的两条 ALTER 与索引）→ 跑脚本 → 核对报告 → 起守护进程**。
脚本要点：单事务 `BEGIN IMMEDIATE`；先打印各规则命中行数与校验查询（§6.4）供人确认 counts 后再 COMMIT（或 `--apply` 两段式）；规则见 §5；数字判定复刻 special.ts:77 正则（注意全角归一化在源文本已于导入时完成，脚本读的是库里 source，以 trim 后半角集为准，与现网 reused 行无关、仅影响 1–2 号规则）。
脚本文件放 `tmp/`（仓库已忽略），跑后删除；其输出报告贴回任务记录。

### 6.4 脚本验收查询（期望值由 §1.6 快照推导，执行时以脚本打印的 before 计数复核）

- `SELECT state, count(*) FROM ledger GROUP BY state`：reused 38,243+2 行应为 translated（38,243）/ needs_retranslate（2）；reused+retranslated 1,147 行应为 retranslated；其余 state 应为 0（若脚本报出非零，须逐项说明来源行 channel）。
- 无 `state IS NULL`；`no_translation` 行 target=source(trim)；`untranslated` 行 target IS NULL。
- queue：无 done/failed；claimed 为 0（全置 pending 或随行删除）。
- selected 不变式：每 (task,idx) 至多一行 selected=1。

### 6.5 二期（确认脚本已在现网跑完后，后续回合）

v3 迁移 DROP 死列 `ok/retranslate/retranslated/retranslate_reason`（及 v1 时代索引），可选地把 `channel` 改名 `origin`。本轮不做：脚本依赖旧列，合并进本轮会摧毁其输入。

## 7. 写者 / 读者文件清单（下游实现照此逐文件切换）

### 7.1 写者（产生状态的行）

| 文件 | 现行写点 | 切换后 |
| --- | --- | --- |
| [src/infrastructure/storage/ledger.ts:31](../../src/infrastructure/storage/ledger.ts) | `appendLedger` upsert（ok/retranslate/…） | 唯一台账写入出口：收 `{state, stateReason, channel(溯源), …}`；建议新增按条结算的 `applyEntryOutcome`，单 UPDATE 写全行 |
| [src/infrastructure/storage/repositories/ledger.ts:123](../../src/infrastructure/storage/repositories/ledger.ts) | mark/clear/keepOriginal/applyLedgerTranslation/resetLedgerTargetForRetry/applySelectedVersionToLedger | 逐函数改为 state 转移（映射见 §3）：mark→needs_retranslate；clear→translated/untranslated；keepOriginal→untranslatable；applyTranslation→translated/retranslated/untranslatable；resetForRetry→untranslated；applySelected→translated/retranslated |
| [src/infrastructure/storage/repositories/ledger.ts:23](../../src/infrastructure/storage/repositories/ledger.ts) | `LEDGER_COLUMNS` | 换为 state/state_reason 列清单 |
| [src/application/task/task-import-service.ts:262](../../src/application/task/task-import-service.ts) | 四路 rows（reused/imported/no-translation/pending）+ 268 行 INSERT、236 行增量旧行读取、287 行版本复制 | 按 §3 导入/复用转移；旧行读取带 state 继承 |
| [src/application/translation/run-translation.ts:240](../../src/application/translation/run-translation.ts) | 247–331 结果结算全段（appendLedger+两次采纳+自动保留原文）、265–266 queue done/failed、276 版本插入、287/305/324 直接 UPDATE ledger | 整段收敛为 §4.1 纯函数 + 单次写入；结构失败重试耗尽→untranslatable；删 queue 行替代 done/failed |
| [src/application/queue/queue-service.ts:30](../../src/application/queue/queue-service.ts) | `processNext` markDone/markFailed + appendLedger | 终态删队列行，结果经 handler 返回的 state 结算写 ledger |
| [src/infrastructure/storage/queue.ts:67](../../src/infrastructure/storage/queue.ts) | markDone/markFailed | 删除（或改为 deleteQueueEntry 语义）；enqueue/claimNext 保留 |
| [src/presentation/http/routes/ledger-routes.ts:20](../../src/presentation/http/routes/ledger-routes.ts) | batch-retranslate（删版本+标记）、:44 单条 retranslate/keepOriginal/clear、:93 apply-translation 与 isOriginal 判定 | 按 §3；no_translation 标记重译须拒绝 |
| [src/presentation/http/routes/tasks-routes.ts:152](../../src/presentation/http/routes/tasks-routes.ts) | retry-failed（resetFailedQueue+存版本+清 target）、:173 retranslate-marked（补队列行+重标）、:265 select version | retry 改按 `state='failed'` 找行并重新入队；retranslate-marked 改按 `state='needs_retranslate'`；select 写 translated/retranslated |
| [src/presentation/http/routes/glossary-routes.ts:83](../../src/presentation/http/routes/glossary-routes.ts) | markLedgerRetranslate 三处（:83 强制重译带入队、:214 删除术语异步标记、:238 retranslate-affected）+ :235 跳过 no-translation | 统一走 mark 函数；跳过条件 `state='no_translation'`（untranslatable 照常可标）；⚠️ :83 现行不跳过 no-translation、:214 异步路径也不跳过——与 :235 不一致，本轮统一为跳过并在测试钉死三条路径一致 |
| [src/presentation/cli/run.ts:53](../../src/presentation/cli/run.ts) | handler 返回 `{ok, channel:'free'}` | 返回 state 结果走 queue-service 结算 |
| [src/infrastructure/storage/migrations.ts](../../src/infrastructure/storage/migrations.ts) | 建表/愈合列/v1 ALTER | §6.1 |

### 7.2 读者（消费状态的行）

| 文件 | 现行读法 | 切换后 |
| --- | --- | --- |
| [src/infrastructure/storage/repositories/ledger.ts:35](../../src/infrastructure/storage/repositories/ledger.ts) | countLedgerDone*/ByChannel/RetranslateTotal/Retranslated、listRetranslateMarked、listLedgerExportRows（ok,channel）、listLedgerVersionRows（retranslate,retranslated） | 按 state 计数（`countLedgerByState` 工厂替代四者）；导出行带 `(idx,source,target,state,channel)`；版本行带 state |
| [src/infrastructure/storage/repositories/queue.ts](../../src/infrastructure/storage/repositories/queue.ts) | resetFailedQueue、listPendingQueueIdx（重试用） | 删除前者、后者改名语义；重试找行改读 ledger.state='failed' |
| [src/application/translation/run-translation.ts:144](../../src/application/translation/run-translation.ts) | 读 retranslate 决定 avoidNode（144、363）；:70/:425 导出预备读 ok；:333 进度 done=ok 计数；:443 queue failed 计数定 tasks 终态 | avoidNode 改读 `state='needs_retranslate'`；导出与进度改按 §2 表格谓词；终态按 failed state 计数 |
| [src/application/task/task-import-service.ts:236](../../src/application/task/task-import-service.ts) | 增量旧行读 ok/retranslate/retranslated | 读旧 state（§3 复用转移） |
| [src/application/incremental/matcher.ts:8](../../src/application/incremental/matcher.ts) | IncrementalEntry 携带 retranslate/retranslated 并据 `o.target` 判 reused | 携带 state；复用判定改按 §3（state 分流，不再只看 target） |
| [src/application/analytics/report.ts:6](../../src/application/analytics/report.ts) | nodeSuccess 以 ok 计、retranslateRate 以 retranslate 计 | 以 state：成功=translated/retranslated/needs_retranslate（有译文），retranslateRate=(needs+retranslated)/全部 |
| [src/application/audit/duckdb-export.ts:26](../../src/application/audit/duckdb-export.ts) | `ok_count` CASE WHEN ok | 改 `state IN ('translated','retranslated','needs_retranslate')` |
| [src/presentation/cli/merge.ts:20](../../src/presentation/cli/merge.ts) | 按 ok 合并导出 | 按导出谓词（§2） |
| [src/presentation/http/routes/tasks-routes.ts:41](../../src/presentation/http/routes/tasks-routes.ts) | GET /tasks 计数（noTranslation/retranslateTotal/retranslateDone）、:134 progress、:67 export（buildExportMap !ok 过滤、:85 rvpacker 排除 no-translation）、:197 versions 与 :231 retranslate-entries 的推导式（:217/:255） | 计数改 state（API 字段建议改名 `stateCounts`，前端同轮切换、无 shim）；导出谓词按 §2（needs_retranslate 带 target 照常导出）；versions 接口直出 `state` 删除推导式 |
| [src/presentation/http/routes/glossary-routes.ts:79](../../src/presentation/http/routes/glossary-routes.ts) | listLedgerEntriesByTask 找受影响词条（读 source/target，未用状态） | 同步路径跳过 no_translation（state 直读） |
| [web/src/utils.ts:76](../../web/src/utils.ts) | `reviewStatusOf` 五路推导 + 别名表 | 删除推导：状态直读 `r.state`；`statusZh` 中 completed/no_translate 等别名随之清理；`isNoTranslateStatus` 删除 |
| [web/src/pages/review.ts:26](../../web/src/pages/review.ts) | reviewStatusOf 过滤/计数/按钮门控（canMark=!no_translate） | 直读 state；计数六键改七键并入 untranslatable；「置为重翻译」门控=state∉{no_translation, untranslated} |
| [web/src/pages/retranslate.ts:21](../../web/src/pages/retranslate.ts) | `retranslate && !retranslated` 等布尔过滤、:47 自造行喂 reviewStatusOf | 过滤改 `state IN (needs_retranslate, retranslated)`，版本数≥2 仅作历史展示条件保留 |
| [web/src/pages/review.ts:47](../../web/src/pages/review.ts) 的 retranslate 页同理；[web/src/pages/tasks.ts:38](../../web/src/pages/tasks.ts) | 读 noTranslation/retranslateTotal/retranslateDone 拼徽章 | 读新 stateCounts |
| [web/styles/styles.css](../../web/styles/styles.css) | status-completed/no_translate 等类 | 新增 `.status-untranslatable`/`.status-no_translation`/`.status-translated`，旧类在确认无引用后删除（main.ts:463–465 导入阶段徽章借用了 needs_retranslate/retranslated 类名，仅样式借用、不读状态，可留可改名——实现时顺手改语义类） |

### 7.3 任务级写者/读者（tasks.status，仅登记、不进枚举）

写：`insertImportingTask`（repositories/tasks.ts:54）、task-import-service.ts:324/337、
run-translation.ts:94/445/448/453、tasks-routes.ts:168/191（重试/重译标记置 pending）、
:349 pause/resume/cancel、glossary-routes.ts:91 setTaskStatusFrom、
cleanup-jobs.ts:39（残留 running 复位 pending）、routes.ts 启动 `markImportingTasksFailed`、cli/run.ts:43（running）。
读：repositories/tasks.ts 的 getTaskStatus/listRunningTaskIds/过期 pending_delete、
tasks-routes.ts:237/290/306（终态门控）、ws-push.ts 任务推送、前端 tasks.ts/review.ts 的列表过滤。
本轮唯一行为变化：run-translation.ts:443 的失败计数改读 ledger.state（§2.3）。

### 7.4 明确不在范围（勿误改）

`glossary.retranslate`（术语脏标记，repositories/glossary.ts）、`nodes.*`（含 adult，依另一任务处理）、
`proxy_subscriptions.status`、`checkpoint.stage`、`entry_versions` 除 selected 不变式外的结构、
前端 checkpoint 的 `noTranslation` 计数字段（[src/infrastructure/storage/checkpoint.ts:22](../../src/infrastructure/storage/checkpoint.ts)，导入广播计数，可保留字段名，其值改为 no_translation 行数）。

## 8. 下游验证要点（给实现/复审任务）

1. 纯函数转移表测试：§3 每行一例（含结构耗尽→untranslatable、retranslate 标记 no_translation 被拒、手动 apply 等于原文→untranslatable、复用继承全部七态）。
2. grep 门禁：`src/web` 内 `\.ok\b`（节点响应 ok 除外）、`retranslate_reason`、`channel === 'pending'`、`channel === 'no-translation'`、`reviewStatusOf` 应为零；`retranslate` 仅剩 glossary 域与 URL/文案。
3. 迁移测试：新鲜库无四列、有 state；v1 旧库夹具升级后行数不变、state 默认 untranslated；ensureColumns 不回加四列。
4. 集成：导入数字串→no_translation 且不入队；QA 结构失败多节点→untranslatable 且 target=原文；term 门禁未过→needs_retranslate 且导出带出候选；重译采纳→retranslated 且 selected 唯一；retry-failed 只捞 failed。
5. 一次性脚本在现网执行后 §6.4 四条全过，报告计数与 §1.6 对上。
