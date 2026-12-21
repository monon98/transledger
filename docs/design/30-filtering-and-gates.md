# 翻译过滤与质量门禁（统一文档）

现状基线：2026-12-22（HEAD e621eca）

> 本文是过滤与门禁的**单一权威入口**：上半部分（§0 概览）一页看懂全链路；下半部分（§1–§6 详细）按代码事实逐层展开。
> 状态定义与转移表的完整定义在 [34-entry-state-management.md](34-entry-state-management.md) §1–§2，本文 §3 只做结算摘要。
> 旧文档中关于门禁的历史段落（如已废弃的 `retranslate_reason` 列）已删除或改指针，不再维护；判据以本文与代码为准。
> 维护约定（2026-12-13）：过滤与门禁主题全局只维护本文一份；旧文档相关章节已删除并以指针回链本文，后续新增规则只补本文对应层。

## 0. 概览：一页看懂过滤链

```mermaid
flowchart TD
    A[导入文件/压缩包] --> B{增量复用命中?<br/>同 source_hash 基任务翻译完成}
    B -- 是 --> C1[继承译文与状态<br/>origin=reused]
    B -- 否 --> C2{自带译文?}
    C2 -- 是 --> C3[落 translated<br/>不判跳过]
    C2 -- 否 --> D{命中跳过规则?<br/>23 条规则 / 22 条 skip，code 类受全局开关控制，见 §1}
    D -- 是 --> C4[no_translation<br/>target=原文, 不入队]
    D -- 否 --> E[untranslated 入队]
    E --> F{运行复用?<br/>同 hash 已有翻译完成兄弟}
    F -- 是 --> G[合成候选走门禁]
    F -- 否 --> H[发送翻译节点翻译]
    H --> G
    G --> I{术语门禁 + QA 门禁<br/>见 §2}
    I -- 过 --> J[translated]
    I -- 未过 --> K{特殊逃生门<br/>见 §3}
    K -- 保留原文判定命中 --> L[kept_original<br/>清版本行]
    K -- 译文==原文且无可译形态 --> L
    K -- 空译文 targetEmpty --> U[untranslated<br/>保留队列行，下次运行重领]
    K -- 否 --> M[串行遍历剩余翻译节点<br/>收集候选]
    M -- 任一通过并采纳 --> J
    M -- 全败且有候选版本 --> P[retranslated 待选择<br/>error=最后评估候选的失败检查名]
    M -- 全败且零候选版本<br/>如占位符校验失败不入册 --> Q[needs_retranslate<br/>恢复重译前旧译文<br/>下次运行入口补队列]
    J --> N[导出按导入形状回填]
    L --> N
    P --> N
    C4 --> N
```

| 层 | 回答的问题 | 判定代码 | 详细节 |
| --- | --- | --- | --- |
| 导入复用 | 基任务有没有现成译文？ | `task-import-service.ts`（hash 匹配，存量基任务格式通配） | §5 |
| 跳过分类 | 这条根本不用译吗？ | `src/domain/text/rules.ts` + `special.ts` | §1 |
| 运行复用 | 本任务内同原文译过吗？ | `run-translation.ts` 批次分区 | §5 |
| QA/术语门禁 | 候选译文能采纳吗？ | `src/application/quality/qa-gate.ts`、`src/application/term/term-service.ts` | §2 |
| 结算状态机 | 落哪个状态？ | `src/infrastructure/storage/ledger.ts` `resolveEntryState` | §3（权威转移表见 [34-entry-state-management.md](34-entry-state-management.md) §2） |
| 保留原文链路 | 何时保留原文、删术语后怎么办？ | keep 判定 / 删除联动 / 全量校验释放 | §4 |
| 全量校验 | 存量误判怎么纠正？ | `POST /ledger/validate-all` | §4.3 |

关键计数口径：进度分母为总词条；`no_translation`/`kept_original`/`retranslated`（待选择）的 target 都是原文，导出时带出原文，但恢复路径不同（见 34 号 §1）。

