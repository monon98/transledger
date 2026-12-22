# 31 · 术语管理规则

现状基线：2026-12-22（HEAD e621eca + A1 目标翻译语言工作树改动）

> 本文是术语管理的**单一权威入口**：上半部分（§0 概览）一页看懂全链路；下半部分（§1–§5 详细）按代码事实逐层展开。
> 术语门禁判据与保留/结算联动的权威定义在 [30-filtering-and-gates.md](30-filtering-and-gates.md) §2.3/§4，本文 §4 做摘要并补充匹配口径。
> 历史旧表述（如 `keep_english`、`fixed_renderings`、5% 线性频次阈值）与已移除的跨任务自动提升均不再有效，以本文与代码为准。
> 维护约定（2026-12-13）：术语主题全局只维护本文一份；旧文档相关章节已删除并以指针回链本文，后续新增规则只补本文对应层。
> 2026-12-16 更新（第一批）：统一大小写敏感术语匹配器、抽取大小写精确聚合与周几/月份噪声过滤、空 fixed 服务端自动补译与待补译返回、translate-single/translate-all 只写 fixed 不污染 keep。
> 2026-12-16 更新（第二批）：术语翻译多翻译节点共识投票（单条/一键/空 fixed 自动补译/批量补译，最多 3 个翻译节点、多数票胜出，票数对称即并列时选首选翻译节点）、空 fixed 批量补译队列（`POST /glossary/translate-pending` + 轮询 `GET /glossary/translate-jobs/:jobId`）、待补译筛选（`GET /glossary?pending=1`）、术语冲突检测（`GET /glossary/conflicts`：同词 kind/target 冲突 + 仅大小写不同提醒）。
> 2026-12-17 更新：`POST /glossary/translate-all` 改为一键翻译异步任务（`term-all-*`），复用 `GET /glossary/translate-jobs/:jobId` 查询进度与取消及 `glossary-translate-job` 广播；只处理当前作用域 `fixed`，`keep` 与其他作用域不动；术语页「一键翻译」显示进度与当前词并支持取消。
> 2026-12-17 更新（搜索过滤）：`GET /glossary?q=` 支持按术语或译文关键词过滤（英文大小写不敏感，`%`/`_` 按字面量），可与 `scope`/`kind`/`pending`/分页组合；术语页新增搜索框（输入防抖、回车/按钮立即检索、清除恢复全部）。
> 2026-12-22 更新（目标语言）：术语自动补译、单条翻译、一键翻译、批量补译的目标语言由作用域决定——任务级术语使用所属任务的 `target_lang`，全局/全部（空作用域）使用 `zh-CN`。`glossary-change-helpers.ts` 的 `targetLangForScope` 统一解析并向 `glossary-term-translator.ts` 的 `translateOnNode`/`translateTermConsensus` 透传，不再写死中文；`translate-pending` 按每条术语所属作用域逐条解析。

## 0. 概览：术语全链路

```mermaid
flowchart TD
    A[任务文本 entries] --> B{触发抽取?<br/>work 非空且未显式跳过}
    B -- 否 --> C1[跳过, termSkipped]
    B -- 是 --> D[本地正则分块抽取<br/>200 条/片，按原文大小写聚合频次]
    D --> E[停用/功能词+大小写一致性+周几月份噪声过滤]
    E --> F[频次自适应阈值过滤<br/>见 §2]
    F --> G[原文精确去重+保大小写聚类]
    G --> H[同大小写复用已有译文；导入期不联网]
    H --> I[INSERT OR IGNORE 入库<br/>task_id=本任务, ''=全局派生]
    J[基任务导入] --> K[先继承基任务术语行]
    K --> L{补跑提取? 非强制重分析且未跳过}
    L -- 是 --> D
    I --> M[门禁/保留联动<br/>统一匹配器，见 §4]
    I --> N[变更联动重置<br/>POST/删除按统一匹配器命中已结算条目]
    O[人工新增/改为空 fixed] --> P[服务端自动补译<br/>成功回填 fixed；失败 pendingTranslation 待补译]
    Q[批量补译队列<br/>POST /glossary/translate-pending] --> R[异步任务逐条最多 3 个翻译节点共识翻译<br/>GET /glossary/translate-jobs/:jobId 轮询]
    R --> S[成功回填空 fixed + 联动重置<br/>失败保留空 fixed 待下次补译]
    P --> M
    S --> M
    N --> T[冲突检测 GET /glossary/conflicts<br/>kind/target 冲突 + 仅大小写提醒]
```

| 层 | 回答的问题 | 判定代码 | 详细节 |
| --- | --- | --- | --- |
| 数据模型 | 术语存什么、分几种、按什么作用域？ | `repositories/glossary.ts`、`migrations.ts` | §1 |
| 自动抽取 | 新文本里哪些词值得入库？ | `candidate-extractor.ts`、`term-normalizer.ts`、`task-import-service.ts` `runTermExtraction` | §2 |
| 继承补充 | 基任务术语怎么带到新任务？ | `task-import-service.ts` 术语阶段 | §3 |
| 匹配口径 | 什么算“命中术语”？ | `src/domain/term/term-matcher.ts` | §4 |
| 门禁保留 | 术语何时拦译文、何时保原文？ | `term-service.ts` `checkTermGate`（判据权威在 30 号） | §4 |
| 术语翻译 | 译文从哪来、写回哪些行？ | `glossary-term-translator.ts`、`glossary-translate-routes.ts`、`config/default.json` | §5 |

## 1. 详细：术语数据模型与类型语义

