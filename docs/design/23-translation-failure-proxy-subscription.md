# 23 · 翻译失败处理与代理池/订阅链接增强设计

> 本文是需求 t1 的设计产物，供后端/前端/文档/测试/评审/集成阶段使用。所有新增/变更均以本设计为准；与旧文档冲突处以本设计为准。

## 1. 目标与范围

### 1.1 目标

1. **翻译失败分类处理**
   - 节点报错（网络/超时/5xx/空响应）→ 换代理重试；
   - 拒绝翻译/无效结果 → 自动切换其他翻译商（节点）；
   - 重译时优先选择与上次不同的节点。
2. **代理池全池持久化缓存**：所有端点、订阅、设置、统计重启不丢失，写穿缓存。
3. **代理池与订阅链接关系增强**：订阅计数、定时/手动刷新、失败自动移除+日志、删除订阅不删代理仅置无上游、刷新去重保留状态、多次 ping 失败降优先级+移除前兜底 ping、ping 成功重置统计、按延迟排序。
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
| 翻译失败 | 重试同节点 3 次 | 需分类：换代理 vs 切换节点 |
| 重译选节点 | 无避免上次 | 需排除上次节点 |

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

- `TranslateRequest` 扩展可选 `proxy?: { host; port; protocol }`，供节点适配器注入代理 agent。
- `TranslationErrorType = 'node_error' | 'rejected' | 'rate_limited' | 'quota_exhausted' | 'invalid_result' | 'unknown'`。
- `ledger.error` 建议前缀类型：`"node_error: timeout"`，便于 UI/审计分类。
- `queue` 不新增列；重译时通过 `ledger.node_id` + `ledger.retranslate` 判断避免节点。可选新增 `avoid_node TEXT`（建议新增，便于显式传递），迁移 `ALTER TABLE queue ADD COLUMN avoid_node TEXT`。

### 3.5 节点（nodes 表）

复用现有 `failure_count`、`circuit`、`cooldown_until`。新增可选 `last_failure_type TEXT`（迁移）用于审计/UI，非必须。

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

1. 初始节点选择：`sched.pickNode(item, failedSources, avoidNodeId)`（avoidNodeId 为上次节点）。
2. 若 `node_error` 且代理池启用：
   - 使用 `proxyPool.pick()` 获取代理，注入 `TranslateRequest.proxy`；
   - 同一节点最多重试 `maxProxyRetries`（默认 2）次，每次使用不同代理；
   - 代理耗尽或仍失败 → 标记节点失败（`sched.recordFailure`、`nodes.failure_count++`），加入 `failedSources`，切换节点。
3. 若 `rejected` / `invalid_result` / `rate_limited` / `quota_exhausted` / `unknown`：
   - 不换代理重试；直接切换节点（`failedSources.add(nodeId)`，`pickNode` 下一个）；
   - `rate_limited`/`quota_exhausted` 额外触发节点冷却（30s；quota 12h）。
4. 单条目最大节点切换次数：3；耗尽则条目失败，`queue.status='failed'`，`failed_source` 记录最后节点，`ledger.error` 记录类型与消息。
5. 成功时 `sched.recordSuccess(nodeId)`，`nodes.failure_count=0`。

### 7.3 代理注入适配器

- `TranslateRequest` 增加 `proxy?: { host; port; protocol }`。
- 节点适配器在发起 HTTP 请求时，若提供 proxy，使用对应 agent；不支持代理的节点忽略该字段（不报错）。
- 代理池 `pick()` 按延迟排序 + round-robin；无可用代理返回 `undefined`，此时回退直连。

---

## 7.4 自动需重译条件改进（v2）

- 术语门禁仅 fixed/keep 参与；candidate 不参与。
- whole-word 匹配（CJK 安全边界），避免子串误判；长术语优先于其子术语（最长匹配）。
- fixed 仅在 `translation != term` 且未被 keep 覆盖时生效。
- QA 门禁长度比例按 CJK 归一化长度计算，阈值 `0.15 ~ 8`。
- 候选术语提取对重复 token 序列（同一词重复 ≥3）、重复短语、超长短语（>6 词）进行过滤/折叠；去重基于规范化 key；含停用词短语提高阈值。
- 自动标记仅首次翻译（`isRetranslation === false`）；重译轮次不自动标记。
- 门禁失败记录 `retranslate_reason`（`term`/`qa`/`term+qa`/`none`）到 ledger。

## 8. 重译节点选择

- 数据来源：`ledger.node_id`（上次翻译节点）或 `entry_versions` 最新 `node_id`。
- 重译场景识别：`ledger.retranslate=1` 或存在 `entry_versions` 历史版本。
- 调度：`pickNode(item, failedSources, avoidNodeId)`，其中 `avoidNodeId = 上次 node_id`；若所有其他节点不可用，才允许复用上次节点。
- `Scheduler.pickNode` 签名变更：`pickNode(item, failedSources = new Set(), avoidNodeId?: string)`。
- 队列可存储 `avoid_node`（迁移新增列）并在 claimBatch 中读取；run loop 也从 ledger 兜底读取。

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

- 失败条目展示失败类型（节点报错/拒绝翻译/限流/配额）。
- 重译操作提示“将优先使用与上次不同的节点”。

### 10.3 兼容

- 旧 UI 读取 `subscriptions` 为字符串数组时，新 API 提供 `subscriptionUrls` 兼容字段，过渡期保留。

---

## 11. 调度与节点

- `Scheduler.pickNode(item, failedSources, avoidNodeId?)`。
- `recordFailure`/`recordSuccess` 保持；节点冷却逻辑保持。
- 节点失败类型可记录到 `nodes.last_failure_type`（可选）。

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
| `maxProxyRetries` | 2 | 节点报错换代理重试次数 |

---

## 14. 验收标准

1. 翻译节点报错时，系统使用不同代理重试；代理耗尽后切换节点。
2. 拒绝翻译/无效结果时，系统切换到其他翻译商，不重试同节点代理。
3. 重译时首选节点与上次不同（有可选节点时）。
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
3. **文档**：更新 12-api、16-scheduler、18-proxy-pool、11-web-ui。
4. **测试**：单元（分类器、ping 降级、刷新去重、避免节点）+ 集成（持久化、删除订阅）。
5. **评审/集成**：构建 + E2E。

---

## 16. 风险与开放问题

- 代理注入需要节点适配器支持 proxy 字段；不支持的节点忽略，可能导致“换代理重试”对部分节点无效。建议优先在 google-free/mymemory 等免费节点实现。
- 候选池 ping 频率与全池规模：大池时 ping 开销需控制；当前仅 ping 候选 + 补齐，可接受。
- 订阅计数为派生值，若手动修改端点 upstream，计数自动变化；需 UI 提示。
- 失败类型分类依赖启发式，可能误判；建议记录原始错误供审计。
