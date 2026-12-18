# 翻译过滤与质量门禁（统一文档）

> 本文是过滤与门禁的**单一权威入口**：上半部分（§0 概览）一页看懂全链路；下半部分（§1–§6 详细）按代码事实逐层展开。
> 状态定义与转移表的完整定义在 [34-entry-state-management.md](34-entry-state-management.md) §1–§2，本文 §3 只做结算摘要。
> 旧文档中关于门禁的历史段落（如已废弃的 `retranslate_reason` 列）已删除或改指针，不再维护；判据以本文与代码为准。
> 维护约定（2026-12-13）：过滤与门禁主题全局只维护本文一份；旧文档相关章节已删除并以指针回链本文，后续新增规则只补本文对应层。

## 0. 概览：一页看懂过滤链

```mermaid
flowchart TD
    A[导入文件/压缩包] --> B{增量复用命中?<br/>同 source_hash 基任务已译}
    B -- 是 --> C1[继承译文与状态<br/>origin=reused]
    B -- 否 --> C2{自带译文?}
    C2 -- 是 --> C3[落 translated<br/>不判跳过]
    C2 -- 否 --> D{命中跳过规则?<br/>17 类谓词, 见 §1}
    D -- 是 --> C4[no_translation<br/>target=原文, 不入队]
    D -- 否 --> E[untranslated 入队]
    E --> F{运行复用?<br/>同 hash 已有已译兄弟}
    F -- 是 --> G[合成候选走门禁]
    F -- 否 --> H[发送节点翻译]
    H --> G
    G --> I{术语门禁 + QA 门禁<br/>见 §2}
    I -- 过 --> J[translated]
    I -- 未过 --> K{特殊逃生门<br/>见 §3}
    K -- 保留原文判定命中 --> L[kept_original]
    K -- 译文==原文且无可译形态 --> L
    K -- 否 --> M[全节点遍历仍未过<br/>retranslated 待选择<br/>error=失败检查名]
    J --> N[导出按导入形状回填]
    L --> N
    C4 --> N
```

| 层 | 回答的问题 | 判定代码 | 详细节 |
| --- | --- | --- | --- |
| 导入复用 | 基任务有没有现成译文？ | `task-import-service.ts`（hash 匹配，存量基任务格式通配） | §5 |
| 跳过分类 | 这条根本不用译吗？ | `src/domain/text/rules.ts` + `special.ts` | §1 |
| 运行复用 | 本任务内同原文译过吗？ | `run-translation.ts` 批次分区 | §5 |
| QA/术语门禁 | 候选译文能采纳吗？ | `src/application/quality/qa-gate.ts`、`src/application/term/term-service.ts` | §2 |
| 结算状态机 | 落哪个状态？ | `src/infrastructure/storage/ledger.ts` `resolveEntryState` | §3（权威转移表见 34 号 §2） |
| 保留原文链路 | 何时保留原文、删术语后怎么办？ | keep 判定 / 删除联动 / 全量校验释放 | §4 |
| 全量校验 | 存量误判怎么纠正？ | `POST /ledger/validate-all` | §4.3 |

关键计数口径：进度分母为总词条；`no_translation`/`kept_original`/`retranslated`（待选择）的 target 都是原文，导出时带出原文，但恢复路径不同（见 34 号 §1）。

## 1. 详细：导入跳过规则

注册表 `TEXT_RULES`（`rules.ts`），按序命中第一条生效；`state_reason` 取命中规则的 `skipReason`。仅作用于**无自带译文且未被增量复用命中**的条目（`task-import-service.ts` 结算分流）。