SQLite `glossary` 表，主键 `(term, task_id)`；`task_id=''`（含 NULL 兼容）为全局行，其余为任务级行。仓库层列清单 `GLOSSARY_COLUMNS`：

| 列 | 含义 |
| --- | --- |
| `term` | 术语原文（大小写敏感的原始写法，归一化键另存） |
| `kind` | 现行两态 `keep` / `fixed`；存量 `candidate` 行按 `keep` 处理（见下） |
| `target` | 译文；`keep` 行写入时强制置 NULL；`fixed` 允许为空（待补译） |
| `task_id` | 作用域；`''`=全局 |
| `retranslate` | 是否为需重译标记位，默认 0；翻译回填时清 0 |
| `count` | 出现频次（抽取写入真实频次；人工术语新增或编辑时按当前作用域源文的字面量子串统计命中条数，英文大小写不敏感、同一词条只计一次、最低为 1；编辑自动抽取术语未显式传 `count` 时保留原频次） |
| `source` | `extracted`（抽取）/ `manual`（人工）；upsert 时人工来源不被抽取来源覆盖 |
| `normalized_key` | 归一化键（`normalizeTermKey`），仅作记录；术语匹配与去重不再按它折叠大小写 |
| `cluster_id` | 聚类簇 ID（聚类输出写入） |
| `target_source` | 当前译文来源：`auto`（自动翻译）/ `manual`（人工写入/确认）；仓库层自动回填默认只改 `auto` 行，`allowOverwriteManual`/`overwriteManual` 才可覆盖 `manual` |
| `target_node_id` | 当前译文实际来源翻译节点 id；人工写入与自动翻译都保留真实翻译节点，未知/清除为 NULL |
| `reviewed_at` | 人工写入/确认译文的时间戳（毫秒），自动翻译为 NULL |
| `created_at` | 写入时间戳 |

类型语义：

| kind | 语义 | 产生方式 |
| --- | --- | --- |
| `keep` | 保留原文：源文按统一匹配器命中词必须原样出现在译文，可触发自动保留原文结算；`target` 恒 NULL | 用户在术语页显式设 keep；存量 `candidate` 经 `normKind` 归一按 keep 处理 |
| `fixed` | 固定译文：源文按统一匹配器命中词时译文必须包含 `target`；`target` 为空时不参与门禁（待补译） | 自动抽取默认分类（`classifyKind` 一律返回 `fixed`）；用户人工新增/改类为 fixed；单条翻译无既存行时新建全局 fixed |
| `candidate`（存量） | 门禁不参与；接口层 `normKind` 把非 `fixed` 一律映射为 `keep` | 历史数据；`POST /glossary/batch-delete` 仍可按低频清理存量 candidate |

范围优先级：同一条术语在门禁、占位符替换、运行期加载时按“任务级行优先于全局行”生效；同层同名词条只取首条（精确同文再说，见 §4）。列表口径（`GET /glossary`）：`scope=all/''` 时按术语去重展示一行（全局行优先、其次频次最高任务行、`count` 求和、空 `target` 时取他行译文），并过滤孤儿行（`task_id` 指向不存在任务）；指定 scope 时按 `count DESC, term ASC` 分页（pageSize 默认 10、上限 200）。可选 `q=` 关键词对术语 `term` 或译文 `target` 做包含匹配（英文大小写不敏感；`%`/`_` 通过 `LIKE ... ESCAPE '\'` 按字面量匹配），先去重/过滤孤儿后再过滤关键词，与其他筛选及分页组合，响应 `total` 为当前筛选口径行数。

不做跨任务自动提升：任务级新增/编辑、抽取/导入、空 fixed 自动补译、单条/一键翻译、批量补译都不会创建或改写全局行。全局行只由显式全局操作产生（`POST /glossary/:term` 不带 taskId，或 translate-single 在无任何行时新建）。

任务删除与孤儿清扫：任务级术语随任务删除一并清理——导入取消、未开始翻译的立即删除、延迟删除（`runCleanup`）都会删除 `glossary` 中对应 `task_id` 的行；`runCleanup` 每轮还会清扫 `task_id` 指向不存在任务的孤儿任务级行，保留 `task_id=''` 的全局行。`audit_log` 与 `artifacts` 不随任务删除立即清理，分别按审计日志保留期（`logRetentionDays`）与产物保留期（`artifactRetentionDays`）自动过期清理。

待补译与冲突查看：

- `GET /glossary?pending=1`：只看空 `fixed`（`kind='fixed'` 且 `target` 为 NULL/空白）的待补译术语；`scope=all/''` 仍按术语去重展示，指定 scope 且 `pending=1` 时忽略 `kind` 参数只按空 `fixed` 过滤；响应 `total` 为当前筛选口径的行数（`all` 为去重后总数，指定 scope 为数据库计数）。可与 `q=` 关键词叠加过滤。
- `GET /glossary/conflicts?scope=`：`scope` 缺省/`all` 扫描全部（先按术语去重候选），`global` 仅全局行，其他仅该任务行加全局行；返回 `{ok:true,total,conflicts}`，`conflicts` 为按 `kind → target → case` 排序的冲突数组：
  - `kind`：同一精确术语在不同作用域存在多种 `kind`（如任务级 `fixed` 与全局 `keep` 并存）；
  - `target`：同一精确术语存在多个不同的非空 `fixed` 译文（空译文不参与）；
  - `case`：存在仅大小写不同的术语拼写（如 `Riley` / `riley`，严格匹配下视为不同术语，提醒人工核对而非自动合并）。

