# 16 · 调度器核心逻辑

## 1. 职责

节点选择与流量控制中枢：路由 + 限流 + 熔断 + 批量组装。不执行翻译。

## 2. 批量组装（内部化）

- 批量逻辑 **内置于调度器**，不对外暴露批量方法。
- 分配到支持 batch 的节点时，调度器内部等待下一条数据，直到拼接达到 **最大字符数的 ~80%** 再发送。
- 拼接前先判断是否到达限制；不到 80% 则继续等待/追加；达到 80% 立即发送。
- QBS（队列批处理大小）初始设为 **1**，后续根据分析结果调整。

## 3. 待队列与失败处理

- 调度器维持一个 **pending queue**（待分配队列）。
- 翻译失败的词条：插入队尾，标记失败源（failedSource）。
- 分配时 **不再分配该失败源** 给该词条。
- 若所有源都已失败 → 该词条 **不进入队列**，记录完整失败原因（供后续优化）。
- 失败后至少间隔 **30s** 才可重试；记录完整失败原因。

## 4. 免费源优先级排序

排序规则（可配置）：

1. 支持批量优先
2. 字符数大优先
3. 失败率低优先
4. 支持配置自定义排序（UI/API 调整）

## 5. 限流与熔断

- 双层令牌桶（全局 + 节点级），参数可运行时调参。
- **Google 节点并发 ≤4**（per-IP 全局限流），避免 429 封禁；不使用全局锁串行化 batch 与 scheduler，改用 per-IP 限流。
- 熔断：连续失败 ≥ 阈值 → OPEN（暂停 T 秒）→ HALF_OPEN 探测 → 恢复/继续。
- MyMemory 配额耗尽 → 禁用 12h 并记录；期间不反复调用。
- 仅 **enabled** 节点参与调度顺序，禁用节点不混入。
- 失败计数与恢复时间记录到审计。

## 6. 调试开关与卡点

- 整体流程提供 **debug 开关**（手动调试模式）。
- 每个流程阶段（Prepare/Translate/QA/Merge/Finalize）设有 **卡点控制**，可暂停等待人工确认后再继续。
- 卡点状态可通过 UI/API 控制（继续/跳过/终止）。
- 仅在 debug 模式启用；生产模式默认关闭。

## 7. 路由策略

- content-aware：按 EntryKind 与 capabilities 匹配。
- priority+fallback：主节点失败依次 fallback。
- load-aware：考虑负载与配额。

## 8. 翻译失败与节点切换（与 04-node-management §4.7 对齐）

- `pickNode(item, failedSources, avoidNodeId?)`：eligibleNodes 过滤 failedSources 与 avoidNodeId；avoidNodeId 仅在重译场景传入（上次节点），所有其他节点不可用时才允许复用。
- `recordFailure(nodeId, reason, cooldownMs?)` / `recordSuccess(nodeId)`：保持；rate_limited 默认 30s、quota_exhausted 12h 冷却。
- 节点失败计数与 `last_failure_type` 更新由运行时写入 `nodes` 表。
- 代理重试仅对 `node_error` 生效（最多 `maxProxyRetries`），其他错误类型直接切换节点。

## 实现状态（与代码对齐）
| 能力 | 状态 | 说明 |
|---|---|---|
| 节点排序（批处理/大字符/低失败率） | ✅ | `sortNodes` |
| 批量组装 80% | ✅ | `assembleBatch` |
| 冷却期（cooldown） | ✅ | `recordFailure` + `isCoolingDown` |
| 失败源排除 | ✅ | `eligibleNodes` 过滤 failedSources |
| avoidNodeId（重译避免上次节点） | ✅ | `pickNode(item, failedSources, avoidNodeId?)` |
| 翻译失败分类 | ✅ | `failure-classifier.ts`（node_error/rejected/rate_limited/quota_exhausted/invalid_result/unknown） |
| 代理换代理重试 | ✅ | 仅 node_error，最多 maxProxyRetries |
| 节点切换上限 | ✅ | 最多 3 个节点，耗尽则条目失败 |
| 双层令牌桶 | ❌ | 未实现 |
| 熔断 HALF_OPEN 探测 | ❌ | 仅 cooldown，无半开 |
| 调试开关/卡点 | ❌ | 未实现 |
| load-aware 路由 | ❌ | 未实现 |
| 优先级/失败率排序可配置 | ⚠️ | 排序逻辑固定，无 UI/API 调参 |
| MyMemory 配额禁用 12h | ⚠️ | quota_exhausted 冷却 12h 已实现，节点级禁用未完全 |

## 限制与约束
- 调度器无令牌桶/全局并发控制；节点并发由外部/节点自身限制。
- 熔断仅为 cooldown，无 half-open/recovery probe。
- 调试卡点未实现。
- 调度器只读 NodeRegistry；配置变更热更新。
- 排序规则、限流参数、熔断阈值均可通过 UI/API 调整。

## 模块补充：scheduler（合并自 `docs/design/modules/scheduler.md` · Round4 文档整合）

## 模块：Scheduler

**职责**：节点路由与限流（部分实现）。

- `content-aware`：按 EntryKind 与 capabilities 选择（adult 支持）。
- `priority + fallback`：pickNode + failedSources 排除；无显式 fallback 链。
- `load-aware`：❌ 未实现。
- 限流：cooldown + failureCounts；**无令牌桶/滑动窗口**。
- 熔断：cooldown only；无 HALF_OPEN。
- 测试：`tests/unit/scheduler/scheduler.test.ts`。