| # | 规则 id | reason | 命中条件（摘要） |
| --- | --- | --- | --- |
| 1 | `numeric` | numeric | 纯数字/千分位/百分比/数字日期/数字元组（全角数字先归一） |
| 2 | `hex-color` | numeric | 十六进制色值整条（`#000`、`#14151f`、`#rrggbbaa`） |
| 3 | `pure-code` | code | function/return/if/for 语句形；赋值且单词 ≤6；`{}`/`;` 组合且单词少的行 |
| 4 | `pure-symbol` | code | 纯符号串：无任何字母/数字（如 `--`、`====`、单独 `$`；纯标点条目同样命中） |
| 5 | `call-expression` | code | `$对象.方法(参数)` 单行调用（调用前无空格，参数内无正文词） |
| 6 | `control-sequence` | code | `\N[..]`/`\C[..]` 等控制码开头行，剥离转义与方括号后无 ≥3 字母词 |
| 7 | `dollar-ref` | code | 纯变量链 `$gameVariables.value`、纯 $ 表达式，或脚本比较式（`$line -eq 'on` 类 `-eq/-ne/-le` 等运算符） |
| 8 | `colon-number` | code | 「标识符: 数字」编号标签整行，后续可跟冒号数字组（如 `potion: 176`；冒号后非纯数字不命中） |
| 9 | `quote-fragment` | code | 引号碎片：双引号奇数且以引号开头/结尾的截断串（`"KatelynFace_2`、`10px "`），或单引号开头的列表碎片（`'RSCinzel',`；中文引语与成句引语不命中） |
| 10 | `id-token` | id | 字母+数字后缀的资源编号、蛇形单 token（单下划线起即可，如 `use_item`、`_cw`）、长字母数字交错串、全大写标签+数字参数行（`MOUSE ICON 1516`；单个全大写词+数字如 LEVEL 5 不命中） |
| 11 | `resource-path` | id | 无空白资源路径：末尾斜杠、或最后一段带扩展名、或三段以上（如 `img/doodads/`、`data/enemies.json`；普通单词斜杠组合如 and/or 不命中），或协议相对 URL（`//forums.../`） |
| 12 | `filename` | id | 文件名整条：无空白、已知资产扩展名结尾（如 `Doodads.json`、`.png`） |
| 13 | `pascal-command` | command | 大驼峰指令名：无空白、长度 ≥4、≥2 大写 + ≥1 小写（如 `ShowMessage`） |
| 14 | `camel-command` | command | 小驼峰单 token 指令名：小写开头、含小写→大写跳变、无空白、长 ≥4（如 `onClickSound`、`isPause`；iPhone 类品牌单字为已知误判面） |
| 15 | `command-sequence` | command | 含驼峰化合物 token 的短命令串 |
| 16 | `notetag-line` | command | 单个 `<...>` 整行（参数为数字/短词、无句末标点、词 ≤6），或多标签以 `\#` 串联的复合链（段内词 ≤4） |

打标（不跳过）：`in-game-name` —— IN-GAME 前缀词条打标，格式内语义保留译文前缀。

设计要点：
- 谓词只看原文文本（+ txt 的 inGame 上下文），不查术语表；正文提及 `$` 变量、带空格的短语刻意不命中。
- 2026-12-17 移除 `single-capital-word` 规则（原规则把 `Frame`、`Patch`、`Oakshire`、`Leave`、`Complete` 等自然词/专名/标签整行判成指令 skip）：单个首字母大写词交给正常翻译；全量校验规则版本升至 `rv2`，存量 `no_translation` 重判后不再命中跳过规则的条目转为待译入队。
- 这些规则的历史背景与逐类正反例见 `tests/unit/text/special.test.ts`、`rules.test.ts`。
- 2026-12-15 增补（源于 ManualTransFile 任务未译残片复盘）：色值、纯符号、文件名、协议相对 URL、小驼峰指令、引号碎片、脚本比较运算符、全大写标签+数字参数、蛇形放宽至单下划线——均只拦"整条即残片"形态，不扩到含正文词的句子；单引号奇数（撇号）、无 CJK 短条、数字重条、≤3 字短条经抽样确认误伤面大，明确不设规则。

## 2. 详细：QA 与术语门禁

候选译文逐条判定，判定顺序：发送前保护恢复（标签占位符还原、`#` 换行还原）→ 术语门禁 → 结构/语义检查。

术语占位符严格校验先于上述检查：存在占位符的候选必须每个预期 token 恰出现一次且无游离 token；
失败原因（`missing`/`duplicate`/`unexpected`）落 warn 日志、失败项名 `term-placeholder`，
且该候选不写入 `entry_versions`（详见 28 号 §5、34 号 §5）。

### 2.1 结构检查（`structureChecks`）