## 2. 详细：自动抽取流程与频次策略

触发（导入路径，`runTaskImport` 术语阶段）：工作集非空（过滤空白词条后 `work.length > 0`）且 `skipTermAnalysis !== true`。纯本地正则处理，无联网翻译（导入期只复用已有译文）。

1. **分块聚合**：文本按 `TERM_CHUNK=200` 分片；逐片收集未过滤频次与大小写词频（`collectTermCaseCounts`：候选同款正则的大写计数 `capitalized`，以及长度 ≥2 的全小写 token 计数 `lowercase`，句首孤立单大写词同样不计入候选）；跨片计数用 `mergeTermCaseCounts` 合并；频次按术语原文 `f.term` 精确归并（大小写不同视为不同候选，不折叠），收尾按全量条目数统一阈值过滤。
2. **模式匹配**：`/\b[A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*)*\b/g` 匹配大写开头短语，长度 ≥2；>6 词、重复 token 短语（同一词 ≥3 连写/整短语重叠）丢弃；句首孤立单大写词不计（多词短语不受影响）；周几与月份等常见时间专名（`TIME_NOISE_WORDS`：`Monday..Sunday` 7 个 + `January..December` 12 个，共 **19 个词**，大小写精确）单 token 直接丢弃（`candidate-extractor.ts`）。
3. **停用/功能词过滤**：`STOP` 集管单词与首词（全停用词短语、首词为停用词的短语丢弃）；`FUNCTION_WORDS` 管多词短语任意位置，含核心功能词即判句子碎片整短语丢弃。
4. **大小写一致性（按词计数比较）**：判断单位是候选的每个组成词，比较该词的全小写计数 `lowercase` 与作为候选词出现的大写计数 `capitalized`；仅当某个组成词 `lowercase >= capitalized`（小写出现次数不少于大写候选次数）时整条排除。原本只在全文中零星出现小写形式（如 `Katelyn` 大写 279 次、小写 2 次）的人名/地名不再被误杀；从未出现过小写时 `lowercase = 0 < capitalized`，不会排除。
5. **频次自适应阈值**（`adaptiveMinCount`，以条目数 N 为据）：

   | N | 基础 minCount |
   | --- | --- |
   | ≤5 | 1 |
   | 6–20 | 2 |
   | 21–50 | 3 |
   | >50 | `min(8, 3 + floor(log10(N/50)))`（对数增长封顶 8；旧 5% 线性阈值已废弃） |

   长度加权：多词术语阈值 −1（最低 1），单词术语 +1，含停用词的短语再 +2。
6. **分类**：抽取出的候选一律 `fixed`（固定译文，缺译时保持空 target）；`keep` 只由用户显式设置或历史数据归一产生。
7. **原文精确去重+保大小写聚类**：`processTermsFromFrequencies` 先按频次保留前 1000 个，再按术语原文（而非小写键）合并同文候选；`clusterCandidateTerms` 以 `preserveCase:true` 调用，仅完全同大小写的术语可并簇，大小写不同的 `Riley`/`riley` 不合并；`normalizedKey` 仍生成留档。最后按 `count` 降序截断至候选上限 `min(500, max(50, ceil(N/20)))`。
8. **译文复用**：按 `term = ?` 精确同名查已有非空 `target` 及其 `target_source`/`target_node_id`/`reviewed_at`（全局行优先、`created_at` 降序）；无现成译文时导入期不自动翻译，`target` 留空。`termAutoTranslate` 配置仅历史保留，不再触发导入期联网补译。
9. **入库**：候选以 `INSERT OR IGNORE`（`retranslate=0`）批量写入本任务行，复用已有译文时一并继承其 `target_source`/`target_node_id`/`reviewed_at`（人工来源不会被新任务冲成 `auto`）；同事务再把在本任务文本中实际出现的全局术语复制为任务级行（同样复制上述来源列）：单 ASCII 词 token 按原文大小写精确匹配词元集合，多词/非 ASCII 按统一匹配器 `containsTerm` 判定；无关全局术语不塞入，也不会自动提升/新建全局行。既存行不被抽取覆盖（重抽只补新行，见 §3）。

术语阶段独立 try/catch：失败只记日志并广播 `task-term-error`，导入继续；导入中止信号（任务被删除）向上穿透不吞。

## 3. 详细：继承与补充、重新术语分析

基任务导入（`baseTaskId` 存在且不同于本任务、基任务存在）术语阶段顺序：

| 情形 | 行为 |
| --- | --- |
| 默认（未强制重分析） | `inheritTerms`：先 `INSERT OR IGNORE` 复制基任务任务级术语行（含其全局派生行，保留 `kind/target/retranslate/count/normalized_key/source/target_source/target_node_id/reviewed_at`，`created_at` 置当前）到新任务 |
| 继承 + 未显式跳过且工作集非空（`supplementTerms`） | 在继承结果上补跑一轮抽取（§2），新词补入；`termCount` 按本任务实际术语行总数汇报，重复候选不重复入行 |
| `forceReanalyzeTerms=true`（或字符串 `'true'`） | **不继承、只重新分析**（前端带 rvpacker 模板继承创建时自动发送，模板转换后旧术语可能不适用） |
| 显式 `skipTermAnalysis=true` | 只继承不提取（含不做全局派生）；无词条时整段跳过，checkpoint 记 `termSkipped`（reason：`explicit`/`empty`），随 `task-imported` 广播 |