## 1. 详细：导入跳过规则

注册表 `TEXT_RULES`（`rules.ts`），按序命中第一条生效；`state_reason` 取命中规则的 `skipReason`。仅作用于**无自带译文且未被增量复用命中**的条目（`task-import-service.ts` 结算分流）。

**全局代码片段过滤开关**（`app_settings.filterCodeSnippets`，默认开启）：关闭时 `classifyEntryText` 跳过所有 `skipReason='code'` 的规则（`pure-code`/`pure-symbol`/`call-expression`/`control-sequence`/`dollar-ref`/`colon-number`/`quote-fragment`/`code-comment`/`code-expression`/`plugin-requirement`/`shader-code`/`plugin-diagnostic`/`css-declaration`），这些条目按正常文本进入 `untranslated` 入队；`numeric`/`id`/`command`（含 `resource-path`/`filename`/`id-token`/`pascal-command` 等非 code 规则）不受开关影响，仍按原规则跳过。生效范围：之后的新导入（无译文条目分流、以及增量复用/基任务继承时把原先 `no_translation/code` 行释放为 `untranslated` 并入队）、`POST /ledger/validate-all`（`RULES_VERSION` 升为 `rv6`，增量校验签名包含开关值）、以及 CLI 全量补入队（`queue-service.ts`）。已落库的存量 `no_translation/code` 行不会因切换开关自动搬运，需要手动全量校验（或重新导入走增量复用）才会释放。开关是全局的，不按任务/语言区分。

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
| 9 | `quote-fragment` | code | 引号碎片：双引号奇数且以引号开头/结尾的截断串（`"KatelynFace_2`、`10px "`），单引号开头的列表碎片（`'RSCinzel',`），或 JSON 键值/数组残片（`KaraFace02","index`、`15","onClickSound`）。自然对白残片不命中：多词、含空白与小写词、无强代码符号（`;{}=<>[]+*\|&$` 等）的片段要放过（如 `" does not exist in the texture cache`、`'s wound closes.`、`"If found`）；中文引语与成句引语不命中 |
| 10 | `id-token` | id | 字母+数字后缀的资源编号、蛇形单 token（单下划线起即可，如 `use_item`、`_cw`；全大写前缀+下划线如 `HO_fairy-default`、`HP_Meter` 同样命中）、事件/资源编号（`EV096 - Garret`、`GAL+ YOakshire…`）、编辑器事件标记（`--KATSISACTIVATED---`）、带序号标签（`Treasure map 1#`）、MTool 元数据（`MTool_Meta_*`）、长字母数字交错串、全大写标签+数字参数行（`MOUSE ICON 1516`；单个全大写词+数字如 LEVEL 5 与正常句子如 `EV001 is ready!` 不命中） |
| 11 | `resource-path` | id | 无空白资源路径：末尾斜杠、或最后一段带扩展名、或三段以上（如 `img/doodads/`、`data/enemies.json`；普通单词斜杠组合如 and/or 不命中），或协议相对 URL（`//forums.../`） |
| 12 | `filename` | id | 文件名整条：无空白、已知资产扩展名结尾（如 `Doodads.json`、`.png`） |
| 13 | `code-comment` | code | 整行代码注释：`// ...`、`/* ...` 开头（允许多行片段）；协议相对 URL（`//forums.rpgmakerweb.com/`）不命中；正文中夹 `//` 不命中 |
| 14 | `code-expression` | code | 纯成员链（小写对象/已知全局/三段带驼峰，如 `user.isActor`、`TextManager.item`）、强代码运算符/赋值短表达式（`&&`、`===`、`=>`、`+=`、`?.`、`i++` 等）、`return/throw/new/typeof/delete/await + 表达式`，带成员访问/驼峰的算术式（`m.mhp*0.2`、`userHitRate - targetEvadeRate`），或短代数字符与数学函数组成的公式片段（`* 0.25 + 1.0`、`500 + 500 * clickTimes / 120`、`max(v1, v2)`）。句末 `.`/`!`/`?`、含中文、普通英文短语、连字符/对话破折号（`that--`、`X-Axis`）、游戏数值/标签（`+5 Max HP`、`+2 hp`、`+1 ATK`、`2, 5%`、`-Tier2-`、`---Stage1---`）不命中 |
| 15 | `plugin-requirement` | code | 插件依赖提示行：`Requires/Req YEP_xxx(.ext)`，支持 `This requires`、多个插件以 `&`/`and`/`,`/`/` 连接，可带末尾句号；不含 `YEP_` 插件名的普通 requires 句子不命中 |
| 16 | `shader-code` | code | GLSL/着色器代码：预处理指令、`gl_*` 内建与 `texture2D/3D/Cube/2DArray` 调用、`vec/mat/sampler2D` 等强类型、`uniform/varying/attribute/precision/inout/layout/const` 声明、`uniform2f` 等 setter、`float` 声明/类型函数/声明表、带下划线的逗号或运算符参数片段，以及着色器变量/向量分量片段（`uSampler, coord`、`filterClamp.x, filterClamp.z`、`Pf1.xy, Pf0.z`、`d.x, max`）。普通英文短语、含句末点的说明文字、含英文虚词的文本与 camelCase 拟声不命中 |
| 17 | `plugin-diagnostic` | code | 插件/库技术提示：`PIXI.* has been removed/deprecated`、`The xxx has been moved to … please use`、`floating point textures not available`、`no child_process`、`RS_* needs …`、`RS_*` 阶段日志（pick/victory/step/layout 等）、`live RS_*` 调试行、Steamworks 初始化/成就查询提示（`Unable to … Is Steamworks Initialized?`、`Steamworks failed to initialize.`、`Battle System OTB Error`）；普通 `RS_Credits epilogue card` 标题不命中 |
| 18 | `css-declaration` | code | CSS/Web 标记与声明：`@font-face`、`@media` 等 at-rule 或 `@a` 单字母标记；MIME 类型（`text/css`、`audio/mp4`）；浏览器前缀属性/事件（`-webkit-playsinline`、`webkitfullscreenchange`、`-ms-content-zooming`）；颜色函数（`rgba(0, 0, 0, 0.5)`、`rgba`）；字体简写与字体族列表（`12px Arial`、`bold 58px Georgia, "Times New Roman", serif`、`Consolas, Andale Mono, monospace`）；长度/关键字与末尾色值组成的样式值（`1px solid #1a1a1a`、`0px 0px 0px #999`、`1px 1px 0 #222`、`1px 1px 0 rgba`）。自然颜色说明 `The color is #fff`、`50% HP Color`、`Mseumentrance`/`MSGCORE`/`MSP` 等正文/名称不命中 |
| 19 | `pascal-command` | command | 大驼峰指令名：无空白、长度 ≥4、≥2 大写 + ≥1 小写（如 `ShowMessage`） |
| 20 | `camel-command` | command | 小驼峰单 token 指令名：小写开头、含小写→大写跳变、无空白、长 ≥4（如 `onClickSound`、`isPause`；iPhone 类品牌单字为已知误判面） |
| 21 | `command-sequence` | command | 含驼峰化合物 token 的短命令串 |
| 22 | `notetag-line` | command | 单个 `<...>` 整行（参数为数字/短词、无句末标点、词 ≤6），或多标签以 `\#` 串联的复合链（段内词 ≤4） |

