# 04 · 节点管理

## 4.1 管理方式

节点管理配置 **必须可通过 UI 管理**，同时保留代码定制能力：

- UI：节点列表、启用/禁用、优先级、限流参数（concurrency/rpm/tpm）、批量大小、maxChars、adult 标志、凭证引用。
- 代码：新增节点类型需实现 `TranslationNode` 端口并注册（见 4.3）。
- 配置持久化到 SQLite `nodes` 表；运行时热更新（无需重启）。

## 4.2 节点生命周期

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

- 节点可绑定代理池或直连；免费节点优先使用代理池。
- 代理池导入：Clash 订阅 URL / 手动添加 / 文件导入。
- 健康检查 + 自动剔除；轮换策略 round-robin/least-latency/least-failures/random。
- 每代理独立令牌桶（per-IP 限流）；切换时重置计数。
- 开关：`proxyEnabled`（默认 false），与 localEnabled/paidEnabled/batchEnabled 并列。
- UI 管理 + 审计记录每次请求使用的代理。

详见 [18-proxy-pool.md](18-proxy-pool.md)。

## 4.5b 避坑对应

- **仅 enabled 节点参与调度顺序**，禁用节点不混入 PROVIDERS/normalOrder。
- **MyMemory 配额耗尽 → 禁用 12h** 并记录，期间不反复调用。
- **Google 并发 ≤4**（per-IP 限流），不使用全局锁串行化 batch/scheduler。
- **Bilibili 等聊天型节点 `adult=false`**（会改写敏感内容），成人内容路由到 capable 节点。
- **术语/节点映射数据驱动**，不硬编码；adult 关键词排除模糊词。

## 4.6 本地/付费节点

- 本地模型：`LocalLlamaNode`，默认 `enabled=false`；OpenAI-compatible 接口。
- 付费节点：`PaidApiNode` 抽象 + 子适配器；预算控制；优先级放低，免费节点跑通后再开始。
- 新免费节点：实现 `TranslationNode` + 注册，无需改调度核心。