重新术语分析端点 `POST /tasks/:id/terms/extract`（存量任务补抽，无导入标志）：任务导入中/翻译运行中/不存在/无源文本时拒绝；以 ledger 源文为输入调用同一 `runTermExtraction`，成功后合并回写 checkpoint（`terms`、`termSkipped=false`、清 `termsError`）并广播 `task-term-done`，失败广播 `task-term-error` 并返回错误。因抽取为 `INSERT OR IGNORE`，重抽只新增行——既存术语的 `kind/target/count` 不会被刷新。

## 4. 详细：统一匹配口径、占位符与门禁

### 4.1 统一匹配器（`src/domain/term/term-matcher.ts`）

占位符替换、门禁、联动重置、删除扫描、重译标记、全局派生、抽取大小写一致性共用同一套规则（人工术语的频次统计是独立口径，按上表的大小写不敏感字面量子串计数）：

- **大小写敏感**：`Mars` 与 `mars`、`US` 与 `us` 是不同术语；全链不为匹配做大小写折叠（正则无 `i`）。
- **字面量精确**：术语转义正则元字符，按原文匹配，不作为正则解释。
- **ASCII 词边界**：术语首/尾字符属于 `[A-Za-z0-9_]` 时，该侧加前后不可为 `[A-Za-z0-9_]` 的边界；`Robert` 命中 `Robert's`（撇号非词字符），不命中 `Roberts`；`Tiff` 不命中 `Tiffany`。
- **非 ASCII 侧不设边界**：含空格、符号或 CJK 的词条按原文匹配（`New York`、`主菜单` 直接命中）。
- **有效术语去重**：同一次匹配/门禁/占位符替换中，同原文术语只取首条（调用方按任务级优先排序），不存在“同名 keep 与 fixed 同时生效”的冲突；`keepSet` 就来源于去重后的 keep 行。

### 4.2 占位符 ⟦T{n}⟧

术语占位符当前**常开、无配置开关**，发送前替换与收方还原的权威实现定义在 [33-node-management.md](33-node-management.md) §4「发送」（`send-text.ts`）。本文只保留术语侧摘要：`claimBatch` 认领组批时使用当前术语快照的 `batchTerms`（任务级覆盖全局、原文精确去重），把源文中命中的 keep 术语原文与译文非空的 fixed 术语替换为独立编号 `⟦T{n}⟧`（keep 还原为术语原文，fixed 还原为固定译文）。命中筛选走统一匹配器 `containsTerm`/`replaceTermMatches`，随后由 `applyTermPlaceholders` 按术语长度降序依次替换；fixed 译文为空的术语不占位，原文已含 `⟦T{n}⟧` 的整条跳过占位替换。翻译节点返回后按严格计数还原（每个预期 token 恰出现一次、无游离 token；引擎常见改形先归一化）；失败项名 `term-placeholder`，按术语门禁失败处理：候选不写入 `entry_versions`，继续换翻译节点收集；节点统计在本次运行结束时汇总为 `nodeStats.placeholderStats: {checks, passed, failed, reasons, strings}`（运行中按节点累计 `placeholderChecks/Passed/Failed/Reasons/Strings`）。仅 keep 占位符失败且 fixed 占位符完整时，仍可走保留原文自动判定（判据见 30 号 §4.1）；fixed 占位符失败不放行。

### 4.3 术语门禁（`checkTermGate`）

- 仅 `keep` / `fixed` 参与（调用方把存量 candidate 按 keep 归一）；
- **keep**：译文必须按统一匹配器包含该术语原文；
- **fixed**：仅当 `translation` 非空且不等于术语原文时参与；源文命中且译文不含 `translation` 即违规；空译文 fixed 跳过不判；
- **长术语优先**：长术语命中时，其子串短术语不单独判（防重复计罚）；
- **语义检查同口径**：`semanticChecks` 的 `contains-fixed-*`、`isSourceEntirelyFixedTerms` 也通过统一匹配器与长术语优先判断，不再以裸字符串包含/切分判术语；
- 完整结算与保留联动见 [30-filtering-and-gates.md](30-filtering-and-gates.md) §2.3/§4；自动保留原文判定 `keepOriginalHit` 同样使用统一匹配器。

### 4.4 作用域与运行期快照缓存

- **作用域**：`glossary.task_id=''` 为全局行，其余为任务级行；同一术语任务级行覆盖全局行。运行翻译加载时按 `SELECT term, kind, target FROM glossary WHERE task_id = '' OR task_id=? ORDER BY (task_id=?) DESC` 读取（任务级在前），再按原文精确去重（首个生效；大小写不同是不同术语），`kind='fixed'` 取 `fixed`、其余归一为 `keep`，`translation = target ?? term`。
- **运行级术语缓存**（`run-translation.ts` 的 `loadGlossarySnapshot`）：每个运行实例一份局部缓存，默认 **5 秒 TTL**；TTL 内批次认领、逐条门禁、保留判定、QA 语义选项都读同一快照。TTL 到点重查数据库，但只有术语内容变化才重建快照；术语列表（term/kind/translation，含顺序）逐项相同则由 `sameGlossaryTerms` 判定复用上一快照的派生数据（只刷新 `at` 时间戳），不重复构建索引。术语在运行中变更时，新值最迟在下一个 TTL 到期后的查询生效；TTL 窗口内仍可能使用旧快照。
- **快照内容与复用**（`src/application/translation/glossary-snapshot.ts`，HEAD 0bf1f14 优化）：`buildGlossarySnapshot(terms, at)` 一次性构建 `gateIndex`（术语门禁索引）、`qaOptions`（`fixedTerms`/`coverageTerms`/`allowedResidueWords`）、`qaIndex`（语义检查预建索引，作为 `semanticChecks` 第五参传入）、`batchTerms` 与 `keepTerms`；此后本运行内所有条目、所有批次共享这些不可变结构，不再逐条或逐批重建。快照按内容复用，**不是每个任务重建一次、也不是每批重建一次**。
- **全量校验路径**（`validate-all.ts`）：单次 `validateAllEntries` 调用开始时读一次全局+任务行（不走运行时 5s TTL 缓存），本轮校验内只构建一次 `qaOptions`/`qaIndex`/`termGateIndex`，所有条目与分页复用。增量校验签名 `termsDigest` 由本轮适用术语集（term/kind/translation）计算，术语集变化即令签名失效并重判相关存量。

