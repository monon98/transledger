# 35 · 导入任务完成流程与自动质量校验（自带译文导入 + 全量/增量校验）

> 现状基线：2026-12-22（HEAD e621eca + A1 目标翻译语言 / A2 Web 登录页工作树改动）
>
> 本文档合并原《35 · 导入任务完成流程》与原《36 · 导入自动全量校验改动点分析》（原 36 文档已并入并删除，不再单独存在）：§3、§4 保留改造前的样例实测与根因归因（溯源用），§5–§8 为已落地的现行实现。文中「全量校验」只指无基任务、零复用行或手动触发的路径；带 `baseTaskId` 且 `reusedRows.length > 0` 的导入走**增量校验**（只验非复用条目，见 §6、§7）。代码行号为 2026-12-22 对当前磁盘代码复查的值，定位优先用「文件 + 符号」。
> 样例任务：`Roundscape-2-261214.170627`（2026-12-14 17:06:27 创建，Asia/Shanghai），其数字来自只读查询 `data/translate.sqlite` 与 `data/daemon.log`；该任务为改造前历史数据（2026-12-14 口径），部署后手动跑一次全量校验（validate-all）即按新口径重新分组（校验幂等）。
> 适用范围：**导入包内自带译文的条目**（下称「自带译文导入」）。基于基任务复用（`baseTaskId`）与无译文未翻译导入是同一导入服务的另外两个分流，文中在相应步骤注明差异。

## 0. 术语对照（全局唯一表）

英文标识与中文名称的对照统一维护在全局唯一文档 [英文术语表](../glossary.md)，本文不再自维护副本；正文以中文名称为主，代码标识首次出现时括注。

## 1. 结论速览

| 问题 | 改造前 | 现行（已实现） |
|---|---|---|
| 导入后没有自动译文质量校验 | 属实且是代码现状：自带译文条目在导入写入时直接以 `translated`/`imported` 落台账，全程不跑任何检查（`task-import-service.ts:301-318`，改造前行号） | **导入在结算前自动跑质量校验**，与手动校验共用同一服务 `validateAllEntries`（`src/application/quality/validate-all.ts:74`），挂接点在导入结算之前（`task-import-service.ts` 导入收尾段，约 :420-437）；范围：有 `baseTaskId` 且 `reusedRows.length > 0` 时增量（`validateIdxFilter` 排除全部复用 idx，只验非复用条目），否则全量；手动 `POST /ledger/validate-all` 始终全量。校验失败不把已落库任务误判失败，仅记录 `validationError`（见 §7） |
| 手动全量校验后分组不对 | 只按 `byReason` 三维分组；`translated`（翻译完成）来态没有「转无需翻译 / 转保留原文」分支，1804 条整批落 `qa` 一桶（见 §4） | **全规则判定分流**：R1 命中转 `no_translation`、R2 命中转 `kept_original`，其余跑 R3+R4+R5，失败记 `state_reason` 三维 + 失败检查项名写入 `error` 列，并新增 `byCheck` / `byDisposition` 加法字段（见 §5、§6） |
| 改造前样例的预期构成 | 1804 条按优先序拆桶：427 条本应无需翻译（跳过形态）、381 条本应保留原文（同文无可译形态）、988 条译文未译（同文但形态可译）、8 条真实质量失败（见 §4.3） | 同口径复检存量任务：部署后对样例任务手动跑一次全量校验即应得到同样的四类落态，不回填存量数据 |

## 2. 完成流程总览（现行）

```mermaid
flowchart TD
  A[上传 zip 导入包] --> B[受理: 建任务行 + 解析词条/文件]
  B --> C[术语提取: 生成候选术语]
  C --> D{逐条分流}
  D -->|有基任务且哈希命中| E[复用行 origin=reused, 沿用旧 state]
  D -->|自带译文, 无基任务复用| F[导入行 origin=imported, state=translated<br/>写入时尚不校验]
  D -->|无译文且命中跳过规则（code 类受全局过滤开关控制）| G[no_translation, target=原文, 不入队]
  D -->|无译文且未命中跳过规则| H[untranslated + 入队为未翻译]
  E --> I[台账分批事务写入, 仅 untranslated/needs_retranslate 入队]
  F --> I
  G --> I
  H --> I
  I --> J[自动质量校验: 有 baseTaskId 且复用行>0 时增量(仅非复用条目), 否则全量<br/>按现行判定序复判: R1/R2 分流 + R3+R4+R5 门禁, 失败检查项记 error 列]
  J --> K[按校验后台账现状重算 pending / noTranslation<br/>再结算 tasks.status: pending=0 置 done, 否则 pending]
  K --> L[checkpoint=imported + 审计 task.import<br/>+ 广播 task-imported 带 validation 汇总]
  L --> M{校验顶层失败}
  M -->|是| N[任务照常结算, 记录 validationError, 前端提示手动全量校验]
  M -->|否| O[人工处设为需重译条目, 或启动重译运行]
  P[翻译审校页手动校验 POST /ledger/validate-all<br/>始终全量(支持同步/async job), 与导入自动校验共用同一服务] --> J
```

