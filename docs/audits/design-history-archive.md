# 历史设计档案（合并版）

本文归档历史设计稿/探针/方案记录，仅供追溯；其中的现行规则、默认值、路径、状态可能已过时，现状以 docs/design/ 与 docs/architecture/system.md 为准。合并自 7 份历史文档，按原文字句保留（仅将相对链接改写到归档后的正确位置）。

## 目录

| 锚点 | 标题 | 状态 | 现行权威文档指针 |
|---|---|---|---|
| [`design-02`](#design-02) | [02 初始架构设计](#design-02) | 历史设计稿，已被取代 | [docs/architecture/system.md](../architecture/system.md) |
| [`design-23`](#design-23) | [23 翻译失败/代理/订阅设计](#design-23) | 历史设计稿 | 代理池现行 [docs/design/32-proxy-pool.md](../design/32-proxy-pool.md)；失败分类/节点 [docs/design/33-node-management.md](../design/33-node-management.md)；过滤门禁 [docs/design/30-filtering-and-gates.md](../design/30-filtering-and-gates.md)；词条状态 [docs/design/34-entry-state-management.md](../design/34-entry-state-management.md) |
| [`design-24`](#design-24) | [24 v2 UI/代理/产物/日志方案](#design-24) | 历史需求方案 | 现行 UI [docs/design/11-web-ui.md](../design/11-web-ui.md)、API [docs/design/12-api.md](../design/12-api.md)、代理 [docs/design/32-proxy-pool.md](../design/32-proxy-pool.md)、状态 [docs/design/34-entry-state-management.md](../design/34-entry-state-management.md)、日志审计 [docs/design/10-logging-audit.md](../design/10-logging-audit.md) |
| [`design-25`](#design-25) | [25 UI placement v3](#design-25) | 历史放置方案（已被统一设置区取代，见 32 §6 / 11） | [docs/design/32-proxy-pool.md](../design/32-proxy-pool.md) §6、[docs/design/11-web-ui.md](../design/11-web-ui.md) |
| [`design-27`](#design-27) | [27 批分隔符与 hash 转义探针](#design-27) | 历史调研 | 发送适配 [src/application/translation/send-text.ts](../../src/application/translation/send-text.ts)，现行规则见 [docs/design/33-node-management.md](../design/33-node-management.md) §4 |
| [`design-28-term`](#design-28-term) | [28-term 术语占位符存活探针](#design-28-term) | 历史探针；占位符 `⟦T{n}⟧` 已实现（[src/application/translation/send-text.ts](../../src/application/translation/send-text.ts)） | 现行规则见 [docs/design/33-node-management.md](../design/33-node-management.md) §4（发送） |
| [`design-36`](#design-36) | [36 大任务删除/导出卡顿修复建议方案](#design-36) | **已实施**（`applyJsonEdits` 单遍拼接等）；原文中的「待确认实施/不……时序」等为当时建议；历史停摆数据（17:11–17:34 等）保留为历史证据 | 现行删除/导出语义以 [docs/design/12-api.md](../design/12-api.md) 与 [docs/design/29-zip-import-export.md](../design/29-zip-import-export.md) 为准 |

---

<a id="design-02"></a>
# 02 · 架构

> 归档：原文取自 HEAD e621eca；状态见上方目录。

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

---

<a id="design-23"></a>
# 23 · 翻译失败处理与代理池/订阅链接增强设计

> 归档：原文取自 HEAD e621eca；状态见上方目录。

> 本文是需求 t1 的设计产物，供后端/前端/文档/测试/评审/集成阶段使用。所有新增/变更均以本设计为准；与旧文档冲突处以本设计为准。

## 1. 目标与范围

### 1.1 目标

1. **翻译失败分类处理**
   - 翻译节点报错（网络/超时/5xx/空响应）→ 换代理重试；
   - 拒绝翻译/无效结果 → 自动切换其他翻译服务（翻译节点）；
   - 重译时优先选择与上次不同的翻译节点。
2. **代理池全池持久化缓存**：所有端点、订阅、设置、统计重启不丢失，写穿缓存。
3. **代理池与订阅链接关系增强**：订阅计数、定时/手动刷新、失败自动移除+日志、删除订阅不删代理端点仅置无上游、刷新去重保留状态、多次 ping 失败降优先级+移除前兜底 ping、ping 成功重置统计、按延迟排序。
4. **UI 与文档同步更新**。

### 1.2 范围内

- 数据模型、API 契约、调度/重试逻辑、刷新与 ping 策略、UI 与文档。

### 1.3 范围外

- 代理凭据加密、per-IP 令牌桶、轮换策略配置（仍按现有规划后续迭代）。

---

## 2. 现状与差距（与代码对齐）

| 能力 | 现状 | 差距 |
|---|---|---|
| 代理池持久化 | SQLite `proxy_endpoints/subscriptions/settings` | 缺少上游订阅、ping 统计、优先级字段 |
| 订阅 | `string[]` | 无计数、失败计数、刷新时间、状态 |
| 刷新 | 手动 `/proxy/refresh` + `refreshAll` | 无定时、无单订阅刷新、无失败移除/日志、无去重保留状态 |
| 删除订阅 | 仅移除 URL | 需保留代理并置无上游 |
| ping | 3 次直接移除 | 需降优先级 + 兜底 ping + 成功重置 |
| 排序 | pick 按延迟 | 全池/候选池需按延迟排序展示 |
| 翻译失败 | 重试同翻译节点 3 次 | 需分类：换代理 vs 切换翻译节点 |
| 重译选翻译节点 | 无避免上次 | 需排除上次翻译节点 |

---

## 3. 数据模型变更

### 3.1 ProxyEndpoint

```ts
export interface ProxyEndpoint {
  id: string;
  host: string;
  port: number;
  protocol: 'http' | 'socks5';
  healthy: boolean;
  latency: number;          // ms，-1 未测/失败
  lastCheck: number;        // 上次 ping 时间戳
  lastSuccessAt: number;    // 上次 ping 成功时间戳
  pingFailCount: number;    // 连续 ping 失败次数
  priority: number;         // 0..100，默认 100；每次 ping 失败 -20
  active: boolean;          // 是否在候选（备选）池
  upstreamSubscription: string | null; // 来源订阅 URL；无上游为 null
}
```

**派生状态**（不存储，代码派生）：

- `status = healthy && priority >= 60 ? 'healthy' : priority > 0 ? 'degraded' : 'dead'`

### 3.2 ProxySubscription

```ts
export interface ProxySubscription {
  url: string;
  failCount: number;        // 连续刷新失败次数
  lastRefreshAt: number;
  lastError: string | null;
  status: 'active' | 'failing' | 'removed';
  removedAt: number | null;
  // endpointCount 由 endpoints 中 upstreamSubscription===url 计数得出
}
```

### 3.3 DB Schema（迁移）

在 `src/infrastructure/storage/storage.ts` 的 `MIGRATION_SQL` 与兼容 ALTER 中追加：

```sql
-- proxy_endpoints 新增列
ALTER TABLE proxy_endpoints ADD COLUMN upstream_subscription TEXT;
ALTER TABLE proxy_endpoints ADD COLUMN ping_fail_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE proxy_endpoints ADD COLUMN priority INTEGER NOT NULL DEFAULT 100;
ALTER TABLE proxy_endpoints ADD COLUMN last_success_at INTEGER NOT NULL DEFAULT 0;

-- proxy_subscriptions 新增列
ALTER TABLE proxy_subscriptions ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE proxy_subscriptions ADD COLUMN last_refresh_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE proxy_subscriptions ADD COLUMN last_error TEXT;
ALTER TABLE proxy_subscriptions ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE proxy_subscriptions ADD COLUMN removed_at INTEGER;

-- 代理设置键（存 proxy_settings）:
-- refresh_interval_ms (default 3600000)
-- ping_interval_ms (default 120000)
-- ping_degraded_threshold (default 3)
-- ping_unhealthy_threshold (default 5)
-- ping_remove_threshold (default 7)
-- subscription_fail_remove_threshold (default 3)
-- max_proxy_retries (default 2)
```

所有 ALTER 使用 try/catch 兼容旧库。

### 3.4 翻译失败相关

- `TranslateRequest` 扩展可选 `proxy?: { host; port; protocol }`，供翻译节点适配器注入代理 agent。
- `TranslationErrorType = 'node_error' | 'rejected' | 'rate_limited' | 'quota_exhausted' | 'invalid_result' | 'unknown'`。
- `ledger.error` 建议前缀类型：`"node_error: timeout"`，便于 UI/审计分类。
- `queue` 不新增列；重译时通过 `ledger.node_id` + `ledger.retranslate` 判断避免翻译节点。可选新增 `avoid_node TEXT`（建议新增，便于显式传递），迁移 `ALTER TABLE queue ADD COLUMN avoid_node TEXT`。

### 3.5 翻译节点（nodes 表）

翻译节点表字段、失败计数与 `last_failure_type`、冷却列口径见 [33-node-management.md](../design/33-node-management.md) §1.1，选翻译节点与冷却分流见 33 号 §3。

---

## 4. 全池持久化缓存

- **内存**：`proxyPool.endpoints/subscriptions/settings` 为运行时缓存。
- **写穿**：所有变更（导入/删除/激活/健康检查/ping/刷新）调用 `saveProxy()` 同步落库。
- **启动恢复**：`registerRoutes` 启动时从 DB 加载端点（含新字段）、订阅（含元数据）、设置；缺失列通过 ALTER 补齐。
- **全池**：`endpoints` 数组即全池；`active=true` 的子集为候选池。不丢失任何端点。
- **计数**：订阅计数由 DB/内存派生（`endpoints.filter(e => e.upstreamSubscription === url).length`），避免冗余不一致。

---

## 5. 订阅管理

### 5.1 导入（import-url）

1. fetch 订阅文本；
2. 解析 proxies；
3. 对每个 proxy：
   - key = `host:port:protocol`；
   - 若已存在：保留状态（healthy/latency/failCount/pingFailCount/priority/active），仅在 `upstreamSubscription` 为空时设为当前 url；不重置；
   - 若不存在：新建端点，`upstreamSubscription = url`，`healthy=true`，`priority=100`，`pingFailCount=0`；
4. `addSubscription(url)`（幂等）；
5. `saveProxy()`；
6. 返回 `{ imported: 新增数量, updated: 去重数量, total, subscription }`。

### 5.2 删除订阅（remove-subscription）

- **不删除任何代理端点**；
- 将 `upstreamSubscription === url` 的端点置为 `null`；
- 移除订阅记录（或标记 `status='removed'` + `removedAt`；推荐移除记录以保持列表干净，但审计保留日志）；
- `saveProxy()`；
- 返回 `{ removedSubscription: url, affectedEndpoints: n, subscriptions }`。

### 5.3 刷新

- **手动**：`POST /proxy/refresh`（无 body 刷新全部）或 `POST /proxy/refresh-subscription {url}`（单个）。
- **定时**：`setInterval(refreshAll, refreshIntervalMs)`，仅当 `proxyPool.enabled` 时执行；避免重叠（`refreshInProgress` 守卫）。
- **去重保留状态**：同 5.1。
- **失败计数**：每次刷新失败 `failCount++`，记录 `lastError`；成功重置 `failCount=0`、`lastError=null`、`status='active'`、`lastRefreshAt=now`。
- **自动移除**：`failCount >= subscriptionFailRemoveThreshold`（默认 3）时：
  - 移除订阅记录；
  - 将其上游端点 `upstreamSubscription` 置 `null`；
  - 写审计日志（actor=system，action=subscription_auto_removed，target=url，meta={failCount,lastError}）；
  - daemon.log 记录。
- **计数**：刷新返回与 UI 展示订阅计数（当前上游端点数）。

### 5.4 刷新间隔设置

- `POST /proxy/settings { refreshIntervalMs }`，范围 60000..86400000；更新定时器（重启 interval）。
- 持久化到 `proxy_settings`。

---

## 6. Ping 失败降级与移除

### 6.1 阈值（可配置）

| 阈值 | 默认 | 含义 |
|---|---|---|
| `pingDegradedThreshold` | 3 | 连续失败达此值：降优先级、移出候选池（degraded） |
| `pingUnhealthyThreshold` | 5 | 连续失败达此值：标记 unhealthy |
| `pingRemoveThreshold` | 7 | 连续失败达此值：执行兜底 ping；失败则移除端点 |
| `priorityDecrement` | 20 | 每次失败优先级减量（最低 0） |

### 6.2 healthCheck 流程

1. **候选池 ping**：对 `active=true` 端点 ping（5s 超时）。
   - 成功：`healthy=true`、`latency=ms`、`pingFailCount=0`、`priority=100`、`lastSuccessAt=now`、`lastCheck=now`。
   - 失败：`pingFailCount++`、`priority=max(0,priority-20)`、`latency=-1`、`lastCheck=now`；
     - `>= degraded`：`active=false`；
     - `>= unhealthy`：`healthy=false`；
     - `>= remove`：执行兜底 ping（6.3）。
2. **候选池补齐**：若 `active` 数 < `maxActive`，从非 active 端点中按 `priority desc, pingFailCount asc, latency asc` 选取补齐数量，ping 测试；成功则 `active=true` 并重置统计；失败则按上述降级，可能移除。
3. **兜底 ping（移除前）**：对达到 remove 阈值的端点再 ping 一次（可使用更长超时 10s）。
   - 成功：重置全部统计（healthy=true, priority=100, pingFailCount=0, active=true, latency=ms）；
   - 失败：从全池删除端点，写审计日志（action=endpoint_removed_ping_failed）与 daemon.log。
4. **排序**：全池与候选池在 API 输出时按 `healthy desc, priority desc, latency asc`（未测 latency 视为 99999）排序。

### 6.3 ping 成功重置统计

任何一次 ping 成功即重置 `pingFailCount=0`、`priority=100`、`healthy=true`，并更新 `lastSuccessAt`。请求翻译成功不重置 ping 统计（仅 ping）。

---

## 7. 翻译失败分类与重试/切换

### 7.1 错误分类器

新增 `src/application/translation/failure-classifier.ts`（或 domain），函数：

```ts
export type TranslationErrorType = 'node_error' | 'rejected' | 'rate_limited' | 'quota_exhausted' | 'invalid_result' | 'unknown';

export function classifyTranslationFailure(resp: TranslateResponse, httpStatus?: number): TranslationErrorType;
```

判定规则（按优先级）：

1. `httpStatus === 429` 或消息含 `too many requests` / `rate limit` → `rate_limited`。
2. 消息含 `quota` / `exhausted` / `limit exceeded` → `quota_exhausted`。
3. 网络/超时/5xx/空 transport（`ECONNRESET`、`ETIMEDOUT`、`fetch failed`、status >=500）→ `node_error`。
4. 结果文本为空/空白，或 CJK 归一化长度比例 < 0.15 / > 8 → `invalid_result`（视为拒绝/无效）。
5. 结果文本含拒绝短语（`I cannot`、`I'm sorry`、`I am unable`、`cannot translate`、`refuse`）→ `rejected`。
6. 其他 → `unknown`。

提供辅助：`isProxyRetryable(type)`（仅 `node_error`）、`isProviderSwitch(type)`（`rejected`/`invalid_result`/`rate_limited`/`quota_exhausted`/`unknown`）。

### 7.2 重试与切换策略

在 `processOne` 中：

1. 初始翻译节点选择：`sched.pickNode(item, failedSources, avoidNodeId)`（avoidNodeId 为上次翻译节点）。
2. 若 `node_error` 且代理池启用：
   - 使用 `proxyPool.pick()` 获取代理，注入 `TranslateRequest.proxy`；
   - 同一翻译节点最多重试 `maxProxyRetries`（默认 2）次，每次使用不同代理；
   - 代理端点耗尽或仍失败 → 标记翻译节点失败（`sched.recordFailure`、`nodes.failure_count++`），加入 `failedSources`，切换翻译节点。
3. 若 `rejected` / `invalid_result` / `rate_limited` / `quota_exhausted` / `unknown`：
   - 不换代理重试；直接切换翻译节点（`failedSources.add(nodeId)`，`pickNode` 下一个）；
   - `rate_limited`/`quota_exhausted` 额外触发翻译节点冷却（30s；quota 12h）。
4. 单条目最大翻译节点切换次数：3；耗尽则条目失败，`queue.status='failed'`，`failed_source` 记录最后翻译节点，`ledger.error` 记录类型与消息。
5. 成功时 `sched.recordSuccess(nodeId)`，`nodes.failure_count=0`。

### 7.3 代理注入适配器

- `TranslateRequest` 增加 `proxy?: { host; port; protocol }`。
- 翻译节点适配器在发起 HTTP 请求时，若提供 proxy，使用对应 agent；不支持代理的翻译节点忽略该字段（不报错）。
- 代理池 `pick()` 按延迟排序 + round-robin；无可用代理返回 `undefined`，此时回退直连。

---

## 7.4 自动需重译条件改进（v2）

门禁判据、失败记录口径与结算状态统一见 [30-filtering-and-gates.md](../design/30-filtering-and-gates.md)（§1–§3）；本节旧表述删除，不再维护。本文其余章节（失败分类/代理/调度）不受影响。

## 8. 重译翻译节点选择

重译避开上次翻译节点的数据来源、`avoidNodeId` 传法与兜底复用规则见 [33-node-management.md](../design/33-node-management.md) §3.2。

---

## 9. API 契约变更

### 9.1 GET /proxy（增强）

```json
{
  "enabled": true,
  "maxParallel": 3,
  "maxActive": 10,
  "refreshIntervalMs": 3600000,
  "pingIntervalMs": 120000,
  "thresholds": { "pingDegraded": 3, "pingUnhealthy": 5, "pingRemove": 7, "subscriptionFailRemove": 3 },
  "endpoints": [ { "...ProxyEndpoint..." } ],
  "subscriptions": [ { "url", "endpointCount", "failCount", "lastRefreshAt", "lastError", "status" } ],
  "subscriptionUrls": ["..."]   // 兼容字段
}
```

端点与订阅列表按 6.2 / 计数规则排序。

### 9.2 订阅相关

- `POST /proxy/import-url {url}` → `{ imported, updated, total, subscription }`
- `POST /proxy/remove-subscription {url, removeEndpoints?}` → `{ affectedEndpoints, subscriptions }`（默认不删端点）
- `POST /proxy/refresh`（无 body 刷新全部）或 `POST /proxy/refresh {url}` → `{ imported, updated, removedSubscriptions, total }`
- `POST /proxy/refresh-subscription {url}` → 单订阅刷新结果
- `POST /proxy/settings {refreshIntervalMs?, pingIntervalMs?, ...thresholds}` → `{ ok, settings }`

### 9.3 其他

- `POST /proxy/health` 返回排序后的端点，包含新字段。
- `GET /proxy/settings` → 当前设置。
- 翻译失败类型通过 `ledger.error` 前缀暴露，不新增路由。

---

## 10. UI 变更

### 10.1 代理页（proxy）（v2）

- 代理池设置默认只读展示；点击“编辑”进入编辑态；“保存”统一提交；支持取消恢复；未保存修改离开时提示。
- 代理池页增加导航（订阅/端点/设置/健康）与各区块折叠；折叠状态本地持久化。
- **订阅表**：列 URL、端点计数、失败次数、上次刷新、状态、操作（刷新/删除）。删除前确认“代理将保留，仅置无上游”。
- **全池表**：按延迟排序；列 ID、host、port、协议、状态、延迟、优先级、ping 失败次数、上游订阅、操作。
- **候选池表**：按延迟排序；显示激活状态。
- **设置面板**：刷新间隔、ping 间隔、阈值（degraded/unhealthy/remove/订阅失败移除）、maxParallel、maxActive、maxProxyRetries。
- **状态摘要**：全池数、候选数、健康数、订阅数。

### 10.2 任务/翻译页

- 失败条目展示失败类型（翻译节点报错/拒绝翻译/限流/配额）。
- 重译操作提示“将优先使用与上次不同的翻译节点”。

### 10.3 兼容

- 旧 UI 读取 `subscriptions` 为字符串数组时，新 API 提供 `subscriptionUrls` 兼容字段，过渡期保留。

---

## 11. 调度与翻译节点

调度器选翻译节点、失败换翻译节点与冷却已统一收敛到 [33-node-management.md](../design/33-node-management.md) §3；翻译节点失败类型落库口径见 33 号 §1.1/§3.3。失败分类本身仍以本文 §7 为准。

---

## 12. 迁移与兼容策略

1. DB ALTER 全部 try/catch，兼容旧库。
2. 旧 `proxy_subscriptions` 仅 url：ALTER 补齐列，默认值。
3. 旧端点 `upstream_subscription` 默认 NULL。
4. 旧 in-memory/JSON 迁移逻辑保留（proxy.json → DB）。
5. API 保留 `subscriptionUrls` 兼容字段一个版本周期。

---

## 13. 配置项（config/default.json + proxy_settings）

| 键 | 默认 | 说明 |
|---|---|---|
| `proxyRefreshIntervalMs` | 3600000 | 订阅定时刷新间隔 |
| `proxyPingIntervalMs` | 120000 | ping 间隔 |
| `pingDegradedThreshold` | 3 | 降优先级阈值 |
| `pingUnhealthyThreshold` | 5 | 不健康阈值 |
| `pingRemoveThreshold` | 7 | 兜底移除阈值 |
| `subscriptionFailRemoveThreshold` | 3 | 订阅自动移除阈值 |
| `maxProxyRetries` | 2 | 翻译节点报错换代理重试次数 |

---

## 14. 验收标准

1. 翻译节点报错时，系统使用不同代理重试；代理端点耗尽后切换翻译节点。
2. 拒绝翻译/无效结果时，系统切换到其他翻译商，不重试同翻译节点代理。
3. 重译时首选翻译节点与上次不同（有可选翻译节点时）。
4. 代理池重启后全池数据不丢失（端点/订阅/设置/统计）。
5. 删除订阅后代理端点保留，`upstreamSubscription` 置 null，订阅列表移除。
6. 刷新订阅去重，已有端点状态不被重置，计数正确。
7. 订阅连续刷新失败达到阈值后自动移除并记录日志，其端点置无上游。
8. ping 连续失败按阈值降优先级、移出候选池、标记不健康；达到移除阈值前执行兜底 ping；失败则移除端点。
9. ping 成功重置 `pingFailCount=0`、`priority=100`、`healthy=true`。
10. 全池与候选池按延迟排序展示。
11. UI 订阅表显示计数与状态；设置面板可调间隔/阈值。
12. 文档（API/代理池/调度器/Web UI）同步更新。

---

## 15. 实现顺序建议（供下游）

1. **后端**：storage 迁移 → proxy-pool 数据模型/持久化 → 订阅管理/刷新/删除 → ping 降级 → 失败分类器 → 调度 avoidNodeId → run loop 重试/切换 → API。
2. **前端**：代理页订阅表/全池排序/设置面板 → 失败类型展示。
3. **文档**：更新 12-api、33-node-management、32-proxy-pool、11-web-ui。
4. **测试**：单元（分类器、ping 降级、刷新去重、避免翻译节点）+ 集成（持久化、删除订阅）。
5. **评审/集成**：构建 + E2E。

---

## 16. 风险与开放问题

- 代理注入需要翻译节点适配器支持 proxy 字段；不支持的翻译节点忽略，可能导致“换代理重试”对部分翻译节点无效。建议优先在 google-free/mymemory 等免费翻译节点实现。
- 候选池 ping 频率与全池规模：大池时 ping 开销需控制；当前仅 ping 候选 + 补齐，可接受。
- 订阅计数为派生值，若手动修改端点 upstream，计数自动变化；需 UI 提示。
- 失败类型分类依赖启发式，可能误判；建议记录原始错误供审计。

---

<a id="design-24"></a>
# 24 · TransLedger v2：翻译节点排序、产物管理、运行日志分批、代理池 UI 与自动需重译条件改进

> 归档：原文取自 HEAD e621eca；状态见上方目录。

> 本文档是 `translate-ui-proxy-artifacts-v2` 团队任务 t1 的需求与技术方案，作为后续实现（前端/后端/文档）的唯一依据。  
> 对应团队目标：翻译节点优先级排序；重译管理仅展示两个版本；术语管理/翻译审校/重译管理隐藏已删除或删除中任务；产物管理；任务/产物默认命名；运行日志手动刷新/分批/按日/保留期；代理池查看-编辑-保存与导航折叠；自动需重译条件改进。
>
> 命名说明（2026-12-19）：页面与动作名称已按现行 Web 文案统一（翻译节点、翻译审校、重译管理、产物管理、运行日志、审计日志、代理端点、设为需重译等）。F2、F3 等行为属 v2 历史验收口径，现行状态值与重译管理展示范围以 [34-entry-state-management.md](../design/34-entry-state-management.md) 与现行实现为准。
> 现状注记（2026-12-20）：产物管理已升级为可搜索、按类型/任务/语言筛选、分页并记忆每页条数与类型偏好的工作台；保留期统一校验为 1–3650 天，到期时间按创建时间加当前保留期实时计算，列表/详情/下载和后台清理使用同一规则，共享文件仅在其他引用也被移除后才删除。现行页面行为见 [11-web-ui.md](../design/11-web-ui.md)，接口契约见 [12-api.md](../design/12-api.md)；下文 F4、§5.4、§7 等旧分页、保留期与清理表述作为 v2 历史方案保留，以现行文档和实现为准。

## 1. 目标与范围

### 1.1 目标
- 提升任务生命周期与产物可管理性：任务删除不再自动导出弹窗，改为仅提示；最终产物独立管理并可下载/删除/配置保留期。
- 提升可追溯性：运行日志手动刷新、按日期分批与筛选，默认保留 30 天可配置（现行控制台见 [10-logging-audit.md](../design/10-logging-audit.md)）。
- 提升术语/代理体验：翻译节点按优先级排序；代理池默认查看、点击进入编辑、统一保存；增加导航/折叠。
- 降低误标记：改进自动需重译判断条件，避免 York 子串、CJK 长度、候选术语与噪声重复导致的误判。

### 1.2 范围
- 后端：SQLite schema、路由、自动需重译判定、日志查询、产物清理、保留期配置。
- 前端：`web/src/main.ts` 页面/交互。
- 文档：本文件及必要交叉引用。

### 1.3 非目标
- 不实现跨任务术语提升（见 docs/08）。
- 不改变翻译节点调度算法本身，仅排序展示与默认命名。
- 不新增认证/权限模型。

---

## 2. 功能需求

### F1 · 翻译节点管理按优先级排序
本条已统一收敛到 [33-node-management.md](../design/33-node-management.md) §3/§6（翻译节点按 `priority DESC, id ASC` 排序、`priority` 可编辑，禁用的翻译节点与页面字段口径以 33 号 §6 现行实现为准）。

### F2 · 重译管理仅展示具有两个版本的词条（v2 历史口径）
- 重译管理页 (`#/retranslate`) 只展示 `entry_versions` 计数 >= 2 的 idx；不再展示仅 `retranslate=1` 但无历史版本的词条。
- API `GET /tasks/:id/retranslate-entries`（或现有等价接口）返回条件：`COUNT(entry_versions) >= 2`。
- 验收：首次翻译设为需重译但未产生第二版本的词条不出现在管理页；重译完成后产生第二版本的词条出现。

### F3 · 术语管理/翻译审校/重译管理不展示已删除或删除中的任务
- 任务列表与各管理页过滤 `status NOT IN ('pending_delete')` 且任务记录存在（未被物理删除）。
- `pending_delete` 任务在术语管理、翻译审校、重译管理中不可见；任务列表仍可见并显示状态。
- 验收：删除中的任务不出现在术语管理/翻译审校/重译管理的任务选择器与列表中。

### F4 · 产物管理页面
- 新增页面 `#/artifacts`（或 `#/products`），列出所有最终产物。
- 产物字段：id、taskId、taskName、fileName、sizeBytes、targetLang、createdAt、expiresAt、downloadUrl、deletedAt。
- 操作：下载（`GET /artifacts/:id/download`）、删除（`DELETE /artifacts/:id`）。
- 任务删除：不再自动导出弹窗，仅提示“任务已标记删除，最终产物可在产物管理页下载/删除”；产物保留至保留期。
- 产物可配置保留期，默认 7 天；到期自动清理文件与记录。
- 验收：删除任务后无浏览器下载弹窗；产物页可下载/删除；修改保留期后新产物按新值计算 expiresAt。

### F5 · 任务名与产物名默认命名
- 任务名默认：`{上传文件名}` + 序列化时间（ISO8601 去非法字符，如 `report.txt-20261207T083000`）。用户可覆盖。
- 产物名默认：`{原始文件名}.{语言后缀}`，语言后缀默认 `zh`（如 `report.txt.zh`）。用户可覆盖。
- 验收：未输入任务名时使用默认；产物默认文件名符合规则。

### F6 · 运行日志页（现行口径）
- 保留手动刷新按钮；默认不自动轮询，可显式开启「实时日志」：仅在停留本页且标签页可见时每 3 秒尾随最新匹配记录，离开或隐藏即停止。
- 默认显示当天日志，日期变更自动筛选，可切「全部日期」；按本地日期/时间展示，支持关键词、最低级别与「仅错误」筛选，超过总页数自动修正页码。
- 查询 `GET /logs?date=YYYY-MM-DD&q=&level=&limit=&offset=` 返回 `{ date, lines, total, offset, limit }`；`tail=1` 返回末尾匹配记录。旧无参数 `GET /logs` 保留行数组兼容；详见 [12-api.md](../design/12-api.md) 与 [10-logging-audit.md](../design/10-logging-audit.md)。
- 前端解析 pino JSON 行，展示本地时间（毫秒）、级别、消息、可展开字段和原文复制；普通文本回退原文；每页 20/50/100，显示本页级别计数与加载/错误/重试状态；偏好存 `localStorage('translate.logsPrefs.v1')`。
- 默认保留 30 天可配置（`logRetentionDays`），本页可设置并确认降低保留期；到期自动清理 `daemon.log` 与审计记录。写入日志级别可在本页设置并即时生效。
- 验收：点击刷新或开启实时后获取最新记录；日期、关键词、级别筛选生效；离开页面/隐藏标签页不再实时请求；超过保留期的日志被清理；旧无参数日志接口兼容。

### F7 · 代理池配置默认查看、进入编辑、统一保存
- 代理池设置默认只读展示；点击“编辑”进入编辑态；“保存”统一提交 `POST /proxy/settings`。
- 编辑态支持取消；未保存修改离开时提示。
- 验收：默认不可编辑；编辑后保存才生效；取消恢复原值。

### F8 · 代理池导航/折叠
- 代理池页增加左侧/顶部导航：订阅、代理端点、设置、健康；各区块可折叠；折叠状态本地持久化。
- 验收：导航切换区块；折叠状态刷新后保留。

### F9 · 自动需重译判断条件改进
详见第 4 节。

---

## 3. 数据结构与 Schema 变更

### 3.1 `nodes`
- 现有字段不变；查询增加 `ORDER BY priority DESC, id ASC`。
- 建议索引：`CREATE INDEX IF NOT EXISTS idx_nodes_priority ON nodes(priority DESC, id ASC);`

### 3.2 `artifacts`（新增）
```sql
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  task_name TEXT,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'final',
  target_lang TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  source_file_name TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_expires ON artifacts(expires_at);
```

### 3.3 `app_settings`（新增，或扩展现有 settings）
```sql
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```
- 键：`artifactRetentionDays`（默认 7）、`logRetentionDays`（默认 30）。
- 也可复用环境变量 `ARTIFACT_RETENTION_DAYS` / `LOG_RETENTION_DAYS` 作为默认值。

### 3.4 `tasks` 命名
- 新增可选字段 `display_name TEXT`（或复用 `profile`/`name`）；默认按 F5 生成。
- 若现有 schema 无 name 字段，前端提交 `name`，后端存储到 `tasks.name`（需迁移 `ALTER TABLE tasks ADD COLUMN name TEXT`）。

### 3.5 日志保留
- `audit_log` 增加索引 `created_at`；清理 `DELETE FROM audit_log WHERE created_at < ?`。
- `daemon.log` 按日期轮转可选；最低要求清理超过保留期的审计记录与过旧日志文件。

---

## 4. 自动需重译条件改进

### 4.1 现状（task-1796631773415 实证）
任务 `task-1796631773415` 共 25 条，自动标记 `retranslate=1` 的 idx：0、3、4、6、7、13、20。  
术语表包含全局 fixed 术语 `DeepSeek -> 深度搜索`、keep 术语 `Translate`、keep 术语 `York` 等。

根因分析：
- **idx0** `Hello world, welcome to DeepSeek Translate.` → 译文 `你好世界，欢迎使用 DeepSeek Translate。`。  
  固定术语 gate 要求 `DeepSeek -> 深度搜索` 出现在译文，但译文保留 `DeepSeek`，因此 gate 失败并设为需重译。这是**术语策略冲突**（fixed 要求替换，但实际保留）导致的误标记。
- **idx3** `Alice lives in New York, Bob lives in London.` → 译文 `爱丽丝住在纽约，鲍勃住在伦敦。`。  
  keep 术语 `York` 要求译文保留 `York`，但 `New York -> 纽约` 不含 `York`，gate 失败。这是 **York 子串误判**：`York` 作为 `New York` 的子词/组成部分被当作独立 keep 术语，导致整句被标记。
- **idx4/6/7/13/20** 均因 `DeepSeek` fixed 术语未被替换（译文保留 DeepSeek）而标记；其中 idx6 明确要求“keep term DeepSeek untranslated”，与 fixed 术语冲突，属于策略冲突而非翻译质量问题。
- 候选术语提取产生噪声：`Repeat DeepSeek`、`DeepSeek DeepSeek DeepSeek`、`DeepSeek DeepSeek ...`（10 次）等重复短语，且候选术语被当作自动需重译依据时造成噪声。

### 4.2 改进条件清单
1. **term gate 仅 fixed/keep 术语 whole-word 匹配**  
   - 使用单词边界（`\b` 或 CJK 安全边界），避免 `York` 匹配 `NewYork`/`Yorkshire` 等子串。  
   - `New York` 等多词术语优先于其子词 `York`；若长术语命中，则跳过其子术语检查（最长匹配优先）。
2. **fixed 术语 gate 仅在术语翻译策略明确要求替换时生效**  
   - 若术语同时被标记 keep 或上下文要求保留，fixed gate 不得单独触发重译。  
   - 建议 gate 仅对 `kind='fixed'` 且 `translation != term` 且未被 keep 覆盖的术语生效。
3. **QA gate 长度比例考虑 CJK**  
   - 不再使用原始字符数比例；按“音节/词元”或 CJK 归一化长度计算。  
   - 建议：CJK 字符权重 1，拉丁词按空格分词计数；比例阈值放宽为 `0.15 ~ 8`，或按语言对动态阈值。
4. **候选术语不自动设为需重译**  
   - `kind='candidate'` 术语不参与 term gate；仅 fixed/keep 参与。  
   - 候选术语仅用于展示与人工确认，不作为自动需重译条件。
5. **避免重复噪声术语**  
   - 候选提取器对重复 token 序列（同一词重复 ≥3）进行折叠或过滤；  
   - 停用词与低信息短语（如 `The API`）提高阈值；  
   - 对超长重复短语（> 6 词或重复次数异常）直接丢弃；  
   - 去重基于规范化 key（lowercase + collapse spaces）。
6. **自动标记仅首次翻译**  
   - 保持现有逻辑：重译轮次不自动标记，避免死循环。  
   - 仅当 `isRetranslation === false` 时运行 gate。
7. **gate 失败需记录原因**  
   - ledger/审计记录 `retranslate_reason`（term/qa/none），便于分析。建议新增 `retranslate_reason TEXT` 字段或写入 audit_log。

### 4.3 期望效果
- idx0、idx3、idx4、idx6、idx7、idx13、idx20 中，因术语策略冲突/子串/York 误判导致的标记应消除；仅真实 QA 失败（空译文、占位符不一致、未翻译）才标记。
- 候选术语列表不再包含 `DeepSeek DeepSeek ...` 重复噪声。

---

## 5. API 变更方案

### 5.1 翻译节点
翻译节点 API（`GET /nodes` 排序、`POST /nodes/:id` 更新字段）见 [33-node-management.md](../design/33-node-management.md) §6。

### 5.2 任务
- `POST /tasks`：body 新增 `name?`；未提供时默认 `{fileName}-{serializedTime}`。
- `DELETE /tasks/:id`：不再触发导出；返回 `{ ok, pendingDelete: true, message }`；标记 `pending_delete` 并设置 `delete_after`（现有逻辑保留）。
- `GET /tasks`：支持 `?excludePendingDelete=true` 供术语管理/翻译审校/重译管理页使用。

### 5.3 重译管理
- `GET /tasks/:id/retranslate-entries`：仅返回 `entry_versions` 计数 >= 2 的 idx；字段新增 `versionCount`。
- 支持 `?includePendingDelete=false`（默认 false）。

### 5.4 产物管理（新增）
- `GET /artifacts?taskId=&page=&pageSize=`：列表。
- `GET /artifacts/:id`：详情。
- `GET /artifacts/:id/download`：下载文件（Content-Disposition 使用 `file_name`）。
- `DELETE /artifacts/:id`：删除文件与记录。
- `POST /artifacts`：创建产物记录（内部/任务完成时调用），body `{ taskId, taskName, fileName?, sourceFileName, targetLang, filePath, sizeBytes }`；`fileName` 未提供时默认 `{sourceFileName}.{lang}`，`lang` 默认 `zh`。
- `GET /settings/artifacts` / `POST /settings/artifacts`：`{ retentionDays }`。
- `GET /settings/logs` / `POST /settings/logs`：`{ retentionDays }`。

### 5.5 运行日志
- `GET /logs?date=YYYY-MM-DD&limit=&offset=`：按日过滤；无 date 返回最近分批（按日期分组）。
- `POST /logs/refresh`：手动刷新（前端按钮调用；后端可为空操作或返回最新）。
- 清理任务：定时/启动时删除超过保留期的审计记录与日志文件。

### 5.6 代理池
- 现有 `GET/POST /proxy/settings` 保持；前端改为查看/编辑模式。
- 新增 `GET /proxy/settings/view` 可选；或前端直接用 GET 只读展示。

---

## 6. 前端变更

### 6.1 翻译节点页
翻译节点页的排序、字段展示与可编辑口径见 [33-node-management.md](../design/33-node-management.md) §6。

### 6.2 术语管理/翻译审校/重译管理
- 任务选择器过滤 `pending_delete` 与已删除任务。

### 6.3 产物管理页
- 新增路由与导航项；表格 + 下载/删除；保留期设置。

### 6.4 运行日志页
- 手动刷新按钮；日期选择器；按日期分组折叠；保留期设置。

### 6.5 代理池页
- 默认只读；编辑/保存/取消；导航与折叠；折叠状态 localStorage。

### 6.6 任务创建
- 任务名输入可选；默认按 F5；显示默认值占位。

---

## 7. 清理与保留期

- 产物清理：定时（每 5 分钟）删除 `expires_at <= now` 的产物文件与记录；启动时执行一次。
- 日志清理：定时（每天）删除超过 `logRetentionDays` 的审计记录；可选轮转 `daemon.log`。
- 任务删除仍走 `pending_delete` → `delete_after` → 物理删除；但产物保留至保留期。

---

## 8. 迁移与兼容

- 所有 schema 变更使用 `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ... ADD COLUMN` try/catch，兼容旧库。
- 旧产物（`data/output/*.json`）在首次启动时可扫描导入 `artifacts` 表（可选）。
- 默认值：保留期 7 天、日志 30 天。

---

## 9. 验收条件（汇总）

| # | 验收 |
|---|---|
| 1 | 翻译节点列表按 priority 降序 |
| 2 | 重译管理仅显示 >=2 版本词条 |
| 3 | 术语管理/翻译审校/重译管理不显示 pending_delete 任务 |
| 4 | 产物页可下载/删除；任务删除无自动导出弹窗 |
| 5 | 产物保留期默认 7 天可配置 |
| 6 | 任务名默认文件名+序列化时间；产物名默认原名+zh |
| 7 | 运行日志手动刷新、按日查询、默认保留 30 天可配置 |
| 8 | 代理池默认查看、编辑保存、导航折叠 |
| 9 | 自动需重译误标记显著减少；idx0/idx3 根因 documented |
| 10 | API/数据结构文档完整 |

---

## 10. 实现优先级建议

1. Schema + API（artifacts/settings/logs）  
2. 自动需重译条件改进（term-service/qa-gate/candidate-extractor）  
3. 前端页面（产物管理、运行日志、代理池、翻译节点排序）  
4. 清理任务与保留期  
5. 文档与测试

---

<a id="design-25"></a>
# 25 UI placement status v3

> 归档：原文取自 HEAD e621eca；状态见上方目录。

> 历史放置方案（v3）。现行代理页已是统一设置区，见 [32 · 代理池](../design/32-proxy-pool.md) §6；本文的自动刷新/间隔放置与禁用规则不再代表现状。

## 1. 目标
1. 日志保留期设置移至运行日志页。
2. 代理开关单独配置。
3. 刷新全部订阅按钮移至订阅链接池旁。
4. 健康检查移至备选池旁并基于备选池延迟、不足时从全池补充。
5. 自动刷新/间隔明确归属订阅链接池并说明。
6. 上游订阅改用生成ID匹配。
7. 翻译审校状态统一为全局状态集。

## 2. UI 放置
日志保留期配置区移至运行日志页。代理开关单独成行。刷新全部订阅按钮移至订阅链接池区块。自动刷新与间隔移至订阅链接池区块。健康检查按钮移至备选池区块。翻译审校状态过滤下拉改为全局状态集。

## 3. 健康检查
trimActive裁剪。Ping active端点。Refill从inactive全池补充。基于备选池延迟。

## 4. 上游订阅ID匹配
ProxySubscription新增id。upstreamSubscription存ID。addSubscriptionFn生成ID。removeSubscriptionFn按ID匹配。DB迁移增加id列。

## 5. 全局状态集
未翻译/翻译完成/需重译/待选择/无需翻译/保留原文/翻译失败。判定优先级：failed>retranslated>retranslate>done>untranslated。失败记录：failed布尔+error字符串。

## 6. API变更
web/index.html UI迁移。proxy-pool.ts订阅ID。storage.ts DB迁移。routes.ts ledger状态字段。web/src/state.ts 状态映射。

## 7. 验收条件
1. 日志保留期设置位于运行日志页。
2. 代理启用开关单独成行。
3. 刷新全部订阅按钮位于订阅链接池区块旁。
4. 健康检查按钮位于备选池区块旁。
5. 自动刷新/间隔位于订阅链接池区块。
6. 上游订阅使用生成ID匹配。
7. 翻译审校状态使用全局状态集。
8. tsc通过；node check通过。

## 8. 实施优先级
1. 后端：订阅ID生成与匹配。
2. 前端：UI放置调整。
3. 前端：翻译审校状态统一。
4. 文档同步。
5. 类型检查与测试验证。

---

<a id="design-27"></a>
# 27 批合并分隔符（####）与 \# 发送适配调研（Round 6 · t3）

> 归档：原文取自 HEAD e621eca；状态见上方目录。

基线：`a9b9c4a` + 本文探针（2026-12-12 实测）。结论先行，供下游实现任务直接采用：

1. **批合并分隔符改用独占一行的 `####`**（`\n####\n` 连接、按行切分），替代现行纯 `\n` 连接+按行数校验。Bing 翻译节点下现行方案必然失败（回包无换行→逐条回退），`####` 在 gtx 与 Bing 上均原样存活、计数可靠。
2. **`\#` 不可直传翻译节点**：三家探针里 `\#` 均被吞（gtx 日文丢弃、英文只剩裸 `#` 污染；Bing 全丢）。发送适配：入站把字面 `\#` 转真实换行 `\n` 再发；收方仅当原条目含 `\#` 时把结果中的 `\n` 转回 `\#`。符号占位符（`␊`、`⟦NL⟧`）两家均丢弃，不可用。
3. **google-free 响应 schema 现行必然解析失败**（实测段元素含 number 与数组，违反 `z.union([z.string(), z.null()])`），与现网 DB `last_failure_type='invalid_result'` 互证；下游修 schema 时放宽内层元素类型即可（提取只用 seg[0]）。
4. 含 `####` 字面量的条目**禁止参与批合并**（同批逐条兜底）；切分后段数 ≠ 条目数时保留现行逐条回退。
5. google-internal 探针全空（直连环境），不可作为验证依据，见 §5。

## 1. 现状（a9b9c4a 代码）

### 1.1 批合并现状

[src/application/translation/run-translation.ts:154](../../src/application/translation/run-translation.ts)：
`combinedText = batch.map(b => b.text).join('\n')`；Bing/gtx 等 `node.batch=1` 翻译节点在
[run-translation.ts:180](../../src/application/translation/run-translation.ts) 一次发送整批，
[run-translation.ts:181](../../src/application/translation/run-translation.ts) 以 `split('\n')` 按行切，
段数与条目数不一致时在 [run-translation.ts:185](../../src/application/translation/run-translation.ts)
打 warn 并逐条重发（188 行）。非 batch 翻译节点在 201–206 行本就逐条发送。

批的构成在 `claimBatch`（[run-translation.ts:347](../../src/application/translation/run-translation.ts)）：
按 queue pending 顺序、字符预算 `maxChars*0.8`（129 行 `TARGET_RATIO`，380 行）、条数硬上限 **20**（391 行；
本轮目标改为默认 cap 30，由下游实现任务改）。现网 DB 启用且 batch=1 的翻译节点：`google-free`
（max_chars=2500）、`bing`（5000）、`google-internal`（4000）。

### 1.2 \# 现状

[src/application/format/rvpacker-txt.ts:10](../../src/application/format/rvpacker-txt.ts) 约定：`\#` 是 rvpacker
行内的字面换行转义标记，存储层不转真实换行；渲染时译文真实换行写回 `\#`（101–121 行的
`sanitizeTargetForLine`/render）。即词条 `source` 天然可能含字面 `\#`，任务（JSON/TXT 其他格式）则可能含真实 `\n`。
现行发送路径（154/180/188/202 行）对两者不做任何转换，`\#` 原样进 MT 请求——这正是要修的点。
现网 ledger 中 source 含 `\#` 的行数为 0（只读统计），但 rvpacker 导入文件必然产生此类条目，不能以现网分布豁免。

## 2. 探针方法

2026-12-12，直连（无代理）等价复刻各适配器请求（gtx URL 与 google-node.ts:24 相同；Bing 先抓 cn.bing.com/translator
配置再 ttranslatev3，与 bing-node.ts 相同；google-internal payload 与 google-internal-node.ts:29 相同），
`sl=auto, tl=zh-CN`，请求间隔约 0.6s，共约 25 次请求，无 429。样本为日→中、英文→中短句（游戏文本风格）。
探针脚本为临时文件（`tmp_probe_http*.py`，不提交），原始 IN/OUT 见 §3 表格摘录；下游复验可按本文样本重跑。

## 3. 实测结果

### 3.1 \# 存活（单条发送，原文含字面 `\#`）

| 翻译节点 | 输入 | 输出 | 结论 |
| --- | --- | --- | --- |
| gtx（日） | `勇者は扉を開けて、\#中へ入っていく。` | `英雄打开门走了进去。` | `\#` 全丢 |
| gtx（英） | `The hero opens the door\#and steps inside.` | `英雄打开门#并走了进去。` | 反斜杠丢、裸 `#` 残留→污染 |
| Bing（日） | 同上（日） | `勇者开门，走了进去。` | 全丢 |
| Bing（英） | 同上（英） | `英雄打开门并走了进去。` | 全丢 |

真实换行作对照（gtx 日）：输入内嵌 `\n` → 输出保留 `\n`（`英雄打开门，\n进去吧。`）；Bing 则合并丢失（见 §3.3）。

### 3.2 #### 存活（3 条批合并）

| 翻译节点 | 连接方式 | 输出要点 | 段切分 |
| --- | --- | --- | --- |
| gtx | `\n`（现行） | 3 行完整保留 | 以 `\n` 切＝3 ✔ |
| gtx | `\n####\n` | `####` 独占两行原样保留，计数 2 | 按 `####` 行切＝3 ✔ |
| gtx | 内联 `####`（无空格） | 计数 2，但回包在 `####` 两侧插入空格 | 可切但需容忍空格 |
| gtx | 内联 ` #### `（两侧空格） | 中间段英文未译（`The villagers saw him off.`） | **禁用此形态** |
| Bing | `\n`（现行） | 三句粘成一段，换行=0 | 切分=1 ≠3 → 必然逐条回退 ✘ |
| Bing | `\n####\n` | `####` 独占两行原样保留，计数 2 | 切分=3 ✔ |

结论：独占一行 `####` 是两家共同的可靠形态；内联形态 gtx 会插空格、且两侧空格形态触发漏译，均不采用。

### 3.3 压力与边界（gtx）

- 12 条无句末标点短句：`\n` 连接 12/12 行界保留；`\n####\n` 连接 11/11 分隔保留。gtx 下两方案均可，但 Bing 已证明 `\n` 方案具翻译节点依赖性。
- 条目内真实换行 + `\n####\n` 批连：内嵌换行与批界并存无混淆（按 `####` 行切分后内嵌 `\n` 仍在段内）。
- 英文 3 条批 `/\n####\n/`：完美存活。
- **假边界**：条目自身含独占一行的 `####`（`番号は\n####\nです…`）→ 回包原样保留该假界，切分多出一段 → 必须靠段数校验触发逐条回退。另条目内联含 `####`（`部屋番号は####号室です`）时 gtx 输出 `房间号是####。`，`####` 后的 `号室です` 被吞——**含 `####` 的条目连内联形态都不可进批**（§4 预检）。

### 3.4 \# 发送适配的候选验证

| 发送形态 | gtx | Bing |
| --- | --- | --- |
| 字面 `\#` | 丢 / 残裸 `#` | 全丢 |
| 真实 `\n` | ✔ 保留 | 合并丢失（退化为无换行连续文本，不污染） |
| `␊`（U+240A） | 全丢 | 全丢 |
| `⟦NL⟧` | 全丢 | 全丢 |

真实 `\n` 是唯一在任一翻译节点存活的形态，故定为发送适配（§4）：Bing 下至多损失行界信息（源码侧 `\#` 仅是排版换行，文本不丢），
远优于字面保留时英文残留裸 `#` 的污染。

## 4. 给下游实现任务的规格

### 4.1 发送侧（run-translation.ts，processOne 内，批发与逐条路径共用）

在取到条目文本后、拼批/单发前统一做一次发送预处理（建议落在 `claimBatch` 或 `processOne` 入口，不要放进各翻译节点适配器——适配器无「原条目是否含 \#」的上下文，收方还原需要它）：

```
sendText(entry) = entry.text.replace(/\\#/g, '\n')   // 字面 \# → 真实换行
hasHashEscape(entry) = /\\#/.test(entry.text)        // 记住需要还原的 idx 集
```

### 4.2 批准合并与切分

```
combined = batch.map(sendText).join('\n####\n')
parts = result.split(/\r?\n####\r?\n/)                // 只按独占行 #### 切; 段不做 trim(保持现行 181-183 行为)
parts.length === batch.length ? 采纳 : 逐条回退(现行 187-191)
```

预检（拼批前）：批内任一条目 `text.includes('####')` → 整批改走逐条路径（不拼 `####`），因为：
(a) 独占行形态会造假边界致段数错位；(b) 内联形态在 gtx 会吞 `####` 之后的内容（§3.3）。这类条目占比预计极低，逐条成本可接受。

字符预算：每边界额外 6 字符（`\n####\n`），在 `maxChars*0.8` 预算中可忽略，但 `claimBatch` 计字符时应按发送后文本计（含分隔符），实现时顺手对齐。本轮默认 cap 20→30 的改动同在 claimBatch，下游一并完成；§3.3 的 12 条压力结果支持 30 条量级（配合段数校验+逐条回退兜底，不把探针结论外推为无校验直采）。

### 4.3 收方还原

对每个采纳段：若该条目 `hasHashEscape`，把段内真实换行 `\r\n|\n|\r` → `\#`（复用 rvpacker-txt.ts:101 的 `sanitizeTargetForLine` 语义，但仅对标记过的条目）；未标记条目按现行原样存（真实换行保留）。还原必须在 QA 门禁（260–264 行结构/语义检查）与术语门禁之前完成，使门禁看到的是存储形态文本——注：QA 现无针对 `\#`/换行的特殊规则，转换前后仅换行标记差异，不改变门禁结论。

### 4.4 与冷却/限流的关系（记录，不在本任务验证范围）

批合并把 N 条请求压成 1 条，段数校验失败时的逐条回退会放大请求数；这正是默认 cap 与 proxy+node 对冷却 60s 的调节对象（队 goal 的另一实现任务）。探针约 25 次顺序请求（间隔 0.6s、直连无代理）未见 429，对 60s 数值不构成验证也不构成反证，仅记录。

## 5. 附带发现（供 google-free 适配修复任务）

### 5.1 google-free schema 与实测响应不匹配（现行必然失败）

[api-schemas.ts:119](../../src/domain/translation/api-schemas.ts) 定义内层段元素为 `z.union([z.string(), z.null()])`；
实测 gtx 每段含 `int`（下标 4，如 `null,null,3`）与数组（下标 7、8 为控制信息数组）。`zod.parse` 在
[google-node.ts:28](../../src/infrastructure/nodes/free/google-node.ts) 抛错 → catch 返回 `{ok:false,error}` →
[failure-classifier.ts:56](../../src/application/translation/failure-classifier.ts) 判 `invalid_result`。
现网 DB `nodes.google-free.last_failure_type='invalid_result'` 与此链完全吻合（只读快照：failure_count=0 为最近归零后状态，但 last_failure_type 残留该值）。
修复方向：内层改 `z.array(z.unknown())` 或 `z.union([z.string(),z.number(),z.null()]).or(z.array(...))`，
提取逻辑（30 行仅用 seg[0] 字符串）不变；不建议放松到 `z.any()` 整包 passthrough 裸奔，至少保留「顶层数组」结构约束。

### 5.2 google-internal 直连全空

按适配器 payload 直连 `translate-pa.googleapis.com/v1/translateHtml` 三组样本（单条/两批形态）回包提取文本均为空；
现网 DB 该翻译节点 `last_failure_type='node_error'`、类内默认关闭（google-internal-node.ts:14）但 DB enabled=1。
探针环境为直连无代理，守护进程路径经 `proxyFetch`，故仅结论「该接口在直连下不可用」；下游不得以它验证 `####`，其存活与否待代理路径复验。

### 5.3 Bing 现行批合并实际从不生效

翻译节点 `bing.batch=1`（DB），但 §3.2 实测回包换行必丢 → `parts.length` 恒不等于批长 → 恒走逐条回退。换言之现网 Bing 的批合并是纸面优化、实际逐条计费流量；`####` 改造后 Bing 才真正获得批合并收益。这是本轮改造最实在的收益点。

## 6. 验收要点（给下游实现任务）

1. 单元：`join/split` 往返（含条目内换行、含 `\#` 条目还原、含 `####` 条目被预检剔除出批、段数不符触发逐条）。
2. 集成：mock 适配器回包 `\n####\n` 形态与 Bing 式无换行形态各一例；`src` 内不得再有 `join('\n')` 拼批与按 `\n` 切批的代码；`\#` 发送转换只在 §4.1 的一处。
3. schema：用实测形态的段样本（含 int/数组元素）喂 `GoogleFreeTranslateResponseSchema.parse` 应通过且提取文本正确。
4. `claimBatch` 默认 cap ＝30、字符预算按发送后文本（含分隔符）计。

---

<a id="design-28-term"></a>
# 28 术语占位符存活探针（三家翻译实测）

> 归档：原文取自 HEAD e621eca；状态见上方目录。

基线：当前工作区代码 + 本文探针（2026-12-14，直连无代理，复刻 doc27 方法）。
背景：术语翻译逻辑拟变更为「发送前用占位符替换 keep/fixed 术语，翻译节点译完还原」，
占位符形态须实测存活后经确认再实施（占位符常开、无配置开关；还原严格计数）。
现行参照：批分隔 `####` 与 `\#` 适配见 [27](design-history-archive.md#design-27)；
标签保护 `⟦n⟧` 见 `src/application/translation/send-text.ts`。

结论先行：

1. **推荐形态 `⟦T{n}⟧`**（U+27E6 + `T` + 数字 + U+27E7）：三家 15/15 原样存活、计数全对；
   且与标签保护的 `⟦n⟧` 命名空间隔离（[restoreTags](../../src/application/translation/send-text.ts)
   的正则只匹配纯数字，碰不到 `⟦T0⟧`），不与 `TAG_PATTERN` 冲突。
2. `⟦n⟧` 本身亦 15/15，但与标签保护同命名空间不可直接复用；`{n}`、`<ph{n}>`、`ZTERM{n}Z` 亦全存活，
   `<ph{n}>` 与标签正则冲突、风险更高，不选；`【n】` 在两家 Google 的日文样本被改成半角 `[n]`，**淘汰**。
3. 探针通过 ≠ 运行时保证：样本量每形态 15 次，还原仍须严格计数校验硬失败（缺失/重复即拒绝结算），
   与现行段数校验、tag-sequence 检出同构兜底。

## 1. 方法

按现网三家适配器等价复刻请求（直连，间隔 0.6s，`sl=auto, tl=zh-CN`）：

- **google-free（gtx）**：`translate_a/single?client=gtx`（[google-node.ts](../../src/infrastructure/nodes/free/google-node.ts)）；
- **google-internal**：`translate-pa.googleapis.com/v1/translateHtml` + `X-Goog-API-Key`
  （[google-internal-node.ts](../../src/infrastructure/nodes/free/google-internal-node.ts)）——
  与 doc27 §5.2「直连全空」不同，本轮直连可用并正常返回（环境差异，仅记事实）；
- **bing**：抓 `cn.bing.com/translator` 配置后 `ttranslatev3`（[bing-node.ts](../../src/infrastructure/nodes/free/bing-node.ts)）；
  探针首轮误用 `fromLang=auto` 致 400 全空，修正为适配器的 `auto-detect` 后单测与全量复跑均正常。

候选形态 6 种 × 样本 5 个 × 三家 = 90 次有效请求（gtx 一次 HTTP 500 传输错误计 error 重试外）。

样本（`{0}`/`{1}` 为占位符槽，EN4 中同号出现两次以验计数）：

| 样本 | 模板 |
|---|---|
| EN1_single | `The hero {0} opens the ancient door.` |
| EN2_two | `{0} and {1} stood at the gate together.` |
| EN3_swap | `{1} said that {0} would return at dawn.` |
| EN4_repeat | `{0} saw {1} in the mirror, and {0} smiled.`（期望 ph0×2、ph1×1） |
| JA1_single | `勇者は{0}の阕を開けた。`（注：样本汉字有笔误，占位符计数结论不受影响） |

判定：回包中每个期望占位符原样出现的次数与期望完全一致为 exact；缺失/多余/改形为 partial；
空回包为 empty；传输异常为 error。

## 2. 候选形态

| 代号 | 形态 | 示例 |
|---|---|---|
| A | `⟦n⟧` | `⟦0⟧` |
| B | `⟦Tn⟧` | `⟦T0⟧` |
| C | `{n}` | `{0}` |
| D | `<phn>` | `<ph0>` |
| E | `【n】` | `【0】` |
| F | `ZTERM{n}Z` | `ZTERM0Z` |

## 3. 实测结果（exact/总数）

| 翻译节点 | A `⟦n⟧` | B `⟦Tn⟧` | C `{n}` | D `<phn>` | E `【n】` | F `ZTERM{n}Z` |
|---|---|---|---|---|---|---|
| gtx | 5/5 | 5/5 | 4/5¹ | 5/5 | 4/5² | 5/5 |
| google-internal | 5/5 | 5/5 | 5/5 | 5/5 | 4/5² | 5/5 |
| bing | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| **合计** | **15/15** | **15/15** | 14/15 | 15/15 | 13/15 | 15/15 |

注¹：gtx 的 EN4 一次 HTTP 500（传输错误，非占位符丢失），无 partial。
注²：E 在两家 Google 的 JA1 均被改形为半角 `[0]`（回包 `英雄打开了[0]祭坛。` 等），计数不符，淘汰。

存活示例（Bing，A 形态）：`英雄⟦0⟧打开了古老的门。`、`⟦0⟧ 和 ⟦1⟧ 一起站在门口。`、
`⟦1⟧ 说 ⟦0⟧ 会在黎明时返回。`——双占位符、语序调换、重复同号（EN4）三家均按期望计数还原。

## 4. 选型理由（推荐 B `⟦T{n}⟧`）

- 存活数据与 A/D/F 并列最佳（15/15），且三家（含两个 Google）一致；
- **命名空间隔离**：标签保护 `⟦n⟧` 与术语占位符同号段会互相误还原；`⟦T{n}⟧` 的字母前缀
  使 `restoreTags` 的 `/⟦(\d+)⟧/` 天然不匹配，还原顺序约束最小；
- 不进入 `TAG_PATTERN`（`<...>`）匹配范围，无标签误吃风险（D 的硬伤）；
- 不含 `\n` 与 `####` 子串，与批分隔、`#` 转义链路无冲突；
- 数字部分便于同条目独立编号 + 严格计数校验（用户定调：严格计数、常开无开关）。

## 5. 局限与运行时要求

- 每形态仅 15 次样本，15/15 只说明高存活、不证明零失败率；运行时必须保留严格计数硬校验：
  校验前仅对期望 token 归一化引擎常见改形（引号/括号包裹、半剥括号如 `“T0”`、`⟦T1♪`、`T0⟧`）；完全裸 `T0` 仍判失败；
  占位符缺失/重复/多余 → 本条不结算，走既有换翻译节点重试链，失败项名 `term-placeholder`；
  校验失败的候选不写入 `entry_versions`，并在 warn 日志记录 `missing`/`duplicate`/`unexpected`
  明细、涉及的占位符字符串与翻译节点；翻译节点统计累计 checks/passed/failed/reasons/strings。
- 本轮为直连单发；批合并下占位符随条目进 `####` 拼批，拼接形态与 doc27 已证可靠链路同构，
  实施时以集成测覆盖批内还原。
- google-internal 直连可用性与 doc27 结论不同（本轮环境），不作为长期保证依据。

## 6. 待确认

形态选定（推荐 `⟦T{n}⟧`）经确认后，再实施占位符替换；状态收敛与联动重置按设计方案既定规则
（存量 candidate→keep 临时脚本迁移、翻译完成条目一并重置、完全未变才不动）另行实施，不与本探针混提。

## 7. 第二轮扩充探针（2026-12-14，864 次）

按用户要求扩大样本：语种互译、文本长度×复杂度、每类足量样本，并新增三家族的嵌套变体
（深度 2 = 双层、深度 4 = 四层，如 `⟦⟦n⟧⟧`、`⟦⟦⟦⟦n⟧⟧⟧⟧`，`⟦Tn⟧` 与 `【n】` 类推），计 9 形态。

方法：复刻三家适配器直连（gin 载荷按 [google-internal-node.ts](../../src/infrastructure/nodes/free/google-internal-node.ts)
的 `[[[text], sl, tl], 'wt_lib']` 形态；Bing 用 `auto-detect` 并定时刷新配置）。

- 语对 8 个：en→zh、ja→zh、ko→zh、es→zh、zh→en、zh→ja、en→ja、ja→en；
- 模板每源语言 4 个（en/ja/zh/es/ko 共 20 个）：短简单（单槽短句）、短复杂（多槽+语序调换+同号重复）、
  长简单（单槽两三句）、长复杂（三槽+重复+引号标点邻接），每模板槽位数按出现次数计期望；
- 计数：每（翻译节点×形态）32 次 = 8 语对 × 4 模板；每形态 96 次；每语对 108 次；共 864 次；
- 判定：exact（各槽计数全对）、exact-norm（仅空格差异）、layerlost（内层形态在、外层被吞）、
  partial、empty、error。结果分布：exact 682、exact-norm 5、layerlost 26、partial 146、error 5（传输类）。

形态总存活（exact+exact-norm / 96）：

| 形态 | gtx | gin | bing | 合计 |
|---|---|---|---|---|
| A1 `⟦n⟧` | 31/32 | 28/32 | 28/32 | 87/96 (91%) |
| A2 `⟦⟦n⟧⟧` | 32/32 | 30/32 | 31/32 | **93/96 (97%)** |
| A4 四层 | 29/32 | 26/32 | 30/32 | 85/96 (89%) |
| B1 `⟦Tn⟧` | 32/32 | 28/32 | 32/32 | 92/96 (96%) |
| B2 `⟦⟦Tn⟧⟧` | 32/32 | 26/32 | 32/32 | 90/96 (94%) |
| B4 四层 | 32/32 | 26/32 | 29/32 | 87/96 (91%) |
| E1 `【n】` | 16/32 | 14/32 | 25/32 | 55/96 (57%) |
| E2 `【【n】】` | 14/32 | 13/32 | 29/32 | 56/96 (58%) |
| E4 四层 | 4/32 | 9/32 | 29/32 | 42/96 (44%) |

维度边际（全格式混合，仅供定位）：语对 en→ja 98% 最好，zh→ja 66%、zh→en 69%、ja→zh 73% 最差；
长度短 82% vs 长 77%、复杂度简单 82% vs 复杂 77%，均为次要因素；翻译节点差异最大
（bing 92%、gtx 77%、gin 69%）。A/B 家族内长度/复杂度影响同样温和（B1 短+简单 48/48 与 48/48 满格）。

失败模式（实测样本）：

- gin 把 `⟦⟧` 当标记剥掉只留 `T0`（B 家族 ja→zh 长复杂：`"T0" whispered…`），或把占位符整条吞掉
  （ko→zh 短样本回包无槽位）；strict 计数下均判失败、走换翻译节点重试，不静默放行。
- gtx 把 `【】` 转半角 `[]`（ja→zh），E4 被吞一层（layerlost 集中 E4：gtx 12、gin 5）。
- 嵌套加深不升反降：A4/B4/E4 全低于各自一层版；layerlost 共 26 例几乎全在四层形态。
- 传输错误 5 例（HTTP 500/502、SSL EOF），非形态丢失。

修订结论：

1. **维持推荐 B1 `⟦T{n}⟧`**：96% 且两家 32/32，命名空间隔离不变（A2 的 97% 与 B1 在噪声内，
   且 A2 内层 `⟦n⟧` 与标签保护同号段不可复用；B2 嵌套未带来可测收益）。
2. E 家族三深度全灭于两家 Google（44–58%），**正式排除**，不进候选。
3. 运行时失败率按翻译节点计：bing 约 0%、gtx 约 3%、gin 约 12%（B1）；跨翻译节点重试链兜底后
   条目级失败显著低于单次率，严格计数硬校验保持。
4. B1 `⟦T{n}⟧` 详细分布（96 次复跑核验，与上表聚合数一致）：bing 32/32、gtx 32/32、gin 28/32；
   模板 ss/sc/ls 各 24/24、仅长复杂 lc 20/24（短 48/48、简单 48/48 满格）；
   语对 en→zh、es→zh、ko→zh、zh→en 各 12/12，含 ja 的四个语对各 11/12。
   4 个失败格全是 gin × lc（ja→zh、zh→ja、en→ja、ja→en）：gin 剥掉 `⟦⟧` 只留裸 `T0`
   （bare 计数与期望完全一致、位置正确），同一文本 gtx/bing 本轮全过——严格计数判失败后换翻译节点即恢复。
5. 双括号变体 `⟦T{{n}}⟧` 同矩阵复测（96 次）：91/96 exact（bing 30/32、gtx 31/32 含 1 次 HTTP500、
   gin 30/32），与 B1 的 92/96 无统计差异；失败重新分布到 bing（zh→ja 长简单剥外层括号留 `T{{1}}`、
   ko→zh 长复杂丢一个槽位）和 gin 的不对称剥离（只剥左 `⟦` 留 `T{{0}}⟧`）。双花括号无收益，
   维持 B1 单花括号 `⟦T{n}⟧`。

---

<a id="design-36"></a>
# 36 · 大任务删除/导出卡顿修复建议方案（骨架回填二次方）

> 归档：原文取自 HEAD e621eca；状态见上方目录。

> 状态：**建议方案，待确认后实施**（2026-12-15 排查结论）
> 触发事件：pm2 守护进程在删除大任务 `ManualTransFile-261215.012048`（19 万行级）时事件循环阻塞约 24 分钟，CPU 满转、无日志无写库，人工重启后恢复。

## 1. 问题与证据

- 停摆窗口：17:11:04 起日志与 WAL 冻结、`/health` 超时、CPU 约 150% 空转、内存缓慢回落；17:34:46 重启恢复。
- 停摆前系统健康（`/tasks` 约 90ms），停摆后 DB 中该任务无 `pending_delete` 标记、无导出产物记录 —— 删除请求死在「导出后标记删除」流程的导出阶段，未完成。
- 离线复现：用真实骨架文件（`data/tasks/ManualTransFile-261215.012048.json`，81,730 元素、约 12.9MB 文本）直接调用 `renderJsonSkeletonText`，20 秒未完成。缩放实测：1k 元素 168ms → 2k 545ms → 4k 2026ms → 8k 7420ms（翻倍约 ×3.7），外推全量约 13–25 分钟，与停摆时长吻合。

## 2. 根因定位

删除带译文任务走默认分支（`src/presentation/http/routes/tasks-routes.ts:445-486`）：整表读行 → 逐行解析版本目标（每行最多 2 次同步查询）→ 骨架存在时走 `renderJsonSkeletonText` 回填 → 写导出文件后才标记待删。其中回填的收尾函数 `applyJsonEdits`（`src/application/format/zip.ts:408-413`）对每一处编辑都做**整串切片重拼**：

```ts
for (const e of sorted) out = out.slice(0, e.start) + e.text + out.slice(e.end);
```

复杂度 O(编辑数 × 文本长度)。该任务 81,730 个元素全需插入编辑，总拷贝量达数百 GB，并伴随巨量中间字符串分配，事件循环被长时间占满。同一函数也被 ZIP 导出（`renderZipFiles`）共用，大文件导出同样受影响；现行测试未覆盖大骨架规模，故未被发现。

## 3. 修复方案

### P0-1 `applyJsonEdits` 改单遍拼接（根因修复）

按 `start` 升序排序后用游标一次拼接：依次切出编辑间文本段与替换文本，`join` 输出，复杂度 O(文本长度 + 编辑数)。81,730 编辑预计从数十分钟降至百毫秒级。

- 语义保持：解析器产生的编辑互不重叠，在此前提下与原倒序替换输出逐字节一致；对重叠编辑新实现跳过后序编辑（解析器实际不产生重叠，测试固化该行为）。
- 落点：`src/application/format/zip.ts` 的 `applyJsonEdits` 一处，删除与 ZIP 导出全路径受益。

### P0-2 删除导出批量解析版本目标

`resolveTargetDel` 现为逐行同步查询（每行 `getSelectedVersionTarget` + `getLatestVersionTarget`，约 19 万次）。改为复用已有的 `listEntryVersionsByTaskIdxs` 分批（500/批）预载，内存构建 `idx -> {selected, latest}` 映射，主循环零逐行查询。两条分支（骨架 `dt` 构建与 `buildExportMap` 映射）共用同一 helper。落点：`src/presentation/http/routes/tasks-routes.ts`（+ `versions.ts` 必要时补薄封装）。

### P0-3 回归测试

- 格式层：大骨架渲染等价性 + 性能回归（81,730 元素量级骨架渲染 < 2s 且输出可被 `JSON.parse` 且与输入逐元素等价）；
- 删除路径集成测试：中型任务（数千行、含版本数据）删除后导出内容正确、`pending_delete` 标记落库。

### P1 长同步操作分片让步（防同类再现）

确立规则：单次同步块目标 ≤250ms，超出拆分并 `setImmediate` 让步。候选落点按收益排序：删除导出循环（每 5000 行让步）、导入写账本分块（现已有分块，17:04 曾出现 5.3s 漂移，可再细化块大小/让步频率）、ZIP 打包渲染（需改异步调用面，评估后定）。全量校验已默认分片让步，不重复。

### P2 观测与运维（可选）

- 删除/导出完成日志补结构化字段（行数、骨架字节、耗时）：现行慢请求 >1s 已自动记 info，补字段便于定位同类问题；
- 前端删除大任务确认文案提示导出耗时（低优先）；
- 数据目录整库备份清理（约 1.16GB，与本次解耦的运维项）。

### 明确不做

- 不改删除语义与时序（仍先导出、后标记待删，清理任务再硬删）；
- 不引入 worker 线程渲染（线性算法已覆盖收益，成本不划算）；
- 不动 pm2 静态配置与 HTTP 契约；无 DB 迁移、无新依赖。

## 4. 改动面与成本

| 文件 | 改动 |
|---|---|
| `src/application/format/zip.ts` | `applyJsonEdits` 单遍拼接，约 15 行 |
| `src/presentation/http/routes/tasks-routes.ts` | 批量版本解析 helper，约 40 行 |
| `src/infrastructure/storage/repositories/versions.ts` | 可能仅补薄封装，约 20 行 |
| 测试（format/删除集成） | 新增约 150 行 |

## 5. 验证计划

1. 三套 `tsc`、eslint 改动文件；
2. 定向测试：format/zip 导出、删除路径、台账导出相关用例；
3. 新增性能回归：真实量级骨架（81,730 元素）渲染 <2s 且输出等价；
4. 全量测试 + `build:web`；
5. 离线复测：对现有大骨架文件直接计时确认（修复后秒内完成），重启后由用户在界面冒烟删除一次大任务。

## 6. 实施顺序

1. P0-1 + P0-2 + P0-3 一批落地并验证；
2. 重启 pm2 后冒烟删除大任务，确认耗时与导出正确性；
3. P1 分片让步按清单下一批（删除导出让步优先，ZIP 渲染异步化单独评估）。

## 7. 风险与取舍

- 输出格式是保形契约（键序/转义/缩进不变）：靠现有格式测试与新增等价性断言兜底，单遍拼接不改变编辑内容与顺序语义。
- 同步导出改分片让步（P1）会拉长请求占用时间但保持事件循环可响应；不改为后台任务，避免改变删除语义与失败处置。
- 修复前临时规避：不要在界面删除该大任务；确需删除可先停进程用 SQL 标记 `pending_delete` 交由清理任务分步删除。
