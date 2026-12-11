# 04 · 节点管理

## 4.1 管理方式

节点管理配置 **必须可通过 UI 管理**，同时保留代码定制能力：

- UI：节点列表、启用/禁用、优先级、限流参数（concurrency/rpm/tpm）、批量大小、maxChars、adult 标志、凭证引用。
- 代码：新增节点类型需实现 `TranslationNode` 端口并注册（见 4.3）。
- 配置持久化到 SQLite `nodes` 表；运行时热更新（无需重启）。

## 4.8 节点排序与优先级（v2）

- `GET /nodes` 默认按 `priority DESC, id ASC` 返回；节点列表、节点选择器、任务调度候选展示均按该顺序。
- 节点 `priority` 可编辑；保存后列表即时重排。
- 禁用节点仍按 priority 排序，但在 UI 中置灰，不参与调度。
- 建议索引：`CREATE INDEX IF NOT EXISTS idx_nodes_priority ON nodes(priority DESC, id ASC);`

`registered → enabled → healthy → (degraded | disabled) → removed`

- 健康检查：调度器基于失败计数与冷却期（`Scheduler.recordFailure` → cooldownMs）进行降级；NodeRegistry 本身仅内存列表，无独立健康状态/熔断器。节点表 `nodes` 存储 `circuit`/`cooldown_until`/`failure_count` 字段，由调度器/节点服务更新。
- 熔断：连续失败记录 → 冷却 T ms → 冷却结束后可重试；UI 可手动启用/禁用节点（`/nodes/:id/enabled`），无独立"重置熔断"端点。
- **限制**：NodeRegistry 仅内存列表（`src/infrastructure/nodes/registry.ts`），进程重启后从 `nodes` 表/默认种子重建；无 per-node 健康 ping 端点（`/nodes` 无 `health-check`）。

## 4.3 新节点接入（API Verification）

1. 创建适配器：`src/infrastructure/nodes/<type>/<name>-node.ts`，实现 `TranslationNode`。
2. 注册到 `NodeRegistry`（元数据 + capabilities）。
3. 通过 `Scheduler.setNodes(...)` 注入可调度节点列表（`SchedulableNode`），无需声明 `PROVIDERS`/`PROVIDER_MAP`/`normalOrder`/`adultOrder` 常量。
4. 节点持久化到 `nodes` 表；HTTP API (`/nodes`) 读取数据库。

### 验证步骤（必须全部通过）

| Step | 验证内容 | 通过标准 |
|---|---|---|
| 1 | Provider 级翻译 | 5 条样本全部返回目标语言 |
| 2 | Glossary 剥离 | 术语表不泄漏；fixed_renderings 按固定译文 |
| 3 | 调度路由 | normal 包含该节点；adult 标志按实测 |
| 4 | API 服务 | `/health` 与 `/translate` 正常 |
| 5 | 成人内容 | 3-5 条实测，按结果设 `adult` 标志 |
| 6 | QPS/限流 | 并发 1-20 + 50 条连续，记录 429 触发点 |
| 7 | 字符上限 | 超限自动分片，结果正确拼接 |
| 8 | 批量 | 批量成功率 ≥ 99%；失败回退单条 |
| 9 | 超时/重试 | 模拟超时，验证重试与熔断 |
| 10 | 健康检查 | 探测 + 自动降级 |

### 字符上限参考

| 节点 | maxChars | 批量 |
|---|---|---|
| google-internal | 4000 | 1/批（默认关闭） |
| google-free | 2000 | 30/批 |
| bilibili | 450 | 1/批 |
| mymemory | 90 | 1/批 |
| alibaba | 5000 | 1/批 |
| lara | 5000 | 1/批 |
| lingvanex | 5000 | 1/批 |
| bing | 5000 | 1/批 |
| local-llama | 2000 | 1/批（默认关闭） |
> 注：节点适配器默认 `maxChars` 如上；DB seed 值可能不同（google-free 2500、alibaba/lara/lingvanex 500、local-llama 1000），运行时以 `nodes.max_chars` 为准。

### 测试记录

路径：`tests/results/verification-YYYY-MM-DD.md`。

### 成人内容策略

按实测结果设置 `adult` 标志，不保守。
- bing: adult=true
- bilibili: adult=false（会改写敏感内容）

## 4.4 路由策略

- `content-aware`：按 EntryKind 与 capabilities 选择。
- `priority + fallback`：主节点失败 → 按 priority 依次 fallback。
- `load-aware`：考虑节点当前负载与配额。

## 4.5 本地/付费/批量开关

配置项（Profile + 全局）：