| 检查 | 判据 |
| --- | --- |
| `non-empty-target` | 译文 trim 后非空 |
| `placeholder-count` | `{...}` 占位符计数源=译（精确计数） |
| `length-ratio` | CJK 归一长度比 ∈ (0.15, 8)；CJK 字符按字计、拉丁部分按词计 |
| `special-char-runs` | 特殊字符运行 multiset 精确相等（全角标点先归一为半角；`[[` ≠ `[[[`） |
| `tag-sequence` | HTML/Twine 标签序列按序全等（标签名小写化，宏为 `<<name`） |
| `&/underscore-words` | `&`/`_` 开头单词计数源=译 |

### 2.2 语义检查（`semanticChecks`）

| 检查 | 判据 |
| --- | --- |
| `translated` | 译文非空且 ≠原文；除非源文被 keep/fixed 术语全覆盖（全覆盖才允许原文即译文） |
| `english-residue` | 译文去标签后，两个以上不在标签/专名保护（源文非句首大写词、全大写缩略）与候补/保留/固定术语允许集内的英文单词（去重计数）→ 未过，需重译 |
| `no-untranslated-<marker>` | 不含未翻译标记（当前调用方传空列表，未启用） |
| `contains-fixed-<term>` | 源文命中的 fixed 术语，其固定译文子串必须全部出现在译文；命中与子串判定均复用统一匹配器（大小写敏感、ASCII 词边界、长术语优先），与术语门禁同口径，避免短术语在长单词内部误报 |

### 2.3 术语门禁（`checkTermGate`）

- 仅 `keep` / `fixed` 参与（存量 `candidate` 由调用方按 keep 归一）；
- 匹配统一走 `src/domain/term/term-matcher.ts`：大小写敏感、字面量精确、ASCII 词边界（术语首尾为 `[A-Za-z0-9_]` 时生效），含空格/符号/CJK 的术语按原文命中；有效术语按任务级优先、原文精确去重（详见 31 号 §4）；
- keep：源文命中的保留词必须按统一匹配器原样出现在译文；
- fixed：`translation` 非空且不等于术语原文时参与，源文命中则译文必须包含其 `translation`；空译文 fixed 跳过不判（31 号 §5 空 fixed 自动补译/待补译）；
- 长术语优先：长术语命中时，其子串短术语不单独判（防重复计罚）。
- 语义检查 `contains-fixed-*` 与 `isSourceEntirelyFixedTerms` 复用同一匹配器与长术语优先规则；`qa-gate.ts` 不再用裸 `includes`/`split` 判术语。

## 3. 详细：结算状态机（摘要）

权威转移表在 [34 号 §2](34-entry-state-management.md)；`resolveEntryState`（`ledger.ts`）按以下优先级单次结算：

```mermaid
stateDiagram-v2
    [*] --> untranslated
    untranslated --> translated: 门禁全过（首次）
    translated --> needs_retranslate: 标记/门禁未过/术语删除联动
    needs_retranslate --> retranslated: 重译全节点遍历仍未过门禁（待选择）
    needs_retranslate --> kept_original: 保留原文判定/无可译形态
    untranslated --> retranslated: 门禁未过且全节点遍历耗尽（待选择）
    retranslated --> needs_retranslate: 手动置需重译
    untranslated --> no_translation: 导入跳过分类/全量校验重分类
    no_translation --> untranslated: 全量校验重判不再命中
    needs_retranslate --> no_translation: 全量校验重分类命中跳过
    retranslated --> no_translation: 全量校验重分类命中跳过
    retranslated --> translated: 选择版本采纳
```

结算优先级（同条目一次尝试多信号并存时）：运输失败回队 > 保留原文自动判定 > 译文等于原文且无可译形态（`isUntranslatableShape`：小写占比 <0.45 / 词重复 ≥3 / 全标识符词元）→ `kept_original` > 结构耗尽 `retranslated/structure` > 术语/QA 未过 `retranslated/gate`（error 记录失败检查名；全节点收集全部失败时为最后一个被评估候选的失败名）> 成功采纳（清版本行）> 节点失败 `failed`。

版本留痕：每次尝试的候选译文即入册（同文本去重、selected=0），全节点遍历仍未过门禁时保留在待选择条目上供挑选；任一采纳（过门禁/手动应用/选版）删除全部版本行；保留原文同样清全部版本行。手动保留原文（含手动译文保存为源文）在清版本前把旧译文写入 `entry_backups` 单条备份（每词条仅保留最近一次），可经 `POST /ledger/:taskId/:idx/restore-backup` 找回；自动保留原文不生成备份，置需重译/校验/删除任务不影响该备份（删除任务时随任务清理）。