- **目标语言（A1）**：`POST /tasks` 与 `POST /tasks/import-zip` 接受可选 `targetLang`（19 种白名单）；未显式传入时按 基任务语言（有 `baseTaskId`）→ 全局导入默认（`app_settings.defaultTargetLang`，`GET/POST /settings/target-lang`，初始/损坏回落 `zh-CN`）解析；全局默认只决定新任务缺省，不能覆盖基任务，也不影响已有任务。显式值与基任务不一致返回 400 `base-task-lang-mismatch`，不支持的语言返回 400 `unsupported-target-lang`。Web 不再在前端选完语言后提交 `targetLang`（全局下拉切换即保存到服务端设置），由后端在创建时解析。解析结果落库 `tasks.target_lang`，后续开始翻译不传则沿用该值，旧任务无保存值时运行回落 `zh-CN`，已有译文后修改语言返回 `target-lang-locked`。导入流程本身（解析、复用、校验、结算）不因目标语言改变，术语规则和译文校验仍按源代码；翻译运行、产物登记与术语补译才消费该语言字段。

## 3. 改造前样例任务的逐步记录（溯源，2026-12-14 实测）

时间均为 epoch 毫秒换算的本地时间（Asia/Shanghai）。数据库证据表：`tasks`、`checkpoint`、`audit_log`、`ledger`、`queue`、`glossary`；日志证据文件：`data/daemon.log`。下表中的「导入完成结算」一步已与现行实现不同（现行在结算前插入自动质量校验：无基任务或零复用行时全量，带基任务且有复用行时增量，见 §2、§6 与 §7），其余为历史事实（2026-12-14 实测）。

| 步 | 动作 | 落点记录 | 本任务实测 |
|---|---|---|---|
| 1 | zip 受理 | `tasks` 行创建 | `created_at=1797239187082`（17:06:27.082）；日志 `entries=75976, files=13`，pid 10860 |
| 2 | 术语提取 | `glossary` 行（`task_id` 限定） | started 17:06:30.325（`sources=75976`）；done 17:06:31.588，`candidateCount=274`；这 274 条经查全部是 `candidate`（按 `kind` 分组只有候选一组） |
| 3 | 基任务复用匹配 | 复用行与匹配统计 | 本任务 `reused=0`，说明没有基任务复用（或无可复用命中）：审计 meta `reusedByState={}`；全部条目走「导入包自带译文」分流 |
| 4 | 逐条分流 | `ledger.channel/state`（旧字段名，现行列名为 `origin`） | 自带译文 75976 条全部写 `channel='imported', state='translated', state_reason=NULL`；`noTranslation=0`、`pending=0`——没有任何一条被分类为无需翻译，也没有未翻译条目 |
| 5 | 台账批量写入 | `ledger` + `queue` | 写入期间 `queue` 无新增；导入行 `ok=0`、`attempts=0`、`duration_ms=0`、`node_id=NULL`、`error=NULL`（75976 条全量如此核对） |
| 6 | 导入完成结算（改造前口径） | `tasks.status`、`checkpoint.stage='imported'`、审计、广播 | 17:06:38.581 完成（受理后约 11.5 秒）：`status='done'`；checkpoint `data={"stage":"done","done":75976,"total":75976,"terms":274,"reused":0,"imported":75976,"noTranslation":0,"pending":0}`。**此后没有任何自动校验记录，直到人工触发全量校验**（现行已改为结算前自动质量校验：无基任务或零复用行时全量，带基任务且有复用行时增量） |
| 7 | 人工全量校验受理 | 审计 `ledger.validate-all/started` | 17:07:28.477 开始（导入完成后约 50 秒）：meta `{"total":75976,"terms":274}`。日志里同秒先有一条 401 探针，随后带鉴权的请求返回 200 |
| 8 | 全量校验执行 | `ledger.state/state_reason`、`queue`、审计与返回的 `byReason` | 17:07:32.872 完成，`durationMs=4823`：`checked=75976, passed=74172, needsRetranslate=1804`，`byReason={"term":0,"qa":1804,"term_qa":0}`；其余释放计数全部为 0 |
| 9 | 校验后状态（改造前口径） | `ledger` 按 `state,state_reason` 分组；`queue.status` | `translated/NULL=74172`、`needs_retranslate/qa=1804`；`queue` 中 `pending=1804`；1804 条的 `error` 仍全为 NULL（现行校验会写入失败检查项名） |

## 4. 改造前的两个问题（根因）

### 4.1 为什么导入后没有自动质量校验