## 5. 详细：术语翻译、变更重置与补译

| 端点 | 现行行为 |
| --- | --- |
| `POST /glossary/:term`（新增/改类/改译文） | 按 `(term, task_id)` 主键 upsert（taskId 缺省为全局 `''`）：kind 缺省沿用既存行、否则 `keep`（`normKind`）；`kind=keep` 强制 `target=NULL`；`source=manual` 受保护不被后续抽取覆盖，请求未传 `source` 时保留既有来源；`count` 显式传入优先，否则人工术语（新增或编辑，含 source 缺省的编辑）按统一匹配器重算源文命中数（最低 1），自动抽取术语编辑时保留原频次（不覆写为 1）；人工新增且 `count < 5`、未传 `confirmLowFrequency` 时返回 `{ok:false, lowFrequency:true, needsConfirm:true}` 不入库。**重复添加拦截**：新增入口（页面「加入术语」或显式传 `createOnly:true`）若当前作用域已存在同名术语，直接返回 `{ok:false, error:'exists', existing:{kind,target,source,count}}`，不写入、不重置；内联编辑/改类/改译文不传 `createOnly`，保持 upsert 行为。仅在新增、kind 切换或 fixed target 变化时重置命中已结算条目。**空 fixed 服务端自动补译**见下。 |
| 空 fixed 自动补译（POST 内固定链路） | `kind=fixed` 且 target 为空时：若由 keep 切 fixed 先重置受 keep 约束条目（即使补译失败也不沿用旧 keep）；随后 `autoTranslateTerm` 走**多翻译节点共识** `translateTermConsensus`：对已启用翻译节点按优先级降序（`priority DESC, id ASC`；配置缺失时回落适配器全集）取前最多 3 个翻译节点并行直译（目标语言按作用域解析：任务级取任务 `target_lang`，全局/全部用 `zh-CN`）、经 `validTermTranslation` 校验后按译文合并投票，最高票胜出（多数票 `votes*2 > sampled` 为一致；并列时按翻译节点顺序取先出现者，非一致记日志；有翻译节点失败时记 warn 日志并保留 `attempted/errors`）。成功：只回填当前作用域（taskId 精确）的 fixed 行（绝不写 keep），并以新译文联动重置命中条目，返回 `{ok:true, reset, translated, nodeId, autoTranslated:true, votes, sampled}`。失败：行保留空 target 不重置 fixed 约束，返回 `{ok:true, reset, pendingTranslation:true, translationError}`；页面显示“待补译”，可再次保存、走单条/一键翻译或批量补译队列。补译为空期间门禁跳过该 fixed。单翻译节点调用统一受超时与有限重试约束（见本节末尾翻译节点边界）。 |
| `POST /glossary/:term/translate-single`（单条翻译） | 请求体 `{nodeId?, node_id?, taskId?, task_id?, scope?}`；`taskId/task_id/scope` 为 `''`/`global`/`all` 时按全局，其他按任务作用域处理。同一作用域+术语在途时并发请求单飞，直接返回 `{ok:false, busy:true, error:'该术语正在翻译中，请稍后再试'}`，不重复调用翻译节点。未指定 `nodeId`：走**多翻译节点共识** `translateTermConsensus`（按优先级降序最多 3 个已启用翻译节点并行），返回候选列表（按票数降序，每项带 `votes`）、推荐译文 `recommended`、`votes/sampled/unanimous/tie`、`attempted`（尝试翻译节点）与 `errors`（失败翻译节点明细），`needsSelection:true` 供挑选，**不落库**；前端选择框展示候选产生原因（N 个翻译节点一致 / 仅 N 个翻译节点有效及失败翻译节点原因），单候选不再被误认为无响应失败；指定翻译节点：只检查/回填当前作用域的行（任务级 keep 行拒绝：`keep term cannot be translated; switch to fixed first`；当前作用域无行但其他作用域或全库有行时拒绝：`term not found in scope`；仅全库无任何行时新建全局 fixed 行）；经该翻译节点适配器（缺失时回落 `google-free`，响应与审计标出 `resolvedNodeId/fallback`）译为按作用域解析出的目标语言（任务级为任务 `target_lang`，全局/全部为 `zh-CN`），空结果以术语原文兜底，**只回填当前作用域的 fixed 行（清 `retranslate`），不修改其他作用域与 keep 行**；此路径是用户显式确认，写入 `target_source='manual'`、`target_node_id=实际翻译节点`、`reviewed_at=当前时间`（即使覆盖既有 manual 行也记为人工确认）；当前作用域 fixed 行译文变化时只联动重置该作用域命中条目（人工台账条目默认跳过并计入 `skippedManual`；全局作用域默认跳过仍有同名任务级术语行的任务）。审计 `taskId` 记作用域，元数据含 `scope/resolvedNodeId/fallback/targetSource`。 |
| `POST /glossary/translate-all`（一键翻译） | 请求体 `{scope?, taskId?, task_id?, overwriteManual?}`（`''`/`global`/`all` 归为全局）；只处理当前作用域的 **fixed 行**（`listFixedGlossaryByScope`，不操作 keep 与其他作用域），默认跳过 `target_source='manual'` 的人工译文，仅显式 `overwriteManual=true` 时覆盖；响应带 `skippedManual`，全部被跳过时返回 `{ok:true, jobId:null, total:0, skippedManual, message:'人工译文术语已跳过（需 overwriteManual=true 才覆盖）'}`。入选词条经 `translateTermConsensus` 多翻译节点共识翻译（目标语言按作用域解析：任务级取任务 `target_lang`，全局/全部用 `zh-CN`；最多 3 个已启用翻译节点并行投票；翻译节点失败自动跳过，全部无有效译文计失败），成功只回填 fixed 行译文并写 `target_source='auto'`/`target_node_id=实际翻译节点`/`reviewed_at=null`，清 `retranslate`（keep 行不翻译不写 target）、译文变化时联动重置（人工台账条目默认跳过）并累加 `reset`；任务 `skippedManual` 统计默认跳过的人工术语及联动/执行过程中跳过的人工台账。异步任务 `jobId = term-all-<毫秒>-<uuid8>`，立即返回 `{ok:true, jobId, total, skippedManual, job}`；无候选返回 `{ok:true, jobId:null, total:0, results:[], skippedManual, message}`；同作用域已有运行中任务返回 `{ok:true, jobId, total, reused:true, skippedManual, job}`。进度（含 `skippedManual`）复用 `GET /glossary/translate-jobs/:jobId` 与取消接口，广播 `glossary-translate-job`，失败项记入 `failures`（上限 200），完成写审计 `glossary.translate-all`（meta 含 `overwriteManual/skippedManual`）。抽取期自动翻译与此无关，见 §2 第 8 步 |
| `POST /glossary/translate-pending`（批量补译待补译） | 请求体 `{scope?, taskId?, task_id?}`；作用域缺省/空串归为 `all`，`''`/`global` 为全局，其他为任务 id。仅处理范围内空 `fixed` 行（`listPendingFixedGlossary`）；同 scope 已有运行中任务则复用并返回 `{ok:true, jobId, total, reused:true, skippedManual, job}`；为空返回 `{ok:true, jobId:null, total:0, skippedManual:0, message:'没有待补译术语'}`。否则建异步任务 `jobId = term-<毫秒>-<uuid8>`，写入 `glossary_translate_jobs` 表持久化（含 `skipped_manual` 列），逐条走多翻译节点共识翻译（目标语言按每条术语所属作用域解析：任务级用所属任务 `target_lang`，全局/全部用 `zh-CN`）；回填前确认该行仍为空 `fixed` 才写入，写入成功后按新译文联动重置命中条目并累加 `reset`（人工台账条目默认跳过并累计 `skippedManual`）；失败项保留空 fixed 记入 `failures`（响应/查询最多保留 200 条）供下次重试；每处理一条检查取消标记，用户取消后当前词完成即停止并将任务置为 `cancelled`。任务进度通过 `GlossaryRouteDeps.broadcast` 广播 `glossary-translate-job`（含 `status:'running'|'done'|'failed'|'cancelled'`、processed/total/okCount/failCount/reset/skippedManual/failures 等），响应与历史查询均含 `skippedManual`，内存与 DB 保留最近 30 个非运行中任务。服务启动注册路由时把遗留 `running` 任务置为 `failed`（error=`服务重启中断`）。 |
| `GET /glossary/translate-jobs/:jobId`（一键翻译 / 补译任务进度） | 返回 `{ok:true, job}`（`job.status` 为 `running`/`done`/`failed`/`cancelled`，含 processed/total/okCount/failCount/reset/failures/currentTerm 等）；内存未命中时从 `glossary_translate_jobs` 读取（历史任务在重启后仍可查询，遗留 running 显示为失败）；不存在返回 `{ok:false, error:'job not found'}`。前端一键翻译与补译均按 1 秒轮询直至非 running。 |
| `POST /glossary/translate-jobs/:jobId/cancel`（取消一键翻译 / 补译） | 对运行中任务写入取消标记并持久化 `cancel_requested`，返回 `{ok:true, job}`；任务在下一个词处理前/当前词完成后检测取消，最终状态为 `cancelled`，已成功回填的条目不回滚。非运行中或不存在于内存但已结束的任务返回 `{ok:true, job, alreadyFinished:true}`；内存缺失且库中仍为 `running` 的遗留任务直接收口为 `cancelled`。 |
| `GET /glossary/conflicts`（术语冲突检测） | 只读接口，口径见 §1 “待补译与冲突查看”。 |
| `POST /glossary/:term/translate`（按术语设为需重译） | 请求体 `{taskId?, task_id?, nodeId?, node_id?, includeManual?}`：不翻译术语文本本身——扫描源文按统一匹配器命中该术语的词条（跳过 `no_translation`；默认跳过人工台账条目 `origin='manual'`/`state_reason='manual_keep'`，仅显式 `includeManual=true` 时强制纳入并累计 `skippedManual`），设为需重译并入队（可指定优先翻译节点），任务状态回 `pending`，广播 `glossary-translated` 并返回 `{ok, affected, skippedManual}`，审计 `glossary.translate`（meta 含 `skippedManual/includeManual`） |
| `POST /glossary/:term/retranslate-affected` | 同步版定向标记：源文按统一匹配器命中该术语、且译文未命中该术语的词条设为需重译并入队（默认跳过 `no_translation` 与人工条目 `origin='manual' | state_reason='manual_keep'`；query/body 显式 `includeNoTranslation=1/true` 一并强制处理无需翻译条目，`includeManual=1/true` 才把人工条目纳入，返回 `skippedManual`；`no_translation` 的 `target` 为原文，不使用 target 判定已命中术语）；`retranslated`（待选择）的 `target` 是回退源文，不能据此判定已命中术语，仍按需重译处理并清版本行；与删术语的异步标记（§下）相互独立 |
| `POST /glossary/batch-delete` | 批量删低频存量 candidate：仅 `kind=candidate`、`count<=maxCount`、`source<>'manual'`，按 `scope`（global/任务 id/all）限定；须在带参路由前注册 |
| `POST /ledger/batch-retranslate` | 批量标记指定台账条目需重译：body `{entries:[{taskId/task_id, idx}], includeManual?}`；默认跳过人工条目（`origin='manual'` 或 `state_reason='manual_keep'`），仅 `includeManual:true` 时强制处理，返回 `{ok, affected, skippedManual, includeManual}` |

