# 31 · 术语管理规则

> 本文是术语管理的**单一权威入口**：上半部分（§0 概览）一页看懂全链路；下半部分（§1–§5 详细）按代码事实逐层展开。
> 术语门禁判据与删除 keep 的完整联动只在 [30-filtering-and-gates.md](30-filtering-and-gates.md) §2.3/§4，本文 §4 只做指针摘要。
> 历史旧表述（如 `keep_english`、`fixed_renderings`、5% 线性频次阈值、跨任务自动提升）已与代码不符并删除，以本文与代码为准。
> 维护约定（2026-12-13）：术语主题全局只维护本文一份；旧文档相关章节已删除并以指针回链本文，后续新增规则只补本文对应层。

## 0. 概览：术语全链路

```mermaid
flowchart TD
    A[任务文本 entries] --> B{触发抽取?<br/>work 非空且未显式跳过}
    B -- 否 --> C1[跳过, termSkipped]
    B -- 是 --> D[本地正则分块抽取<br/>200 条/片跨片聚合频次]
    D --> E[停用/功能词+大小写一致性过滤]
    E --> F[频次自适应阈值过滤<br/>见 §2]
    F --> G[归一化去重+聚类]
    G --> H[复用已有译文 / 可选自动翻译<br/>termAutoTranslate 默认关]
    H --> I[INSERT OR IGNORE 入库<br/>task_id=本任务, ''=全局派生]
    J[基任务导入] --> K[先继承基任务术语行]
    K --> L{补跑提取? 非强制重分析且未跳过}
    L -- 是 --> D
    I --> M[门禁/保留联动<br/>判据见 30 §2.3/§4]
    I --> N[删除联动<br/>删 keep 重置 / 删 fixed 异步标记]
```

| 层 | 回答的问题 | 判定代码 | 详细节 |
| --- | --- | --- | --- |
| 数据模型 | 术语存什么、分几种、按什么作用域？ | `repositories/glossary.ts`、`migrations.ts` | §1 |
| 自动抽取 | 新文本里哪些词值得入库？ | `candidate-extractor.ts`、`term-normalizer.ts`、`task-import-service.ts` `runTermExtraction` | §2 |
| 继承补充 | 基任务术语怎么带到新任务？ | `task-import-service.ts` 术语阶段 | §3 |
| 门禁保留 | 术语何时拦译文、何时保原文？ | `term-service.ts` `checkTermGate`（判据权威在 30 号） | §4 |
| 术语翻译 | 译文从哪来、写回哪些行？ | `glossary-routes.ts`、`config/default.json` | §5 |

## 1. 详细：术语数据模型与类型语义

SQLite `glossary` 表，主键 `(term, task_id)`；`task_id=''`（含 NULL 兼容）为全局行，其余为任务级行。仓库层列清单 `GLOSSARY_COLUMNS`：

| 列 | 含义 |
| --- | --- |
| `term` | 术语原文（大小写敏感的原始写法，归一化键另存） |
| `kind` | `candidate` / `keep` / `fixed` 三类（见下） |
| `target` | 译文；`keep` 行写入时强制置 NULL（`POST /glossary/:term`），可为 NULL |
| `task_id` | 作用域；`''`=全局 |
| `retranslate` | 是否待重译标记位，默认 0；翻译回填时清 0 |
| `count` | 出现频次（抽取写入真实频次，全局派生/单条翻译新建为 1） |
| `source` | `extracted`（抽取）/ `manual`（手动）；upsert 时手动来源不被抽取来源覆盖 |
| `normalized_key` | 归一化键（`normalizeTermKey`），去重与译文复用查询键 |
| `cluster_id` | 聚类簇 ID（归一化+聚类管线产出，抽取直写路径不写、继承不带） |
| `created_at` | 写入时间戳 |

三类语义（与门禁的对应只摘要，判据见 30 号 §2.3）：

| kind | 语义 | 产生方式 |
| --- | --- | --- |
| `candidate` | 候选，待人工确认/改类；不参与门禁 | 自动抽取默认分类；手工新建默认类 |
| `keep` | 保留原文：源文命中词必须原样出现在译文，可触发自动保留原文结算 | 抽取启发式（全大写或含大写/数字且无小写）；手工改类 |
| `fixed` | 固定译文：源文命中词时译文必须包含 `target`，与同名 keep 冲突时让位 keep | 手工改类；单条翻译无既存行时新建的全局行 |

列表口径（`GET /glossary`）：`scope=all/''` 时按术语去重展示一行（全局行优先、其次频次最高任务行、`count` 求和、空 `target` 时取他行译文），并过滤孤儿行（`task_id` 指向不存在任务）；指定 scope 时按 `count DESC, term ASC` 分页（pageSize 默认 10、上限 200）。

## 2. 详细：自动抽取流程与频次策略

触发（导入路径，`runTaskImport` 术语阶段）：工作集非空（过滤空白词条后 `work.length > 0`）且 `skipTermAnalysis !== true`。纯本地正则处理，无网络依赖（自动翻译除外）。