导入服务对四类条目的处理是写死的：复用行沿用基任务旧状态；**自带译文行无条件 `channel='imported', state='translated'`（旧字段名，现行列为 `origin`），不调用结构检查 / 语义检查 / 术语门禁中的任何一个**；文本分流分类只对**没有译文**的条目做，自带译文条目即使原文命中跳过规则、译文与原文相同，也不会被分类；无译文条目才走未翻译入队。后果是导入完成时任务页显示全部「翻译完成」且状态为 `done`，必须人工再点一次全量校验才暴露问题——这条路径上**根本没有校验这一步**，不是开关没打开。

对照翻译运行路径：翻译节点产出的译文在结算时是过门禁的（术语门禁与结构检查 + 集中结算 `resolveEntryState`），其中「译文等于原文且源文为无可译形态 → 保留原文」「门禁未过 → 门禁未过态」都有专门分支。**自带译文导入没有走这套结算，也没有等价的导入侧校验**，是行为不一致的源头。现行实现不让导入复用运行期结算（其输入含运输失败 / 翻译节点耗尽 / 历史版本等运行期语义，静态校验喂不出），而是新增静态校验服务（§7）统一供导入自动校验与手动校验调用；该服务默认全量，导入路径带基任务且有复用行时按 `idxFilter` 只验非复用条目。

### 4.2 为什么改造前手动全量校验的分组不符合预期

改造前全量校验的分组有三处结构性缺口：

1. **返回分组只有三维**：术语未过记 `term`、质量未过记 `qa`、两者都未过记 `term+qa`，前端提示按此显示。不按失败检查项分组，落库也不写失败检查项名（1804 条的 `error` 全为 NULL，事后无法按检查项复盘）。另注：本任务 `term=0` 是结构性结果——274 条术语全部是候选术语，门禁只查保留 / 固定术语，候选不参与，所以该维天然恒为 0。
2. **重分类分支不覆盖 `translated`（翻译完成）来态**：改造前有三条「转无需翻译」释放分支，只覆盖门禁未过行（当时为 `gate_failed`，2026-12-16 退休并入待选择）、`needs_retranslate(manual)`、`untranslated` 三种来态；自带译文导入的行来态全是 `translated`，只能走通用复检被整批判需重译。同一段文本，导入时无译文会判无需翻译、翻译运行产出相同译文会判保留原文、导入后全量校验却判需重译——这就是「分组不对」的具体形态。
3. **规则不全**：有译文行只跑术语门禁 + 结构 + 语义，缺文本分流分类（R1）与无可译形态判定（R2），见 §5 对照表。

### 4.3 改造前样例中 1804 条的实际构成（真实质量函数复检）

复检口径：术语取本任务术语库（任务限定 + 全局），检查用结构检查 + 语义检查真实函数。失败计数按检查项统计，**同一条可命中多项，不能与条目数直接相加**：

| 维度 | 分组 | 条数 | 说明 |
|---|---|---:|---|
| 按失败检查项 | `translated`（译文与原文相同） | 1794 | 语义检查要求译文与原文不同（源文全被保留 / 固定术语覆盖时例外）；本任务无此类覆盖，相同译文必然失败 |
| 按失败检查项 | `english-residue`（译文残留英文 ≥2 词） | 1240 | 与上一行重叠；结构检查项**零失败** |
| 按译文与原文关系 | 译文与原文相同 | 1794 | 全部落在需重译内 |
| 按译文与原文关系 | 译文不同、仅英文残留失败 | 10 | 真正可能的译文问题，样本见下 |
| 按文本分流分类（R1） | 命中 `command` / `code` / `id` / `numeric` | 315 / 102 / 6 / 4（合计 427） | 命令形、纯代码、标识符、纯数字等无需翻译形态（2026-12-17 前的历史抽样含已移除的单大写词规则） |
| 按文本分流分类（R1） | 未命中 | 1377 | 含大量正常英文词 / 短语被原样带入的条目 |
| 按无可译形态判定（R2） | 命中 | 711 | 与上两维重叠；命中者按翻译运行结算口径应是保留原文而非需重译 |

按「先跳过规则（R1）、再无可译形态（R2）、再译文与原文相同」优先序互斥拆桶（四行合计恰为 1804），即 §1 速览中的预期构成：无需翻译 427、保留原文 381、译文未译 988、真实质量失败 8（余 2 条译文与原文仅空白差异、已按跳过形态计入第一行）。样本：idx 3 源 `<Replace Guard: 853>` 同文，属代码形态；idx 27/31/35 专名同文；idx 23596 代码行仅去前导空格；idx 61143 残留 `captain`、idx 75665 残留 `Grants`/`hits` 是真实质量问题。

## 5. 现行规则全集（R1–R5）与调用对照