审计：术语新增/修改、删除、批量删除、翻译、单条翻译、一键翻译、补译任务完成与重译影响标记均写 `audit_log`，动作前缀 `glossary.`（`upsert` / `delete` / `batch-delete` / `translate` / `translate-single` / `translate-all` / `translate-pending` / `retranslate-affected`）；`taskId` 记录作用域任务 id（全局/全部为 `NULL`），`target` 为术语名（批量删除为 `batch-delete`），补译任务结束由 `system` 记录，`result` 按状态为 `ok`/`cancelled`/`failed`。翻译类元数据含作用域、译文摘要、翻译节点、重置数量与 `skippedManual`；单条翻译记录实际解析翻译节点 `resolvedNodeId` 与是否 `fallback`；术语联动/重译标记默认跳过人工台账条目，显式 `includeManual` 生效时同步记录。

### 术语变更联动

`resetEntriesForGlossaryChange(term, matchKinds, taskScope, opts)`（`glossary-change-helpers.ts`）+ `markLedgerRetranslate`（`repositories/ledger.ts`）：

- **扫描范围**：`findLedgerEntriesBySourceContains` 按源文 `instr(source, term)` 大小写敏感预筛，再用统一匹配器 `containsTerm`（含 ASCII 词边界）确认；全局变更扫所有任务，任务级变更只扫该任务。全局变更时，仍保有同名任务级术语行的任务默认跳过（由任务级行治理；`skipTasksWithTaskLevel:false` 除外）。
- **状态门槛**：只重置已结算的 `translated` / `retranslated` / `kept_original` / `failed`（`RESETTABLE_LEDGER_STATES`）。运行中仍在飞的条目台账状态是 `untranslated` / `needs_retranslate`，不在重置范围；`no_translation` 也不参与自动联动。人工条目（`origin='manual'` 或 `state_reason='manual_keep'`）跳过并计入 `skippedManual`。
- **重置内容**：`markLedgerRetranslate` 把状态改为 `needs_retranslate`（`state_reason='glossary'`）并入队 pending；**目标为空（NULL/空白）时为 `untranslated`**（reason 清空，仍确保 pending 入队）；**target 不修改**；`markLedgerRetranslate` 会清除该条目的 `entry_versions` 版本行；`done` 任务回置为 `pending`。新译文已满足约束的条目跳过（fixed 新译文已含于 target；keep 新规则 target 已含术语原文）。
- **触发时机**：新增术语、keep/fixed 切换、修改 fixed 译文（含空 fixed 自动补译成功回填）、删除术语；完全未变不重置。`POST /glossary/:term/translate` 另把任务状态显式回置 `pending`（见上表）。
- **是否自动重启**：**不会自动启动运行**。术语变更只标记状态并入队；若任务本轮的 worker 已跑空结束，不会自动调度新一轮，需要用户再次触发 `POST /tasks/:id/run`（`runTask` 入口允许 `pending/paused/failed/done`，会回滚残留 `claimed` 为 `pending` 并为 `needs_retranslate` 补队列）。若任务仍在运行、worker 未退出，新加入的 pending 行会被存活的 worker 自动领取。
- **运行中新增台账行不被本次运行感知**：`runTask` 在异步体开头一次性读取 `ledger` 构建 `byIdx` 快照（idx→source）；运行期间新插入的台账行不在此次运行的 `byIdx` 中，本次运行不会翻译它（即使队列里有 pending 行）。