1. **分块聚合**：文本按 `TERM_CHUNK=200` 分片，逐片收集未过滤频次与跨片全小写词集合，按小写键归并 `count`，收尾按全量条目数统一过滤——避免逐片过滤丢掉跨片才达标的术语。
2. **模式匹配**：`/\b[A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*)*\b/g` 匹配大写开头短语，长度 ≥2；>6 词、重复 token 短语（同一词 ≥3 连写/整短语重叠）丢弃；句首孤立单大写词不计（多为句首大写普通词假阳性，多词短语不受影响）。
3. **停用/功能词过滤**：`STOP` 集管单词与首词（全停用词短语、首词为停用词的短语丢弃）；`FUNCTION_WORDS` 管多词短语任意位置，含核心功能词即判句子碎片整短语丢弃。
4. **大小写一致性**：组成词只要在全文出现过全小写形式（长度 ≥2）的候选整条排除（既大写开头又出现过小写者不是始终大写的专名）。
5. **频次自适应阈值**（`adaptiveMinCount`，以条目数 N 为据）：

   | N | 基础 minCount |
   | --- | --- |
   | ≤5 | 1 |
   | 6–20 | 2 |
   | 21–50 | 3 |
   | >50 | `min(8, 3 + floor(log10(N/50)))`（对数增长封顶 8；旧 5% 线性阈值已废弃） |

   长度加权：多词术语阈值 −1（最低 1），单词术语 +1，含停用词的短语再 +2。
6. **分类启发式**：全大写且无数字、或含大写/数字且无小写 → `keep`；其余 → `candidate`。抽取不产生 `fixed`。
7. **归一化去重+聚类**：`processTermsFromFrequencies` 先按频次保留前 1000 个，再按 `normalizedKey` 合并（`count` 累加、`variants` 收集），经 `clusterCandidateTerms`（`src/domain/term/cluster.ts`）分配 `clusterId` 与簇内变体；最后按 `count` 降序截断至候选上限 `min(500, max(50, ceil(N/20)))`。
8. **译文复用/自动翻译**：先按 `(term = ? OR term = normalizedKey)` 查已有非空译文（全局行优先、`created_at` 降序）；仅当 `termAutoTranslate === true`（`config/default.json`，默认 `false`）、无现成译文、且存在已启用节点时，对前 100 个缺译术语以并发上限 5 直连谷歌翻译接口补译文（超时 10s，单条失败不阻断导入）。开关关闭时缺译候选 `target=NULL` 入库。
9. **入库**：候选以 `INSERT OR IGNORE`（`retranslate=0`）批量写入本任务行；同事务再派生全局术语——仅派生在本次文本中实际出现的全局行（单 token 按词元集合精确匹配，多词/非 ASCII 按全文子串匹配），无关全局术语不塞入。既存行不被抽取覆盖（重抽只补新行，见 §3）。

术语阶段独立 try/catch：失败只记日志并广播 `task-term-error`，导入继续；导入中止信号（任务被删除）向上穿透不吞。

## 3. 详细：继承与补充、重新术语分析

基任务导入（`baseTaskId` 存在且不同于本任务、基任务存在）术语阶段顺序：

| 情形 | 行为 |
| --- | --- |
| 默认（未强制重分析） | `inheritTerms`：先 `INSERT OR IGNORE` 复制基任务任务级术语行（含其全局派生行，保留 `kind/target/retranslate/count/normalized_key`，`created_at` 置当前）到新任务 |
| 继承 + 未显式跳过且工作集非空（`supplementTerms`） | 在继承结果上补跑一轮抽取（§2），新词补入；`termCount` 按本任务实际术语行总数汇报，重复候选不重复入行 |
| `forceReanalyzeTerms=true`（或字符串 `'true'`） | **不继承、只重新分析**（前端带 rvpacker 模板继承创建时自动发送，模板转换后旧术语可能不适用） |
| 显式 `skipTermAnalysis=true` | 只继承不提取（含不做全局派生）；无词条时整段跳过，checkpoint 记 `termSkipped`（reason：`explicit`/`empty`），随 `task-imported` 广播 |

重新术语分析端点 `POST /tasks/:id/terms/extract`（存量任务补抽，无导入标志）：任务导入中/翻译运行中/不存在/无源文本时拒绝；以 ledger 源文为输入调用同一 `runTermExtraction`，成功后合并回写 checkpoint（`terms`、`termSkipped=false`、清 `termsError`）并广播 `task-term-done`，失败广播 `task-term-error` 并返回错误。因抽取为 `INSERT OR IGNORE`，重抽只新增行——既存术语的 `kind/target/count` 不会被刷新。

## 4. 详细：门禁与保留联动（指针摘要）