| # | 规则组 | 定义位置 | 内容 | 调用点（现行） |
|---|---|---|---|---|
| R1 | 文本分流规则注册表 `classifyEntryText`（`TEXT_RULES`） | `src/domain/text/rules.ts` | 共 23 条 = 22 条 skip + 1 条 rvpacker 打标规则 `in-game-name`（只打标）。skip 按序命中首个：`numeric` 2 条（纯数字/千分位/数字元组、hex 色值）；`code` 13 条（`pure-code`/`pure-symbol`/`call-expression`/`control-sequence`/`dollar-ref`/`colon-number`/`quote-fragment`/`code-comment`/`code-expression`/`plugin-requirement`/`shader-code`/`plugin-diagnostic`/`css-declaration`）；`id` 3 条（`id-token`/`resource-path`/`filename`）；`command` 4 条（`pascal-command`/`camel-command`/`command-sequence`/`notetag-line`）；单个首字母大写词不跳过（原 `single-capital-word` 规则 2026-12-17 移除）。全局代码片段过滤开关（`app_settings.filterCodeSnippets`，默认开启）关闭时 `ctx.filterCode=false`，仅 `code` 类 skip 规则不生效，`numeric`/`id`/`command` 仍照常跳过（各规则命中条件见 30 号 §1） | 导入写账本（仅无译文行，`task-import-service.ts` 导入时读取一次开关，关闭时同步释放继承自基任务的 `no_translation/code`）；全量校验（`validate-all.ts` 的 `settleByTextRules` / `classifyCached` 按当前开关分类，对有译文行同样生效）；队列领取过滤（`queue-service.ts` 的 `isSkippableText(source, { filterCode })`） |
| R2 | 无可译形态判定 `isUntranslatableShape` | `src/domain/text/special.ts`（符号定位，旧行号 :283-303 可能漂移） | 译文与原文完全相同且源文无可译形态（纯符号串、小写占比过低、词元重复 ≥3 次、词元全为标识符形态等）→ 正确保留原文 | 翻译运行结算（落 `kept_original/keep_original`）；校验同口径分流（见 §6） |
| R3 | 术语门禁 `checkTermGate` | `src/application/term/term-service.ts` | 保留术语原文须保留、固定术语译文须命中；仅保留 / 固定类参与，候选不参与 | 翻译运行；全量校验 |
| R4 | 结构检查 `structureChecks` | `src/application/quality/qa-gate.ts`（符号定位） | 6 项：空译文、占位符数、长度比、特殊字符串、标签序列、含下划线词 |
| R5 | 语义检查 `semanticChecks` | `qa-gate.ts`（约 :242 起；旧文 :188-232 已漂移） | 翻译完成（译文与原文不同；保留 / 固定全覆盖时例外）、英文残留（≥2 个未保护英文词元失败）、未译标记、固定术语命中；标记清单现行两处调用均传空，故标记项从不生成（登记待办，见 §8 D6） | 翻译运行；全量校验 |

另有一条仅运行期适用的规则不在静态校验范围：保留原文自动判定 `keepOriginalHit`（依赖历史译文版本核对，静态校验无版本语义）。静态校验可跑的规则全集 = **R1 + R2 + R3 + R4 + R5**；改造前手动校验对有译文行只跑 R3+R4+R5，正是 1804 条「全归质量维」的代码级原因。

## 6. 现行判定序与分组口径（校验服务，默认全量；导入带基任务且有复用行时增量）

服务入口 `validateAllEntries`（`src/application/quality/validate-all.ts:74`），导入自动校验与手动校验共用同一份逻辑；手动校验路由 `POST /ledger/validate-all` 注册在 `src/presentation/http/routes/ledger/ledger-validate-routes.ts:62`（旧入口行号已随续拆失效），现已支持 `async: true` 的 job 模式（实现 `:62-84`；状态查询 `GET /ledger/validate-all/:jobId` 在 `:50`、当前任务 `GET /ledger/validate-all/current` 在 `:46`、取消 `POST /ledger/validate-all/:jobId/cancel` 在 `:55`，详见 [12-api.md](../design/12-api.md)）。导入自动校验的范围由 `idxFilter` 决定：有 `baseTaskId` 且 `reusedRows.length > 0` 时只验非复用条目（见 §7），否则全量。按行当前状态分派：