删除 `DELETE /glossary/:term`（路由不声明 body schema：前端 DELETE 默认无请求体，`taskId`/`retranslateAffected` 支持 query 或可选 JSON body）：

- 行同步删除；若按当前作用域（全局删除查全局行，任务删除精确查该任务行）查到术语行，则按上述规则同步重置命中条目并返回 `reset`/`resetKept`（keep/fixed 两态一致；`manual_keep` 豁免，全局删除时仍保有同名任务级术语的任务除外），**不走**异步路径。
- 若未在该作用域查到术语行且 `retranslateAffected=1`（例如删除某任务级行但仅存全局行，或直接按源文清理），响应立即返回 `{ok:true, async:true}`，后台按统一匹配器扫描源文命中行（`findLedgerBySourceContains` + `containsTerm` 过滤），500 条/片让出事件循环标记 `needs_retranslate`（跳过 `no_translation`），完成后广播 `glossary-retranslate-done`；不带该参数则只删行不标记。

直连与翻译节点边界：单条/一键/空 fixed 自动补译走已配置翻译节点适配器（非导入期谷歌直连抓取）；每个翻译节点调用统一包一层超时（默认 15000ms，`GlossaryRouteDeps.termTranslateTimeoutMs` 可注入）与有限重试（默认最多 5 次尝试且上限 5，`termTranslateMaxAttempts` 可注入），仅对抛错/超时/`ok:false` 重试，译文有效性校验失败不重试；指定翻译节点时重试仍只调用该翻译节点，不会跨翻译节点切换。未显式指定 `proxy` 时 `proxyFetch` 从健康空闲端点中按 id 轮转选取，连续重试可优先改用不同代理端点（仅有一个可用端点或并发占满时除外）；显式传入固定代理的翻译运行批次不参与轮转。共识投票中失败翻译节点跳过，全部无有效译文才计失败。仍无跨请求配额/限流控制。

