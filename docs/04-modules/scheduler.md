# 模块：Scheduler

**职责**：节点路由与限流（部分实现）。

- `content-aware`：按 EntryKind 与 capabilities 选择（adult 支持）。
- `priority + fallback`：pickNode + failedSources 排除；无显式 fallback 链。
- `load-aware`：❌ 未实现。
- 限流：cooldown + failureCounts；**无令牌桶/滑动窗口**。
- 熔断：cooldown only；无 HALF_OPEN。
- 测试：`tests/unit/scheduler/scheduler.test.ts`。