| 行来态 | 分支 | 处置 | 计入返回计数 |
|---|---|---|---|
| 人工豁免（终态 `translated`/`no_translation`/`kept_original` 且 `origin='manual'` 或 `state_reason='manual_keep'`） | `validate-all.ts:176` | 跳过，不复查；非终态的 `needs_retranslate` 即使渠道为 manual 也不豁免，仍走下方释放/复检 | `skipped` |
| `kept_original`（自动） | `:179-192` | 先判 `state_reason='manual_keep'` 或仍命中保留术语 → 保持跳过；否则先判 R1：命中 → `settleNoTranslationEntry` 转无需翻译并删队列行；未命中且同文无可译形态（R2）→ 保持；其余 → `markLedgerRetranslate('revalidate')` 设为需重译 | R1 命中 `releasedToNoTranslation`；R2 保持/命中保留术语 `skipped`；转需重译 `releasedKept` |
| `retranslated`（待选择） | `:244-266` | 若 `hasEntryVersions` 为真 → **直接 `skipped`**，保留候选版本供人工选版（不改状态）；仅无候选版本时：命中 R1 → `settleNoTranslationEntry` 转无需翻译并删队列行；否则 `markLedgerNeedsRetranslate('revalidate')` 设为需重译并入队 | 有候选：`skipped`（终态统计入 `pendingSelection`）；无候选 R1 命中：`releasedToNoTranslation`；无候选未命中：`releasedZeroCandidate` |
| `no_translation` | 释放三 | 重判不命中 R1 → 清译文转未翻译并入队；仍命中则保持（关闭代码片段过滤后，原 `code` 类存量不再命中而被释放） | `releasedNoTranslation` / `skipped` |
| `needs_retranslate` 且原因为 `manual` | 释放四 | 命中 R1 → 转无需翻译；否则跳过（不复检） | `releasedToNoTranslation` / `skipped` |
| `untranslated` | 释放五 | 命中 R1 → 转无需翻译；否则保持未翻译 | 计 `checked`、`releasedToNoTranslation` |
| `needs_retranslate`（非 manual，`:180`） | 复检 | 先走 R1/R2 前置分流；再复检现行译文：通过 → 恢复翻译完成并删队列行；译文为空 → 降未译；失败保持需重译并**刷新**状态原因与 `error` 检查项名（不重复计入三维） | `restoredNeeds` / `resetUntranslated` |
| `translated`（`:268-286`） | 全规则判定 | 先前置分流：R1 → 无需翻译、R2 → 保留原文；其余跑 R3+R4+R5 全过保持（写 `validate_sig`），未过 → 需重译并按三维计桶、清签名；`validate_sig` 与当前签名一致的行直接计通过（见下） | `passed` / `byReason.*` / `byDisposition.*` / `byCheck` |

**两种「增量」不要混淆**：①**导入范围增量**——`idxFilter` 排除复用行，只校验本次导入的非复用条目，断点/审计/广播的 `validation` 写 `scope:'incremental'` 与 `reusedSkipped: reusedRows.length`；②**单行签名跳过**——`translated` 行的 `validate_sig` 由 `source + target + 术语集摘要 + RULES_VERSION('rv6') + filterCode 开关位` 计算，签名一致则直接计 `passed`、跳过 R1/R2 与全部门禁（`checked`/`passed` 口径不变）；规则版本、术语集或代码片段过滤开关变化时签名不同，会重新走完整判定。

**统一判定序（有译文行，首个命中即落态）**：

| 序 | 判定 | 落态 | 计数归属 |
|---|---|---|---|
| 0 | 人工豁免 | 不动 | `skipped` |
| 1 | 源文为空 | 不动 | `skipped` |
| 2 | 译文为空 | 未译（现行置态兼容，仍计入质量维） | `byCheck` 记空译文 / 翻译完成项 |
| 3 | R1 文本分流命中 | 无需翻译（原因为 skipReason 值，如 `code`），译文归一为源文、删队列行 | `byDisposition.toNoTranslation` |
| 4 | R2 同文无可译形态（且非保留 / 固定全覆盖） | 保留原文（`keep_original`），删队列行 | `byDisposition.toKeptOriginal` |
| 5 | R3+R4+R5 全跑 | 全过保持；未过 → 需重译，`state_reason` 维持三维，**失败检查项名同时写入 `error` 列**（逗号拼接，术语门禁失败统一记 `term-gate` 置首位；翻译运行结算待选择行与全量校验需重译行同口径） | `byReason` 三维（兼容）+ `byCheck` 按检查项计数（可重叠） |

分组三层口径分工明确：`state` 给任务页看大类，`state_reason` 给按原因筛选看三维，`error` 列 + `byCheck` 给失败检查项复盘；`byDisposition` 单独披露 R1/R2 分流条数。改 `state_reason` 为检查项名会破坏既有按原因分组 / 筛选的消费方，故不采用（决策 D7）。

## 7. 实现落点（按文件）

