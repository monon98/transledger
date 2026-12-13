# 22 · 术语抽取流程与逻辑架构

## 概述

术语抽取（Term Extraction）是翻译系统在任务创建阶段自动执行的管线，目的是从待翻译文本中识别专有名词、人名、地名、技术术语等，生成术语候选列表并写入术语库（Glossary），供后续翻译时的术语闸门（Term Gate）使用。

## 触发条件

术语抽取在任务导入（`POST /tasks`、`POST /tasks/import-zip`）时触发，满足以下条件：

- 本次工作集非空（`work.length > 0`）
- `skipTermAnalysis !== true`（显式跳过）
- 并非所有条目都已含译文（`!work.every(e => e.target)`，全部已译时提取无意义）

若任一条件不满足，跳过术语抽取（`termSkipped=true`，checkpoint 记录 reason：explicit/empty/all-target）。

### 基任务继承与补充（增量场景）

基于已有任务创建（`baseTaskId`）时分两步走，见 `src/application/task/task-import-service.ts`：

1. **继承**：`hasBaseTask && !forceReanalyzeTerms` 时，先 `INSERT OR IGNORE` 复制基任务术语行（含全局派生行）到新任务。
2. **补充提取**：继承基础上且未显式跳过、非全部已译时，再对本次文本补跑一轮术语抽取（新文本可能带来基任务没有的术语），`termCount` 按任务实际术语行总数汇报。

`forceReanalyzeTerms=true`（或字符串 `'true'`）时**不继承、只重新分析**——前端在带 rvpacker 模板继承创建时自动发送该标志（模板格式转换后旧术语可能不再适用）。显式跳过/全部已译时只继承不提取。

术语阶段独立 try/catch：提取或继承失败只记录并广播 `task-term-error`，不拖垮整个导入；导入中止信号（任务被删）向上穿透。

## 完整流程

```
用户提交翻译文本 (entries[])
        │
        ▼
┌─────────────────────────────────────────┐
│ 1. 预处理                               │
│  - 过滤空/空白条目                      │
│  - 判断 skipTerm 标志                    │
└──────────────┬──────────────────────────┘
               │
               ▼
┌─────────────────────────────────────────┐
│ 2. 术语候选提取 (extractCandidateTerms) │
│  - 正则匹配大写开头短语 (N-gram)       │
│  - 停用词过滤 (STOP set)                │
│  - 频次过滤 (minCount, 默认 2)          │
│  - 启发式分类 (keep / candidate)        │
└──────────────┬──────────────────────────┘
               │
               ▼
┌─────────────────────────────────────────┐
│ 3. 归一化去重 (normalizeTermKey)       │
│  - 相同 normalizedKey 的术语合并        │
│  - count 累加，variants 收集            │
└──────────────┬──────────────────────────┘
               │
               ▼
┌─────────────────────────────────────────┐
│ 4. 聚类 (clusterCandidateTerms)         │
│  - 归一化键相等 → 同簇                 │
│  - 编辑距离 ≤ 2 → 拼写变体             │
│  - Jaccard bigram ≥ 0.7 → 短语重排     │
│  - token 重叠 ≥ 50% → 语义相关          │
└──────────────┬──────────────────────────┘
               │
               ▼
┌─────────────────────────────────────────┐
│ 5. 术语译文复用/生成                    │
│  - 查询 glossary 表复用已有译文         │
│  - (可选) termAutoTranslate 开关        │
│    → 调用 Google Free 节点翻译术语      │
└──────────────┬──────────────────────────┘
               │
               ▼
┌─────────────────────────────────────────┐
│ 6. 写入术语库 (glossary 表)             │
│  - INSERT OR IGNORE                     │
│  - 字段: term, kind, target, task_id,   │
│    retranslate, count, normalized_key    │
└──────────────┬──────────────────────────┘
               │
               ▼
┌─────────────────────────────────────────┐
│ 7. 日志记录                             │
│  - log.info: candidateCount, terms[]    │
└─────────────────────────────────────────┘
```

## 逻辑架构图

