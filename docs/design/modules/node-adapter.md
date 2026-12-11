# 模块：Node Adapter

**职责**：实现 `TranslationNode` 端口与调度器可调度节点。

- `LocalLlamaNode`（默认关闭）、`PaidApiNode`（预留）、`FreeApiNode`（google/bing/mymemory/...、`google-internal`）。
- 节点元数据注册到 `NodeRegistry`（仅内存列表，`src/infrastructure/nodes/registry.ts`）；调度器通过 `Scheduler.setNodes(SchedulableNode[])` 注入，**无** `PROVIDERS`/`PROVIDER_MAP`/`normalOrder`/`adultOrder` 常量。
- 统一限流与重试；capabilities 声明驱动调度；健康/熔断由调度器冷却期（`recordFailure` → `cooldownMs`）与 `nodes` 表字段（`circuit`/`cooldown_until`/`failure_count`）维护。
- 节点适配器在发起 HTTP 请求时支持 `TranslateRequest.proxy?: {host;port;protocol}`；不支持代理的节点忽略该字段（不报错）。翻译失败分类见 `failure-classifier.ts`。

**限制**
- NodeRegistry 无健康检查/熔断器状态机；`/nodes` API 无 `health-check` 端点。
- 节点配置持久化到 SQLite；运行时热更新通过 `/nodes/:id` 与 `/nodes/:id/enabled`。

**测试**：`tests/unit/node/verifier.test.ts`、`verification-report.test.ts`。