- `localEnabled`：本地模型节点总开关（默认 false）。
- `paidEnabled`：付费节点总开关（默认 false，优先级放低）。
- `batchEnabled`：批量翻译总开关（默认 true；关闭则所有节点按单条处理）。

开关可在 UI/API 运行时调整；关闭时对应节点/能力不参与调度，不报错。

## 4.5c 代理池（多 IP）

- 节点可绑定代理池或直连；免费节点优先使用代理池（`TranslateRequest.proxy` 注入，不支持的节点忽略）。
- 代理池导入：Clash 订阅 URL / 本地 YAML；手动添加与凭据管理未实现。
- 健康检查 + Ping 降级 + 移除前兜底 ping；全池持久化缓存（SQLite）。
- 选取策略：按延迟 + round-robin；无轮换策略配置、无 per-IP 令牌桶。
- 开关：`proxyEnabled`（默认 false），与 localEnabled/paidEnabled/batchEnabled 并列。
- UI 管理：订阅表/全池排序/设置面板；审计记录订阅与端点移除（无 per-request 代理审计）。

详见 [18-proxy-pool.md](18-proxy-pool.md)。

## 4.5b 避坑对应

- **仅 enabled 节点参与调度顺序**，禁用节点不混入 PROVIDERS/normalOrder。
- **MyMemory 配额耗尽 → 禁用 12h** 并记录，期间不反复调用。
- **Google 并发 ≤4**（per-IP 限流），不使用全局锁串行化 batch/scheduler。
- **Bilibili 等聊天型节点 `adult=false`**（会改写敏感内容），成人内容路由到 capable 节点。
- **术语/节点映射数据驱动**，不硬编码；adult 关键词排除模糊词。

## 4.7 翻译失败分类与重试/切换

- 错误分类器：`src/application/translation/failure-classifier.ts`，类型 `node_error | rejected | rate_limited | quota_exhausted | invalid_result | unknown`。
  - 判定优先级：429/rate limit → rate_limited；quota/exhausted → quota_exhausted；网络/超时/5xx/transport → node_error；空/比例异常/拒绝短语 → invalid_result/rejected；其余 → unknown。
- 重试与切换（`processOne`）：
  - `node_error` + 代理池启用：换代理重试，最多 `maxProxyRetries`（默认 2）次，每次不同代理；代理耗尽或仍失败 → 标记节点失败、加入 failedSources、切换节点。
  - `rejected/invalid_result/rate_limited/quota_exhausted/unknown`：不换代理，直接切换节点；rate_limited 冷却 30s，quota_exhausted 冷却 12h。
  - 单条目最多切换 3 个节点；耗尽则条目失败，`queue.status='failed'`，`ledger.error` 记录类型与消息。
  - 成功时重置节点 `failure_count=0`。
- 重译节点避免：调度 `pickNode(item, failedSources, avoidNodeId?)`；avoidNodeId 来自 `ledger.node_id` 或 `entry_versions` 最新 `node_id`（重译场景）；所有其他节点不可用时才复用上次节点。队列 `avoid_node` 列存储并传递。
- 节点表新增可选 `last_failure_type`（迁移）用于审计/UI。
- 代理注入：`TranslateRequest.proxy?: {host;port;protocol}`；不支持代理的节点忽略该字段。

## 模块补充：node-adapter（合并自 `docs/design/modules/node-adapter.md` · Round4 文档整合）

## 模块：Node Adapter

**职责**：实现 `TranslationNode` 端口与调度器可调度节点。

- `LocalLlamaNode`（默认关闭）、`PaidApiNode`（预留）、`FreeApiNode`（google/bing/mymemory/...、`google-internal`）。
- 节点元数据注册到 `NodeRegistry`（仅内存列表，`src/infrastructure/nodes/registry.ts`）；调度器通过 `Scheduler.setNodes(SchedulableNode[])` 注入，**无** `PROVIDERS`/`PROVIDER_MAP`/`normalOrder`/`adultOrder` 常量。
- 统一限流与重试；capabilities 声明驱动调度；健康/熔断由调度器冷却期（`recordFailure` → `cooldownMs`）与 `nodes` 表字段（`circuit`/`cooldown_until`/`failure_count`）维护。
- 节点适配器在发起 HTTP 请求时支持 `TranslateRequest.proxy?: {host;port;protocol}`；不支持代理的节点忽略该字段（不报错）。翻译失败分类见 `failure-classifier.ts`。

**限制**
- NodeRegistry 无健康检查/熔断器状态机；`/nodes` API 无 `health-check` 端点。
- 节点配置持久化到 SQLite；运行时热更新通过 `/nodes/:id` 与 `/nodes/:id/enabled`。

**测试**：`tests/unit/node/verifier.test.ts`、`verification-report.test.ts`。