```mermaid
flowchart TB
  subgraph L5["L5 · Presentation / Control Plane"]
    WEB[Web UI - 术语管理面板]
    API[REST API - POST /tasks]
  end

  subgraph L4["L4 · Application / Orchestration"]
    TS[TaskService]
    TE[TermExtractor Service]
    TS -->|entries[]| TE
  end

  subgraph L3["L3 · Domain (pure logic)"]
    CE[extractCandidateTerms<br/>N-gram + 停用词 + 频次过滤]
    NORM[normalizeTermKey<br/>归一化键生成]
    CLUSTER[clusterCandidateTerms<br/>多层聚类]
    TE --> CE
    CE --> NORM
    NORM --> CLUSTER
  end

  subgraph L2["L2 · Infrastructure / Adapters"]
    GL[glossary 表<br/>SQLite]
    NODE[TranslationNode<br/>Google Free]
    TE -->|查询复用译文| GL
    TE -->|termAutoTranslate| NODE
    TE -->|写入术语| GL
  end

  subgraph L1["L1 · Runtime / Process"]
    DAEMON[Daemon Process]
    DAEMON --> TS
  end

  WEB --> API
  API --> TS
```

## 代码逻辑抽象

### 输入

- `entries: { idx, source, target? }[]` — 待翻译条目列表
- `skipTermAnalysis: boolean` — 是否跳过术语分析
- `baseTaskId?: string` — 基础任务 ID（增量场景；触发术语继承）
- `forceReanalyzeTerms?: boolean | string` — 强制重分析术语不继承基任务术语行（`true`/`'true'` 生效）

### 处理步骤

#### Step 1: 预处理

```typescript
const entries = rawEntries.filter(e => e.source?.trim().length > 0);
const hasBaseTask = !!body?.baseTaskId && taskExists(String(body.baseTaskId));
const forceReanalyzeTerms = body?.forceReanalyzeTerms === true || body?.forceReanalyzeTerms === 'true';
const inheritTerms = hasBaseTask && !forceReanalyzeTerms;
const runExtraction = work.length > 0 && body?.skipTermAnalysis !== true && !work.every(e => !!e.target);
// inheritTerms 时先复制基任务术语行；runExtraction 时再补跑提取（继承+补充），termCount 按实际行数汇报
```

#### Step 2: 候选提取 (`extractCandidateTerms`)

- 正则 `\b[A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*)*\b` 匹配大写开头短语
- 停用词过滤（STOP set, ~60 个常见英文词）
- 最小长度 ≥ 2
- **自适应最小频次策略**：
  - 基础阈值根据文本量动态调整：
    - ≤5 条目：minCount=1（短文本，保留所有候选）
    - 6-20 条目：minCount=2
    - 21-50 条目：minCount=3
    - >50 条目：minCount = max(3, floor(N × 5%))（相对阈值）
  - 长度加权：多词术语（≥2 词）阈值降低 1（更具体、噪声更低）；单词术语阈值提高 1（更通用、噪声更高）
- 启发式分类：
  - 全大写且无数字 → `keep`（保留原文）
  - 含大写/数字且无小写 → `keep`
  - 其余 → `candidate`

#### Step 3: 归一化 (`normalizeTermKey`)

- 将术语转为归一化键（小写、去空格等）
- 相同键的术语合并，count 累加，variants 收集

#### Step 4: 聚类 (`clusterCandidateTerms`)

多层聚类策略：

| 层级 | 条件 | 含义 |
|------|------|------|
| 1 | 归一化键相等 | 精确匹配 |
| 2 | 编辑距离 ≤ 2 且长度 ≥ 4 | 拼写变体 |
| 3 | Jaccard bigram ≥ 0.7 | 短语重排/缩写 |
| 4 | token 重叠 ≥ 50% | 语义相关 |

#### Step 5: 译文复用/生成

1. 查询 `glossary` 表：`SELECT target FROM glossary WHERE (term=? OR term=?) AND target IS NOT NULL`，按全局优先、时间降序取最新
2. 若 `termAutoTranslate=true` 且无译文：调用 Google Free 节点翻译术语
3. 写入 `glossary` 表：`INSERT OR IGNORE`

#### Step 6: 写入术语库

```sql
INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key)
VALUES (?, ?, ?, ?, 0, ?, ?, ?)
```

### 最小频次策略（自适应）

术语抽取的最小频次（minCount）不再使用固定值，而是根据文本量和术语长度动态调整：

