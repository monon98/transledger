# 10 · 日志与审计追溯

## 日志层次

1. 结构化运行日志（pino）：DEBUG/INFO/WARN/ERROR，JSON 行，按任务分文件；**异步写入 + 滚动 rotation**，避免 `appendFileSync` 阻塞事件循环。
2. 审计日志（audit_log 表）：用户/系统操作记录，追加不可篡改。
3. 翻译轨迹（ledger）：每条翻译的节点、尝试次数、耗时、结果；`channel` 字段语义明确为 `plain`/`glossary`/`fixed` 之一。
4. Checkpoint 历史：每次 checkpoint 保留可回溯。

## 避坑对应

- 异步日志 + 批量 flush + rotation（避免事件循环阻塞）。
- per-entry 审计字段齐全，支持按 taskId/nodeId/entryId/时间范围查询。

## 追溯能力

- 按 taskId / nodeId / entryId / 时间范围查询。
- 导出某任务完整轨迹报告（Markdown/JSON）。
- 失败重试链路可追踪（attempts + errors）。
- UI 提供日志 tail 与过滤。

## 审计字段

`{ id, taskId, actor, action, target, result, ts, meta }`