## 4. 详细：保留原文链路

### 4.1 自动判定（`keepOriginalHit`）

节点成功但术语门禁未过、源文命中 keep 词（词边界匹配）、且历次版本与本次候选译文都不含该词 → 原文行保留、术语不译。首次翻译同样判定（不限重译）。reason=`keep_original`（自动）。

### 4.2 手动保留与二分源

手动「不翻译/保持原文」、批量保留、手动译文等于原文 → `kept_original`、reason=`manual_keep`、`origin='manual'`，旧译文与节点备份到 `entry_backups`，与自动来源可查区分；手动保留不被任何自动逻辑释放，自动重译标记默认跳过人工条目（`origin='manual'` 或 `state_reason='manual_keep'`），并在响应/任务中返回 `skippedManual`；显式 `includeManual=true` 才强制纳入。

术语层同样区分人工与自动：`glossary.target_source='manual'` 的一键翻译默认跳过，仅显式 `overwriteManual=true` 才覆盖；人工译文/人工保留的 `origin='manual'` 与 `node_id` 分离，`node_id` 保留真实产生节点；术语联动/重译标记默认跳过人工台账条目并返回 `skippedManual`，显式 `includeManual=true` 才强制纳入。

### 4.3 删除联动与全量校验释放

- **删除术语**（`DELETE /glossary/:term`）：若当前作用域查到术语行（keep/fixed 两态一致），命中的已结算词条同步重置为 `needs_retranslate`（reason=`glossary`）并入队，**target 不修改**；`manual_keep` 不动；全局删除时仍保有同名任务级术语行的任务除外；行未命中且 `retranslateAffected=1` 时异步按统一匹配器标记源文命中词条并广播 `glossary-retranslate-done`（完整口径见 31 号 §5）。
- **全量校验**（`POST /ledger/validate-all`）：除手动调整到最终状态的条目（手动录入译文 / 手动保留原文）外全部条目都复检——自动 kept 不再命中 keep 词 → 置需重译（`revalidate`）；`retranslated`（待选择）、manual 标记行与 `untranslated` 存量现命中跳过规则 → 转 `no_translation` 结算并删队列行；待选择其余存量统一置需重译（`revalidate`）入队重跑；`no_translation` 重判不命中 → 转待译入队；`needs_retranslate`（非 manual 原因）复检当前译文，通过恢复已译并删队列行，译文为空降为 `untranslated`；同时对 translated/retranslated 重过术语+QA 门禁（含英文残留）。进入需重译时清译文版本行，只保留台账原文与译文；重译采纳后按统一口径清版本行。计数分开返回（`releasedKept/releasedNoTranslation/releasedToNoTranslation/restoredNeeds/resetUntranslated`）。

## 5. 详细：复用（增量 + 运行）

| 时机 | 规则 |
| --- | --- |
| 导入增量复用 | `source_hash` 精确命中基任务已译行 → 继承译文与状态（origin=`reused`），不入队；基任务格式未知（无清单存量任务）时通配放行 |
| 运行同源复用 | 本任务内同 `source_hash` 已有已译兄弟行时，待译条目合成候选直接结算（origin=`reused`，node 记兄弟节点），仍过同一门禁；本次运行译出者经缓存供养后续批次；兄弟行只读不改写 |

复用只认译文存在且非空、目标 ≠ 源文原文的行；已分歧的历史译文不自动对齐。

## 6. 附录：与旧文档的关系

| 旧文档 | 与本文关系 |
| --- | --- |
| [34-entry-state-management.md](34-entry-state-management.md) | 状态定义与完整转移表以其 §1–§2 为权威，本文 §3 是摘要 |
| [23-translation-failure-proxy-subscription.md](23-translation-failure-proxy-subscription.md) | 失败分类正文保留，判据细节以本文 §2 与代码为准 |
| [05-special-text.md](05-special-text.md) | 跳过谓词的历史设计，新增谓词（调用式/控制码/notetag 链）只在代码与本文 §1 |
| [29-zip-import-export.md](29-zip-import-export.md) | 扩展名门禁与 ZIP 保形细节 |
