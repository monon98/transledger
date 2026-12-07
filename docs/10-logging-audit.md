# 10 · 日志与审计追溯

## 日志层次

1. 结构化运行日志（pino）：DEBUG/INFO/WARN/ERROR，JSON 行；**`logger.ts` 使用 `pino.destination({ sync: true })`，同步写入**；`server.ts`/`routes.ts` 也用 `appendFileSync` 写 `daemon.log`。可能阻塞事件循环（技术债）。
2. 审计日志（audit_log 表）：用户/系统操作记录，追加不可篡改。
3. 翻译轨迹（ledger）：每条翻译的节点、尝试次数、耗时、结果；`channel` 字段语义明确为 `plain`/`glossary`/`fixed` 之一。
## 避坑对应

- 日志为同步写入（`sync: true` + `appendFileSync`），高并发/大日志下可能阻塞事件循环；建议改为异步写入 + rotation（未实现）。
- per-entry 审计字段齐全，支持按 taskId/nodeId/entryId/时间范围查询（`/audit`、`/audit/export`）。

## 追溯能力

- 按 taskId / nodeId / entryId / 时间范围查询。
- 导出某任务完整轨迹报告（Markdown/JSON）。
- 失败重试链路可追踪（attempts + errors）。
- UI 提供日志 tail 与过滤。


## 限制与约束
- 日志同步写入，可能阻塞事件循环。
- `/audit` 仅返回最近 100 条；`/audit/export` 导出入口存在。
- 无按任务分文件 rotation；日志文件为 `data/daemon.log`。