术语页交互（`web/src/pages/glossary.ts`、`web/src/main.ts`、`web/index.html`）：列表操作列的固定译文编辑按钮文案为「修改译文」（弹窗提示“请输入译文（留空则清除）”）；列表支持“仅待补译”筛选（传 `pending=1`）、译文来源筛选（`#termTargetSource` 传 `targetSource=manual|auto`）与关键词搜索（`#termSearchInput` 传 `q=`，输入 300ms 防抖自动刷新、回车或「搜索」立即检索、「清除」清空恢复全部，筛选变化回到第 1 页）；单条翻译按点击时所在行的作用域传 `taskId`（全局/全部不传），首次请求并行采样候选并返回短时效、一次性 `selectionToken`（120 秒、最多保留 30 个待选快照）；用户确认时第二次请求带 `selectionToken`，后端直接应用首次快照中选中的候选，不再调用翻译节点。过期、已使用、术语或范围变化、候选无效及并发写入未命中时返回可读错误并提示重新翻译；期间状态区显示阶段与已等待秒数、`<progress>` 为不确定态，并禁用全部单条翻译按钮和批量启动按钮，完成后恢复；同一作用域正在运行补译任务或全部范围任务时，后端以 `busy` 拒绝单条翻译并返回 `jobId`，同术语跨标签页并发由后端单飞返回 busy；兼容旧客户端直接传 `nodeId` 的直译请求；“一键翻译”与“补译待补译”均按当前作用域启动异步任务，前端按 1 秒轮询 `GET /glossary/translate-jobs/:jobId`，连续失败时按 1～5 秒退避最多重试 5 次，终态后刷新列表；工具栏 `<progress id="termJobProgress">` 与 `#termJobStatus` 展示 processed/total、成功/失败/联动重置/跳过人工、当前词及最多 3 条失败明细（注明其余失败数），部分失败与整体失败使用错误样式。运行中禁用两个启动按钮并显示“取消一键翻译”/“取消补译”按钮，取消后展示已处理进度、成功数与取消状态；离开术语页不再由公共轮询或 WebSocket 驱动列表请求，返回后立即补一次刷新，筛选/分页保留；「强制重译相关词条」调用同步接口时带 `includeNoTranslation=1`，若返回 `skippedManual>0` 则二次确认是否带 `includeManual=1` 强制纳入人工条目；确认框说明会连同“无需翻译”条目强制标记，并提示仍命中代码/数字等跳过规则的条目全量校验时可能再次判回无需翻译；术语页下方展示 `GET /glossary/conflicts` 返回的冲突提醒（最多前 10 条 + 其余计数），仅提醒不自动修改词条；单条翻译弹窗候选附带票数。「人工加入」前先调 `GET /glossary/:term/frequency`（返回 `count`/`lowFrequency` 及 `exists`/`existing`）：当前范围已存在同名术语时前端直接提示并拒绝添加（提示去列表编辑已有行），请求进行中禁用按钮防连点，并发歧义由后端 `createOnly` 兜底返回 `error:'exists'`；确认不存在且频次 <5 时仍走二次确认。术语译文下方展示人工确认时间 `reviewed_at`（如有）；修改/删除/翻译联动返回 `skippedManual` 时 toast 提示跳过的人工条数；人工译文来源筛选与一键翻译跳过统计保持可见。

## 附录：与旧文档的关系

| 旧文档 | 与本文关系 |
| --- | --- |
| [30-filtering-and-gates.md](30-filtering-and-gates.md) | 门禁判据 §2.3、保留原文与删除联动 §4 为权威，匹配口径与术语翻译以本文为准 |
| [34-entry-state-management.md](34-entry-state-management.md) | 条目状态机与版本留痕权威，术语删除联动口径以本文 §5 为准 |

主动舍弃的旧内容（无现行代码对应，不写成现行事实）：设计名 `keep_english`/`fixed_renderings` 与 `never_names`/`keep_in_source` 旧列名、`profile` 作用域、N-gram 提取法、>50 条 5% 线性频次阈值与“全部翻译完成跳过抽取”条件、候选固定截断 50、跨任务自动提升（`promoteTerm`/`global_terms.json`/≥2 任务确认）与 `applyGlossary` 模块承诺、adult 硬编码映射叙述、闸门失败自动修复承诺、抽取启发式产生 keep/candidate、导入期自动联网翻译。
