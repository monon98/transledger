# 未来优化点（唯一待办清单）

> 现状基线：2026-12-22（HEAD e621eca）
>
> 维护约定：全仓未完成事项只维护本文一份。每条标注状态（未实现 / 部分实现（剩余项）/ 触发条件）；已完成事项的内容归档进对应权威文档（过滤门禁 30、术语 31、代理池 32、翻译节点 33、状态模型 34）后，从本文移除，不在此留标注记录。权威文档入口：[30 过滤与门禁](../design/30-filtering-and-gates.md)、[31 术语规则](../design/31-glossary-rules.md)、[32 代理池](../design/32-proxy-pool.md)、[33 翻译节点](../design/33-node-management.md)、[34 状态模型](../design/34-entry-state-management.md)；系统架构见 [system.md](../architecture/system.md)。
> 已关闭记录：CI 门禁（已跑 lint+build+test:coverage+docker 冒烟）、覆盖率门禁（thresholds 已配置且 CI 执行）、Web 前端显式 any 债务（web/src 现行 : any/as any 为 0）；依赖卫生的 knip/depcheck 经确认无长期价值，已整体移除（2026-12-16）；重译版本号回滚经确认取消不做（选版删其他版本即采纳路径，见 34 号 §8）；Playwright 浏览器回归已扩展为 11 个 spec、29 条用例并纳入 CI（见 13 号）；任务耗时汇总日志已归档至 33 号 §7 与附录；node-service 的熔断状态已汇总至 Scheduler（见 33 号附录）。

## 未完成

### 27. 巨型文件拆分（D6）

- **状态**：未实现。2026-12-22 实测：`src/application/translation/run-translation.ts` 1,233 行（认领/结算/版本记录可拆三）、`web/src/main.ts` 796 行（handler 下沉 pages）、`src/presentation/http/routes/tasks-routes.ts` 611 行（按资源拆）。行数口径为 `(Get-Content <file> | Measure-Object -Line).Lines`（不计空行；含空行原始行数分别为 1,247 / 821 / 631）。纯结构收益，放最后择时做。
- **优先级**：低。
