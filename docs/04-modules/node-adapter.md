# 模块：Node Adapter

**职责**：实现 `TranslationNode` 端口。

- `LocalLlamaNode`（默认关闭）、`PaidApiNode`（预留）、`FreeApiNode`（google/bing/mymemory/...）。
- 统一限流与重试；capabilities 声明驱动调度。
- 新节点：实现端口 + 注册，无需改调度核心。

**测试**：nodes/*。