- **`src/application/quality/validate-all.ts`（核心服务）**：`validateAllEntries(deps)`（`:74`）汇总计数对象；判定序与 `error` 列写入在此实现；审计（`ledger.validate-all` 的 started/ok/failed，`scope` 为 `idxFilter ? 'incremental' : 'full'`）与日志下沉至服务，导入与手动两条路径记录一致；分页 1000 条 / 页，逐页支持中止回调、让出事件循环、进度回调（导入路径传入，避免长时间阻塞）。`deps.idxFilter`（`:65-67`，循环内 `:165-166` 按 idx 过滤）只验给定 idx 集，过滤外条目不进入 `checked`/`passed`，`total`（progressTotal）为过滤集大小。单行增量校验签名 `RULES_VERSION = 'rv6'` 且包含代码片段过滤开关位；开关关闭时 `classifyEntryText` 仅忽略 `code` 类规则。
- **`src/presentation/http/routes/ledger/ledger-validate-routes.ts`**：`POST /ledger/validate-all`（`:62` 注册，body `{ taskId, async? }`）默认同步调用服务并原样返回；`async: true` 时后台运行并立即返回 `202 { ok:true, jobId, taskId, status:'running', total }`，通过 `GET /ledger/validate-all/:jobId`（`:50`）轮询进度/结果、`GET /ledger/validate-all/current`（`:46`）取当前/最近任务、`POST /ledger/validate-all/:jobId/cancel`（`:55`）取消；同一时刻只允许一个全量校验在跑（重复请求返回 `{ error, jobId, status:'running' }`）；完成时广播 `validate-done`。响应新增 `byCheck`、`byDisposition` 为纯增量字段，旧前端忽略未知字段。
- **`src/infrastructure/storage/repositories/ledger.ts`**：`markLedgerNeedsRetranslate`（`:163`）增可选 `error` 参数；新增结算函数 `settleKeptOriginalEntry`（`:225`，置保留原文 + 删队列行；不复用写 `manual_keep` 的旧函数，语义相反）、`updateLedgerNeedsRetranslateReason`（`:231`，复检失败时刷新原因与检查项名）；`settleNoTranslationEntry`（`:219`）与 `restoreLedgerTranslated`（`:180`，现追加清 `error`）。
- **`src/application/task/task-import-service.ts`（导入挂接，约 :420-437）**：写账本与模板落盘完成之后、状态结算之前同步调用自动质量校验（术语提取先于写账本落库，校验读到的术语集完整）；导入进度增 `validate` 阶段。**校验范围**：仅当请求带 `baseTaskId` 且 `reusedRows.length > 0` 时走增量校验，`validateIdxFilter` 排除全部复用行 idx、只验非复用条目；无基任务或零复用行时全量。**独立错误隔离**：校验抛错只记日志 + 审计 `task.import-validate/failed` + 记录 `validationError`，绝不冒泡到导入主兜底（会把已落库任务误标失败）；用户中止导入（`IMPORT_ABORTED`）例外上抛。结算计数按校验后台账现状重算：待办数 = 状态为未译 / 需重译条数，无需翻译数 = 无需翻译状态条数，任务状态据此定 `done`/`pending`；断点记录（`setImportCheckpoint(id, 'imported', ...)`）、`task.import` 审计 meta 与 `task-imported` 广播携带 `validation` 汇总（失败时为 `validationError`），字段含 `checked`、`passed`、`needsRetranslate`、`existingNeedsRetranslate`、`releasedZeroCandidate`、`currentNeedsRetranslate`、`pendingSelection`、`untranslatedRemaining`、`byReason`、`byCheck`、`byDisposition`、`scope`（`'incremental' | 'full'`）、增量时的 `reusedSkipped: reusedRows.length` 与 `durationMs`。代码片段过滤开关在导入时读取一次作用于本次分流；关闭时跳过判定只命中 `numeric`/`id`/`command`，并把继承自基任务的 `no_translation/code` 行按当前规则重判，不再命中的转 `untranslated` 并入队。
- **前端（最小承接）**：`web/src/utils.ts` 导入阶段文案增「质量校验」，并提供校验项中文文案映射（`checkNameZh` / `formatCheckCounts` / `formatCheckErrorList`）；`web/src/import-flow.ts`（A4 自 `web/src/main.ts` 拆出）导入完成提示拼接自动校验摘要（通过数 / 需重译数 / 未过检查项中文名称 / 分流转数，失败时提示手动全量校验）；`web/src/pages/review.ts` 手动校验提示追加审校调整、未过检查项中文名称与改判条数明细；`web/src/pages/retranslate.ts` 需重译条目失败原因同样显示中文检查项名称，不向用户暴露内部检查项键名。

测试覆盖：`tests/integration/http/ledger-validate.test.ts` 的 T5 用例（R1 转无需翻译、R2 转保留原文、真实残留判需重译且 `error` 含检查项名、通过行不变）；`tests/integration/http/task-import.test.ts` 的导入自动校验用例（五形态夹具端到端落态、断点记录含校验汇总、任务状态与校验后待办一致）。注：既有「继承术语」用例的人工注入需重译夹具已改为真实术语违例（保留术语在源文而译文缺失），因导入自动校验会按现行语义复检人工注入行——该用例断言的继承语义不变。

## 8. 决策记录（D1–D7，均已采纳）