打标（不跳过）：`in-game-name` —— IN-GAME 前缀词条打标，格式内语义保留译文前缀。

设计要点：
- 谓词只看原文文本（+ txt 的 inGame 上下文），不查术语表；正文提及 `$` 变量、带空格的短语刻意不命中。
- 2026-12-17 移除 `single-capital-word` 规则（原规则把 `Frame`、`Patch`、`Oakshire`、`Leave`、`Complete` 等自然词/专名/标签整行判成指令 skip）：单个首字母大写词交给正常翻译；全量校验规则版本升至 `rv2`，存量 `no_translation` 重判后不再命中跳过规则的条目转为未翻译入队。
- 2026-12-18 增补三条高置信度技术规则（`code-comment`/`code-expression`/`plugin-requirement`），扩展 `id-token` 覆盖事件/资源/下划线编号；同时收紧 `quote-fragment`，多词自然对白残片不再误判为代码。全量校验规则版本升至 `rv3`，存量 `no_translation` 重判释放；生产库 118,275 条去重原文只读回放中，旧 `quote-fragment` 误伤 43 条（41 条当前 `no_translation`），新规则命中：注释 65、表达式 2,204、插件依赖 13、ID 700（均为规则直接命中，部分与旧规则重叠）。
- 2026-12-19 再增补三条高置信度技术规则（`shader-code`/`plugin-diagnostic`/`css-declaration`），并扩展 `id-token` 覆盖尾随下划线、数字/年份前缀与井号标记；全量校验规则版本升至 `rv4`，存量 `no_translation` 重判释放。生产库 118,275 条去重原文只读回放：旧规则未命中 102,616 条中，新规则独有命中 shader 224、plugin diagnostic 76、css 10；新一批手工保留原文集合中，旧规则未覆盖 312 条，现覆盖 265 条（剩 47），并已排除 `float away`、带句末点的英文说明句、`RS_Credits epilogue card` 等正文误伤。
- 2026-12-19 第三轮：不新增规则 id，扩展 `code-expression`（短代数/数学函数公式片段）、`shader-code`（变量与向量分量片段）、`plugin-diagnostic`（Steamworks 诊断与 OTB 错误行）、`css-declaration`（MIME/前缀/颜色函数/字体简写/字体族/阴影尾部 rgba）、`quote-fragment`（JSON 键值残片）与 `id-token`（事件标记、带序号标签）；全量校验规则版本升至 `rv5`。生产库 118,275 条去重原文只读回放（2026-12-19 03:12 CST 快照）：相对 rv4 旧规则，新规则独有命中 821（code-expression 500、shader-code 104、quote-fragment 80、id-token 74、css-declaration 40、plugin-diagnostic 23）；手工保留原文集合 3,083 条中旧规则覆盖 1,043、新规则后覆盖 1,644（新增 601），仍剩 1,439。已排除 `+5 Max HP`、`+2 hp`、`+1 ATK`、`2, 5%`、`-Tier2-`、`Mseumentrance`、`MSGCORE`、`MSP`、`50% HP Color` 等误伤。
- 2026-12-21 新增全局开关 `filterCodeSnippets`（默认开启，同原行为）：关闭后只放行 `code` 类规则，`numeric`/`id`/`command` 仍跳过；`RULES_VERSION` 升至 `rv6`，规则签名包含 `filterCode`。开关入口 `GET/POST /settings/code-filter`，UI 位于任务页导入工具栏「过滤代码片段」。
- 这些规则的历史背景与逐类正反例见 `tests/unit/text/special.test.ts`、`rules.test.ts`。
- 2026-12-15 增补（源于 ManualTransFile 任务未译残片复盘）：色值、纯符号、文件名、协议相对 URL、小驼峰指令、引号碎片、脚本比较运算符、全大写标签+数字参数、蛇形放宽至单下划线——均只拦"整条即残片"形态，不扩到含正文词的句子；单引号奇数（撇号）、无 CJK 短条、数字重条、≤3 字短条经抽样确认误伤面大，明确不设规则。

