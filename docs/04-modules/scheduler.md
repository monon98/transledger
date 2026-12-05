# 模块：Scheduler

**职责**：节点路由与限流。

- `content-aware`：按 EntryKind 与 capabilities 选择。
- `priority + fallback`：主节点失败依次 fallback。
- `load-aware`：考虑负载与配额。
- 限流：令牌桶/滑动窗口/信号量，节点级+全局级双层，可运行时调参。

**测试**：integration/application/scheduler。