| 编号 | 决策 | 采纳口径 | 否决备选及原因 |
|---|---|---|---|
| D1 | R1 跳过形态落态 | `no_translation/<skipReason>`（与无译文导入行口径一致） | 落保留原文——与现行导出 / 进度计数口径冲突 |
| D2 | R2 同文无可译形态落态 | `kept_original/keep_original`（与运行期结算一致；附带 `kept_original` 来态同文命中 R2 时保留终态不释放） | 落无需翻译——同一词条在两条路径下终态不同 |
| D3 | 校验时机 | 同步在导入结算前跑完（导入本身即后台异步流，76k 行量级约 5 秒，不阻塞请求响应；该耗时为 2026-12-15 前后改造时测量） | 导入完成后异步另起——需新中间状态与前端两段式提示，改造面大 |
| D4 | 校验范围与自动运行 | 有 `baseTaskId` 且 `reusedRows.length > 0` → 增量：`validateIdxFilter` 排除全部复用 idx，只验非复用条目；无基任务或零复用 → 全量；手动 `POST /ledger/validate-all` 始终全量。复用行沿用基任务的状态与译文，不重新过门禁。导入完成后不自动开跑翻译（现行源码无 `autoRun` 逻辑），需人工 `POST /tasks/:id/run`；校验产生的需重译行在运行时被补入队列 | 复用行一并复检——会用新任务术语集重判基任务已确认的终态，且徒增耗时；故仅在手动全量校验时复检，并在 `validation` 元数据用 `scope:'incremental'` + `reusedSkipped` 明示跳过数。旧文「`autoRun` 维持现行触发」已过时：现行代码无此逻辑 |
| D5 | 校验顶层失败的任务状态 | 任务按校验前待办口径照常结算（不判失败），记录 `validationError` 并在前端提示可手动重跑 | 判失败——落库数据被状态掩盖，须整单重导入 |
| D6 | 未译标记检查项 | 维持现行空标记清单（无标记配置来源，标记项从不生成；登记后续待办） | 新增设置项维护标记表——超出本轮范围，另行确认 |
| D7 | 分组口径呈现 | `state_reason` 维持三维，失败检查项名另存 `error` 列 + 响应新增 `byCheck`/`byDisposition` | 改 `state_reason` 为检查项名——破坏按原因分组 / 筛选消费方，须全链路核对 |

## 9. 不改范围、存量处置与验证记录

- **不改范围**：判定规则本体（结构 / 语义检查、文本分流注册表、无可译形态、术语门禁）不新写规则，只增调用；未译标记清单问题不在本轮修（D6）；翻译运行结算路径与手动校验路由路径行为保持兼容（除新增判定序与 `error` 列外）；存量任务数据不回填，部署后手动跑一次全量校验即可按新口径重分组（幂等）。
- **风险与验证**：抽取服务函数为主要回归风险点，实现时先保证既有校验分支测试全绿再加新用例；导入结算依赖校验后计数，须覆盖混合形态夹具（三者口径一致）。成文时验证记录（历史测量，日期未记录；口径：改造落地当时全量 vitest）：主 / 测试 / 前端三套类型检查、改动文件 lint、前端构建均为 0 退出；全量测试 479 passed（38 文件，含新增 T5 与导入自动校验用例）；导入日志实证链为 `validate-all started → done → task import done`。2026-12-22 本机复测：`pnpm test` 全量（含 A1 目标翻译语言 / A2 登录页 / A3 目录归纳工作树改动）109 个测试文件、1230 条用例全部通过（约 22s，见 [13-test-cases.md](13-test-cases.md)）。

## 10. 导入任务完成判定清单（现行口径）

一个自带译文的导入任务，在现行代码下「导入完成」保证结构完整且已自动做过质量校验（无基任务或零复用行时全量；带基任务且有复用行时增量，仅校验非复用条目，复用行保持基任务原状态与译文）。验收时按序核对：

1. `tasks.status` 与 `checkpoint.stage='imported'` 已落定，且断点记录 `done=total`；
2. 审计有 `task.import/result=done` 一条，meta 中 `imported + reused + noTranslation + pending = total` 对得上（`pending`/`noTranslation` 为校验后口径），且 meta 含 `validation` 汇总（校验失败时为 `validationError`，属例外路径，任务仍照常结算）；
3. `ledger` 按来源 `origin` 分组核对条数（`free` / `reused` / `imported` / `manual`；未译与无需翻译行 `origin` 为 NULL；旧字段名 `channel` 已迁移为 `origin`），`queue` 只应含 `untranslated/needs_retranslate` 行；
4. 审计另有 `ledger.validate-all` 的 `started` 与 `ok` 两条（自动校验在导入链内执行，时间戳在 `task.import` 之前）：全量时 `checked` 应等于任务总条数；增量时 `validation.scope='incremental'` 且带 `reusedSkipped`（= 复用行数），`checked` 只覆盖非复用条目（`total` 为过滤集大小，不是任务总条数）；
5. 校验后按 `state,state_reason` 分组应能拆出无需翻译 / 保留原文两类；按 `error` 分组可复盘失败检查项；`queue` 中 `pending` 条数应与校验后台账的待办（未译 + 需重译）一致，不要拿 `needsRetranslate` 与 `queue.pending` 直接相等（`needsRetranslate` 只统计 `translated` 来态门禁未过数；`releasedZeroCandidate` 等另有计数；`error` 为检查项名、`byCheck` 计数可重叠，不要拿 `byCheck` 合计与条目数对账）；
6. 存量任务（改造前导入）首次手动全量校验后按同样口径复查；出现大批「译文与原文相同」时先按 §6 判定序看落态（应已分流至无需翻译 / 保留原文 / 需重译三类），不要直接对整桶点重译。

