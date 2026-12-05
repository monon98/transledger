# 模块：TaskLifecycle

**职责**：任务状态机。

- 状态：`draft → queued → running → paused → completed/failed/cancelled`。
- 服务：create/get/list/pause/resume/cancel。
- 多任务隔离。

**测试**：integration/application/task.