| 文本量（条目数 N） | 基础 minCount | 说明 |
|---|---|---|
| N ≤ 5 | 1 | 短文本，保留所有候选 |
| 6 ≤ N ≤ 20 | 2 | 中等文本 |
| 21 ≤ N ≤ 50 | 3 | 较长文本 |
| N > 50 | max(3, floor(N × 5%)) | 相对阈值，避免噪声爆炸 |

**长度加权：**

| 术语类型 | 阈值调整 | 理由 |
|---------|---------|------|
| 多词术语（≥2 词） | baseMin - 1（最低 1） | 更具体，噪声更低 |
| 单词术语（1 词） | baseMin + 1 | 更通用，噪声更高 |

**设计理由：**
- 短文本中术语出现次数天然少，固定阈值会漏掉重要术语
- 长文本中单次出现的术语大概率是噪声，需要提高阈值
- 多词术语（如 "DeepSeek Translate"）比单词术语（如 "API"）更具体，相同频次下信息量更高

### 配置开关

| 配置项 | 文件 | 默认值 | 说明 |
|--------|------|--------|------|
| `termAutoTranslate` | `config/default.json` | `false` | 是否自动翻译术语 |

### 术语类型映射

| kind 值 | 含义 | 处理方式 |
|---------|------|----------|
| `keep` | 保留原文 | 翻译时不得译成中文 |
| `fixed` | 固定译文 | 按 fixed_renderings 翻译 |
| `candidate` | 候选术语 | 待确认，可提升为全局术语 |

### 术语闸门（Term Gate）

翻译完成后，对每个条目的译文进行校验（**已实现**，`checkTermGate` in `src/application/term/term-service.ts`）：

- `keep` 类型术语不得出现在译文中（应保留原文）
- `fixed` 类型术语必须按固定译文出现
- 不通过 → 自动修复或标记 QA 失败

当前实现：翻译后调用 `checkTermGate`；若不通过，标记 `retranslate=1`（自动重译）。QA gate (`structureChecks`/`semanticChecks`) 一并执行。

### 增量场景

当 `baseTaskId` 提供时：

1. 从基础任务的 ledger 读取已有词条（source_hash + target）
2. `matchIncremental` 匹配新旧词条
3. 复用的词条直接写入新任务 ledger（channel='reused'）
4. 仅未匹配的词条进入翻译队列

### 相关文件

| 文件 | 职责 |
|------|------|
| `src/presentation/http/routes.ts` | 术语抽取触发与编排 |
| `src/application/term/term-normalizer.ts` | 归一化管线（提取→归一化→聚类） |
| `src/application/term/candidate-extractor.ts` | 候选术语提取 |
| `src/domain/term/normalize.ts` | 归一化键、编辑距离、Jaccard |
| `src/domain/term/cluster.ts` | 多层聚类 |
| `src/infrastructure/storage/` | glossary 表 CRUD |

### 避坑对应

- **单一数据源**：术语仅存于 SQLite `glossary` 表，按 task_id 区分（无 profile/global scope）
- **数据驱动**：adult/术语映射不硬编码，profile 作用域可配置
- **术语归一化/聚类**：v1 已实现，聚类配置可调
- **遮罩严格校验**：token 必须完整往返，位置式修复禁止

## 模块补充：translation-domain（合并自 `docs/design/modules/translation-domain.md` · Round4 文档整合）

## 模块：TranslationDomain

**职责**：纯领域逻辑，无 IO 依赖（部分实现）。

- `Entry` 值对象：`{ id, source, context?, placeholders[], kind }`
- `TranslationResult`：`{ entryId, target, node, confidence, timestamp, version }`
- `TranslationJob`：一组 Entry 的翻译执行单元（可切片）。
- 纯函数：
  - `classifyEntry(text) -> EntryKind`（`src/domain/translation/classify.ts`）
  - `maskTerms(text, glossary) -> masked` / `unmaskTerms`（`mask.ts`）
  - `validateResult(result) -> boolean`（`validate.ts`）
- 未实现：`maskTerms` 严格校验；QualityGate 已实现（`src/application/quality/qa-gate.ts`），AutoRepair 未实现。
- 测试：`tests/unit/text/special.test.ts`、`tests/unit/quality/qa-gate.test.ts`。