- **术语门禁判据**只在 [30-filtering-and-gates.md](30-filtering-and-gates.md) §2.3 定义（仅 keep/fixed 参与、keep 原文须出现在译文、fixed 须含固定译文、长术语优先、空译文 fixed 跳过与 keep 让位），实现为 `term-service.ts` `checkTermGate`；候选译文结算优先级与保留原文自动判定见 30 号 §2–§4，本节不重复定义。
- **删 keep 术语**（`DELETE /glossary/:term`）：因该词被自动保留的词条（`keep_original` 且源文按词边界命中该词）重置为 `needs_retranslate`（reason=`glossary`）并入队、译文不变；`manual_keep` 不动；全局删除时仍保有同名任务级 keep 的任务除外——完整口径见 30 号 §4.3。
- **删 fixed（及非 keep 术语）且 `retranslateAffected=1`**：删除响应立即返回，异步按源文 LIKE 分片（500 条/片、让出事件循环）标记受影响词条需重译，跳过 `no_translation` 行（确定性无需翻译），完成后广播 `glossary-retranslate-done`；不带该参数则只删行不标记。keep 删除走上行同步重置路径，不走此异步路径。

## 5. 详细：术语翻译

| 端点 | 现行行为 |
| --- | --- |
| `POST /glossary/:term`（新增/改类/改译文） | 按 `(term, task_id)` 主键 upsert（taskId 缺省为全局 `''`）：kind 缺省沿用既存行、否则 `candidate`；`kind=keep` 时译文强制 NULL；`source=manual` 受保护不被后续抽取覆盖；缺省 `count=1` |
| `POST /glossary/:term/translate-single`（单条翻译） | 未指定 `nodeId`：全部已启用节点各译一次，去重后返回候选列表（`needsSelection`）供挑选，**不落库**；指定节点：经该节点适配器（缺失时回落 `google-free`）译为 zh-CN，空结果以术语原文兜底，回填该术语所有作用域行（清 `retranslate`），无任何行时新建全局 `fixed` 行 |
| `POST /glossary/translate-all`（一键翻译） | 对当前作用域（`taskId` 缺省为全局行集）逐术语经默认调度器选节点翻译（按优先级/失败率轮换，失败换下一个节点试至多适配器数次，不使用专属节点），成功回填本作用域行译文并清 `retranslate`；返回总数与逐条成功/失败结果。抽取期自动翻译与此无关，见 §2 第 8 步 |
| `POST /glossary/:term/translate`（按术语标记重译） | 注意：不翻译术语文本本身——扫描源文包含该术语的词条（跳过 `no_translation`），置需重译并入队（可指定优先节点），任务状态回 `pending`，广播 `glossary-translated` 并返回受影响计数 |
| `POST /glossary/:term/retranslate-affected` | 同步版定向标记：源文含该术语且译文不含该术语的词条置需重译（跳过 `no_translation`），只标记不入队；与删术语的异步标记（§4）相互独立 |
| `POST /glossary/batch-delete` | 批量删低频候选：仅 `kind=candidate`、`count<=maxCount`、`source<>'manual'`，按 `scope`（global/任务 id/all）限定；须在带参路由前注册（代码注记） |

直连与节点边界：单条/一键翻译走已配置翻译节点适配器（非导入期的谷歌直连抓取）；任一节点失败只跳过该节点换下一个，全部失败才计该术语失败，无统一重试/配额控制。

## 6. 详细：两态收敛、占位符、联动重置与补译（2026-12-15）

- kind 仅 keep/fixed：自动抽取默认 keep；存量 candidate 经一次性脚本迁 keep（5996 行）。术语翻译规则与单条/批量无关（同规则）。
- 占位符 ⟦T{n}⟧ 常开：claimBatch 认领时按适用术语（任务级优先）长术语优先替换、keep 用词边界/fixed 用子串、每处独立编号、原文已含 ⟦T{n}⟧ 整条跳过；节点返回严格计数（每 token 恰一次、无游离）后还原，失败走 term-placeholder 门禁失败换节点链。探针结论见 28 号文档（92/96）。
- 变更联动重置：新增术语、切换 kind、修改 fixed 译文、删除术语时，同步把命中且已结算的条目重置为 needs_retranslate（state_reason=glossary、译文保留待回退）；完全未变不重置；手动条目豁免；全局变更跳过仍有同名任务级术语的任务。接口返回 reset/resetTotal 计数。
- 跨任务自动提升：同名任务级行 ≥2 且无全局行时经 promoteGlossaryTerm 提升为全局行（count 合并、source=manual 任一行则继承）。
- 补译：导入期不直连抓取译文（仅复用已有译文、缺失留空）；仅手动一键翻译/单条翻译时补译，多节点逐个尝试、经译文有效性校验（非空/异于原文/无 ⟦ 残留/长度上限），无效不落库并换下一节点。

## 附录：与旧文档的关系

| 旧文档 | 与本文关系 |
| --- | --- |
| [30-filtering-and-gates.md](30-filtering-and-gates.md) | 门禁判据 §2.3、保留原文与删除联动 §4 仍为权威，本文 §4 只做指针摘要 |

主动舍弃的旧内容（无现行代码对应，不写成现行事实）：设计名 `keep_english`/`fixed_renderings` 与 `never_names`/`keep_in_source` 旧列名、`profile` 作用域、N-gram 提取法、>50 条 5% 线性频次阈值与“全部已译跳过抽取”条件、候选固定截断 50、跨任务自动提升（`promoteTerm`/`global_terms.json`/≥2 任务确认）与 `applyGlossary` 模块承诺、adult 硬编码映射叙述、闸门失败自动修复承诺。