## 11. 复现只读核对语句

```sql
-- 任务与导入结算（含自动校验审计顺序）
SELECT * FROM tasks WHERE id = 'Roundscape-2-261214.170627';
SELECT stage, data, updated_at FROM checkpoint WHERE task_id = 'Roundscape-2-261214.170627';
SELECT action, result, ts, meta FROM audit_log WHERE task_id = 'Roundscape-2-261214.170627' ORDER BY ts;

-- 校验后分组：状态 / 原因 / 失败检查项
SELECT state, state_reason, COUNT(*) FROM ledger
 WHERE task_id = 'Roundscape-2-261214.170627' GROUP BY 1, 2 ORDER BY 3 DESC;
SELECT error, COUNT(*) FROM ledger
 WHERE task_id = 'Roundscape-2-261214.170627' AND state = 'needs_retranslate' GROUP BY 1 ORDER BY 2 DESC;
SELECT status, COUNT(*) FROM queue WHERE task_id = 'Roundscape-2-261214.170627' GROUP BY 1;
SELECT kind, COUNT(*) FROM glossary WHERE task_id = 'Roundscape-2-261214.170627' GROUP BY 1;
```

日志侧：`Select-String -LiteralPath data\daemon.log -Pattern 'Roundscape-2-261214.170627'` 可取回受理、术语提取、导入、校验开始 / 完成关键行（现行导入链内依次为 `validate-all started`、`validate-all done`、`task import done`）。

## 12. 运行稳定性优化注记（2026-12-15）

针对「19 万行任务导入后守护进程事件循环长时阻塞」与「并发爬坡被误压」的实测问题，做了以下与导入校验链无关、但与运行期密切相关的加固（落点行号以当前代码为准）：

- **停滞留证**：守护级资源监控在单 tick 漂移超 3000ms 时写 `process.report` 到 `data/reports/stall-*.json`（JS 栈/堆/句柄），每 episode 一次并落告警日志（`src/presentation/http/server-app.ts`、`src/application/translation/resource-pressure.ts` 的 `onStall`）。
- **循环延迟阈值放宽**：中压/高压默认由 50/100ms 改为 250/1000ms（可由环境变量 `TRANSLATE_LOOP_MEDIUM_MS`、`TRANSLATE_LOOP_HIGH_MS` 覆盖）；原阈值下常规同步查询即让 P95 常态 55–106ms，爬坡被持续跳过/折半。
- **内存限额默认 2G（仅应用侧）**：`TRANSLATE_MEM_LIMIT_MB` 未显式设置时默认 2048MB；pm2 生态配置保持静态同值（2048M）不做动态注入（`src/config/env.ts`、`ecosystem.config.cjs`）。
- **全量校验让步**：校验服务每页默认 `setImmediate` 让步，未传 `yieldToLoop` 的手动校验也不再整段占住事件循环（`src/application/quality/validate-all.ts`）。
- **台账服务端分页**：`GET /ledger?paged=1` 支持状态、原文/译文关键词（AND）、正则（区分大小写）过滤下推并返回全量状态计数；未分页整表拉取超 5 万行直接拒绝并提示用分页（`src/presentation/http/routes/ledger/ledger-query-routes.ts`、`src/infrastructure/storage/repositories/ledger.ts` 的 `listLedgerPage`）；翻译审校页已改走该通道。
- **聚合缓存与索引**：`/tasks` 聚合结果 1.5 秒 TTL 缓存（进行中状态仍实时计算）；新增表达式索引 `idx_ledger_task_state_done` 使聚合它的 GROUP BY 全程走索引（迁移 v4，`src/infrastructure/storage/migrations.ts`）。
- **日志尾窗与缓存**：`GET /logs` 的 tail 模式改尾部窗口展开读取（返回最后 N 条匹配，窗口达文件头时 total 精确）；全部模式按文件 mtime+size 指纹缓存查询结果（`src/presentation/http/routes/ops/ops-log-routes.ts`）。
- **堆对齐**：堆上限只能由启动参数设置（运行时改无效，已实测）；pm2 静态配置带 `--max-old-space-size=1536`，pnpm dev 启动时日志打印推荐值（内存限额 ×75%）供人工对齐（`src/runtime/daemon/server.ts`、`ecosystem.config.cjs`）。