## 2. 详细：QA 与术语门禁

候选译文逐条判定，判定顺序：发送前保护恢复（标签占位符还原、`#` 换行还原、术语占位符还原）→ 术语门禁 → 结构/语义检查。

术语占位符（`⟦T{n}⟧`）当前常开、无配置开关，发送前替换/严格计数还原的权威定义在 [33-node-management.md](33-node-management.md) §4「发送」，术语侧摘要见 [31-glossary-rules.md](31-glossary-rules.md) §4.2。收方先归一化引擎常见改形（引号/括号包裹、半剥括号，如 `“T0”`、`⟦T1♪`、`T0⟧`），再要求每个预期 token 恰出现一次且无游离 token；完全裸 `T0` 仍不放行。还原失败使 `termGateOk=false`（失败项名 `term-placeholder`）：该候选不写入 `entry_versions`，继续换翻译节点收集；节点统计记 `placeholderChecks/Passed/Failed/reasons/strings`。仅 keep 占位符失败且 fixed 占位符完整时仍可命中保留原文自动判定（§4.1）；占位符通过而其他门禁失败仍留版本。状态与版本侧见 [34-entry-state-management.md](34-entry-state-management.md) §5。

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
    translated --> needs_retranslate: 人工设为需重译/门禁未过/术语删除联动
    needs_retranslate --> retranslated: 重译时全翻译节点遍历仍未过门禁（待选择）
    needs_retranslate --> kept_original: 保留原文判定/无可译形态
    untranslated --> retranslated: 门禁未过且全翻译节点遍历耗尽（待选择）
    retranslated --> needs_retranslate: 人工设为需重译
    untranslated --> no_translation: 导入跳过分类/全量校验重分类
    no_translation --> untranslated: 全量校验重判不再命中
    needs_retranslate --> no_translation: 全量校验重分类命中跳过
    retranslated --> no_translation: 全量校验重分类命中跳过
    retranslated --> translated: 选择版本采纳
