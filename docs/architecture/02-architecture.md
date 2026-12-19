# 02 · 架构

## 分层架构

```
┌──────────────────────────────────────────────────────────────┐
│  L5  Presentation / Control Plane                            │
│  Web UI (native HTML/JS)  ·  REST/WS API  ·  CLI  ·  Scheduler (cron)    │
├──────────────────────────────────────────────────────────────┤
│  L4  Application / Orchestration                              │
│  TaskService · PipelineOrchestrator · IncrementalMatcher       │
│  术语门禁 checkTermGate · NodeRegistry · AuditService                    │
├──────────────────────────────────────────────────────────────┤
│  L3  Domain (pure logic, framework-agnostic)                 │
│  TranslationDomain · GlossaryDomain · RateLimitPolicy          │
│  ContentClassifier · QualityGate                              │
├──────────────────────────────────────────────────────────────┤
│  L2  Infrastructure / Adapters                               │
│  Node adapters (local/paid/free) · Storage · Logger · Queue   │
│  Event bus · HTTP client · FS                                 │
├──────────────────────────────────────────────────────────────┤
│  L1  Runtime / Process                                       │
│  Daemon · Worker pool · Process supervisor (watchdog)         │
└──────────────────────────────────────────────────────────────┘
```

## 依赖方向

依赖只能向下。Domain 层无 IO 依赖。模块间通过 Port 接口与事件总线通信，禁止直接 import 内部实现。

## 核心 Port

| Port | 职责 | 实现 |
|---|---|---|
| `TranslationNode` | 单翻译节点翻译能力 | 本地/付费/免费适配器 |
| `NodeRegistry` | 翻译节点注册/发现/健康 | 内存+持久化 |
| `Storage` | KV/文档/账本持久化 | SQLite/JSONL/FS |
| `Queue` | 任务队列 | 内存+持久化 |
| `EventBus` | 事件发布订阅 | in-process / Redis |
| `Logger` / `AuditLog` | 结构化日志与审计 | pino + audit table |
| `CheckpointStore` | 断点快照 | Storage 实现 |
| `TermExtractor` | 术语抽取 | N-gram/LLM |
| `Matcher` | 增量匹配 | 内容哈希/模糊 |

## 系统架构图

```mermaid
flowchart TB
  subgraph L5[Presentation / Control Plane]
    WEB[Web UI native HTML/JS]
    API[REST/WS API]
    CLI[CLI]
    CRON[Scheduler]
  end
  subgraph L4[Application]
    TS[TaskService]
    PO[PipelineOrchestrator]
    IM[IncrementalMatcher]
    NR[NodeRegistry]
    TMS[术语门禁]
    AS[AuditService]
  end
  subgraph L3[Domain]
    TD[TranslationDomain]
    GD[GlossaryDomain]
    RLP[RateLimitPolicy]
    CC[ContentClassifier]
    QG[QualityGate]
  end
  subgraph L2[Infrastructure]
    NA[Node Adapters<br/>local/paid/free]
    ST[Storage<br/>SQLite/FS]
    Q[Queue]
    EB[EventBus]
    LG[Logger/Audit]
  end
  subgraph L1[Runtime]
    DM[Daemon]
    WP[Worker Pool]
    WD[Watchdog]
  end
  WEB --> API
  CLI --> TS
  CRON --> TS
  API --> TS
  TS --> PO
  PO --> IM
  PO --> NR
  PO --> TMS
  TS --> AS
  PO --> TD
  PO --> CC
  PO --> QG
  TD --> GD
  TD --> RLP
  NR --> NA
  PO --> ST
  PO --> Q
  PO --> EB
  AS --> LG
  DM --> WP
  WD --> DM
```

## 翻译流程图

```mermaid
flowchart LR
  A[Source Files] --> B[Classify]
  B --> C[Auto Terms]
  C --> D[Build Policy]
  D --> E[Incremental Match]
  E --> F[Queue Delta]
  F --> G[Translate Workers]
  G --> H[Quality Gate]
  H -->|pass| I[Merge Output]
  H -->|fail| J[Auto Repair]
  J --> G
  I --> K[Term Export]
  K --> L[Final Audit]
```

## 翻译节点路由图

```mermaid
flowchart TB
  E[Entry] --> CC[ContentClassifier]
  CC -->|adult| A[Adult-capable Nodes<br/>bing/google]
  CC -->|clean short| B[Parallel Nodes<br/>+ pickBetter]
  CC -->|clean long| C[Batch Nodes]
  CC -->|code| D[Skip or Code Node]
  CC -->|term| E2[Keep English]
  A --> Fallback
  B --> Fallback
  C --> Fallback
  Fallback --> Result
```

- Web UI：原生 HTML/JS + TypeScript（`web/index.html` + `web/src/main.ts`），Vite 构建到 `dist-web/`，非 SPA 框架。
- QualityGate：已实现（`src/application/quality/qa-gate.ts`）；AutoRepair：❌ 未实现（翻译流程图中 H/J 为设计目标）。
- 术语抽取器：N-gram + DBSCAN 聚类；无 LLM 抽取。
- EventBus：in-process（无 Redis）。
- NodeRegistry：内存列表，持久化在 nodes 表但无健康检查/熔断。
- Matcher：内容哈希（exact），无模糊匹配。

## 实现约定（避坑）

- **事件循环隔离**：本地模型等 CPU/IO 密集车道使用 worker threads 或独立进程，避免饿死 API 回调。
- **正则约定**：避免复用带 `g` 标志的 RegExp 调用 `.test()`；遮罩 token 校验使用严格匹配而非位置修复。
- **术语/翻译节点映射数据驱动**：不硬编码；profile 作用域可配置。