```

结算优先级（`resolveEntryState`，同条目一次尝试多信号并存时按序先命中先定；详见 [34-entry-state-management.md](34-entry-state-management.md) §4）：

1. 运输失败 → 回队（`requeue`，不结算、不写台账/版本，释放队列行并转 `pending`，由后续 run 重新领取重试；本批代理固定，不存在换代理重试）；
2. 保留原文自动判定 `keepOriginalHit` → `kept_original`（reason=`keep_original`）；
3. 译文等于原文且无可译形态（`isUntranslatableShape`：小写占比 <0.45 / 词重复 ≥3 / 全标识符词元）→ `kept_original`（reason=`keep_original`）；
4. **空译文（`targetEmpty`：trim 后为空）且任一术语/结构/语义门禁未过 → `untranslated`**（不落待选择/需重译/失败；无候选可留）；
5. 结构检查未过且全部翻译节点耗尽 → `retranslated`（reason=`structure`）；
6. 节点成功（`ok`）但术语门禁未过或语义/结构检查未过（含非空门禁失败）→ `retranslated`（reason=`gate`；`error` 记录失败检查名）；
7. 节点成功且门禁全过 → `translated`（采纳即清版本行）；
8. 节点失败（有 `failureType`）→ `failed`（reason=失败分类；运输失败已在第 1 步拦截）；
9. 其余保持前置状态。

**空目标门禁失败的落库与队列**（`run-translation.ts` 结算段 + `ledger.ts` `appendLedger`）：第 4 步返回 `state='untranslated'` 后，`targetToSave` 仍是本次候选文本（trim 后为空，即空串/空白），`origin='free'`（或复用 `reused`），`error` 记门禁失败检查名，经 `appendLedger` 的 `INSERT ... ON CONFLICT(task_id, idx) DO UPDATE` 覆盖 target/origin/node_id/attempts/error/duration_ms/state/state_reason/created_at（不改 source）。该条目 **不进入** `pendingCollect`（只有结算为 `retranslated` 才登记补译）；队列行**不删除**（结算后仅 `translated`/`kept_original` 等终态删队列行，`untranslated`/`needs_retranslate` 保留原队列行）。这条规则同样适用于 `queue-service.ts` 的旧队列路径（`resolveEntryState` 返回 `untranslated` 时保留队列行）。下一轮运行入口不会为 `untranslated` 补队列，但入口会把残留 `claimed` 回滚为 `pending`，因此保留的队列行会在下次触发 run 时被重新领取。空译文没有可评估候选，不写版本行。

**零候选降级**（补充收集阶段）：结算为 `retranslated` 的条目在事务提交后进入 `pendingCollect`，对未试翻译节点串行补译；每次候选先过占位符校验，通过才 `recordAttemptVersion`。若全部翻译节点尝试后仍未采纳且 `countEntryVersions === 0`（典型：所有候选都因术语占位符严格校验失败而不入册），则把**仅当前为 `retranslated` 的行**降级为 `needs_retranslate`（`UPDATE ... WHERE state='retranslated'`），并保留最后失败检查名于 `error`；若重译前存在非空且不等于原文的旧译文则同时恢复该旧 target，否则保持 target=原文。此降级**不在收集阶段补队列**（避免本轮 worker 立即原地重领），由下一次 `runTask` 入口统一为 `needs_retranslate` 补 pending。队列删除发生在结算终态时（`retranslated` 被视为待选择：结算时按非 `untranslated/needs_retranslate` 分支删除队列行），所以零候选降级后条目处于“无版本可选、队列已删”的中间态，直到下次触发运行。

版本留痕：每次尝试的候选译文即入册（同文本去重、selected=0），全翻译节点遍历仍未过门禁时保留在待选择条目上供挑选；任一采纳（过门禁/人工应用/选版）删除全部版本行；保留原文同样清全部版本行；术语占位符严格校验失败的候选不入册。人工保留原文（含人工译文保存为源文）在清版本前写入 `entry_backups` 单条备份（每词条仅保留最近一次）：有不同于原文的台账旧译文时备份旧译文，否则对待选择条目备份最新一条非空候选译文；可经 `POST /ledger/:taskId/:idx/restore-backup` 找回。自动保留原文不生成备份，设为需重译/校验/删除任务不影响该备份（删除任务时随任务清理）。

## 4. 详细：保留原文链路

### 4.1 自动判定（`keepOriginalHit`）

翻译节点成功但术语门禁未过、源文命中 keep 词（词边界匹配）、且历次版本与本次候选译文都不含该词 → 原文行保留、术语不译。首次翻译同样判定（不限重译）。reason=`keep_original`（自动）。术语占位符严格校验失败也算术语门禁未过，但只有**仅 keep 占位符失败且 fixed 占位符完整**（`termPlaceholdersFixedIntact`）时才允许走本判定；fixed 占位符丢失不吞进保留原文，仍走待选择/补译链。

### 4.2 人工保留与二分源

人工「保留原文」、批量保留、人工译文等于原文 → `kept_original`、reason=`manual_keep`、`origin='manual'`，旧译文与来源翻译节点备份到 `entry_backups`，与自动来源可查区分；人工保留不被任何自动逻辑释放，自动需重译标记默认跳过人工条目（`origin='manual'` 或 `state_reason='manual_keep'`），并在响应/任务中返回 `skippedManual`；显式 `includeManual=true` 才强制纳入。

术语层同样区分人工与自动：`glossary.target_source='manual'` 的一键翻译默认跳过，仅显式 `overwriteManual=true` 才覆盖；人工译文/人工保留的 `origin='manual'` 与 `node_id` 分离，`node_id` 保留真实产生译文的翻译节点；术语联动/设为需重译默认跳过人工台账条目并返回 `skippedManual`，显式 `includeManual=true` 才强制纳入。

### 4.3 删除联动与全量校验释放

- **删除术语**（`DELETE /glossary/:term`）：若当前作用域查到术语行（keep/fixed 两态一致），命中的已结算词条同步设为需重译（`needs_retranslate`，reason=`glossary`）并入队，**target 不修改**；`manual_keep` 不动；全局删除时仍保有同名任务级术语行的任务除外；行未命中且 `retranslateAffected=1` 时异步按统一匹配器标记源文命中词条并广播 `glossary-retranslate-done`（完整口径见 31 号 §5）。
- **全量校验**（`POST /ledger/validate-all`，`src/application/quality/validate-all.ts`）：人工调整到最终状态的条目（终态 translated/no_translation/kept_original 且 `origin='manual'` 或 `state_reason='manual_keep'`）跳过；其余按状态分流：
  - `kept_original`（非 manual_keep）：仍命中当前 keep 术语或译文=源文且无可译形态（R2）则保留；源文现命中跳过规则（R1）→ `settleNoTranslationEntry` 转 `no_translation`（`releasedToNoTranslation`）；否则 `markLedgerRetranslate('revalidate')` → `needs_retranslate` 并入队（`releasedKept`，清版本行）。
  - `no_translation`：按当前规则重判（含 `filterCode`）；不再命中且源文非空 → `resetLedgerTargetForRetry` + 入队 pending → `untranslated`（`releasedNoTranslation`）；仍命中则不动。
  - `untranslated` 与 `state_reason='manual'` 的 `needs_retranslate`：源文现命中跳过规则 → `no_translation`（`releasedToNoTranslation`）。
  - `needs_retranslate`（非 manual 原因）：译文为空 → `untranslated`（`resetUntranslated`）；否则先 R1/R2 分流，再复检术语+QA 门禁，通过 → 恢复 `translated` 并删队列行（`restoredNeeds`）；未过保持 `needs_retranslate`（更新 reason `term`/`qa`/`term+qa` 与失败检查名，`existingNeedsRetranslate`）。
  - `retranslated`：**有候选版本（`hasEntryVersions`）→ 跳过，保留待选择供人工选版**；无候选版本 → 命中 R1 转 `no_translation`；否则 `markLedgerNeedsRetranslate('revalidate', 原 error)` → `needs_retranslate` 入队（`releasedZeroCandidate`）。
  - `translated`：增量签名（含术语摘要、`RULES_VERSION='rv6'`、`filterCode` 开关值）一致直接计通过；否则 R1/R2 分流，其余重过术语+QA 门禁（含语义检查/英文残留）；通过则写签名计入 `passed`，未过 `markLedgerNeedsRetranslate` → `needs_retranslate`（reason `term`/`qa`/`term+qa`，清版本行，写 `error`）计入 `needsRetranslate`。
  - 计数：`needsRetranslate` 仅本次由 translated 新置，`existingNeedsRetranslate` 为已需重译复检仍未过条数，另返回 `releasedZeroCandidate` 与当前状态计数 `currentNeedsRetranslate/pendingSelection/untranslatedRemaining`；审校调整字段为 `releasedKept/releasedNoTranslation/releasedToNoTranslation/restoredNeeds/resetUntranslated`。进入需重译会清版本行；重译采纳后按统一口径清版本行。

## 5. 详细：复用（增量 + 运行）

| 时机 | 规则 |
| --- | --- |
| 导入增量复用 | `source_hash` 精确命中基任务翻译完成行 → 继承译文与状态（origin=`reused`），不入队；基任务格式未知（无清单存量任务）时通配放行 |
| 运行同源复用 | 本任务内同 `source_hash` 已有翻译完成兄弟行时，未翻译条目合成候选直接结算（origin=`reused`，node 记兄弟翻译节点），仍过同一门禁；本次运行译出者经缓存供养后续批次；兄弟行只读不改写 |

复用只认译文存在且非空、目标 ≠ 源文原文的行；已分歧的历史译文不自动对齐。

## 6. 附录：与旧文档的关系

| 旧文档 | 与本文关系 |
| --- | --- |
| [34-entry-state-management.md](34-entry-state-management.md) | 状态定义与完整转移表以其 §1–§2 为权威，本文 §3 是摘要 |
| [design-history-archive.md#design-23](../audits/design-history-archive.md#design-23) | 历史设计稿归档；翻译失败分类与重试现行规则见 [33-node-management.md](33-node-management.md) §3.4 |
| [05-special-text.md](05-special-text.md) | 跳过谓词的历史设计，新增谓词（调用式/控制码/notetag 链）只在代码与本文 §1 |
| [29-zip-import-export.md](29-zip-import-export.md) | 扩展名门禁与 ZIP 保形细节 |
