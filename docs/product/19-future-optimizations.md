# 未来优化点（唯一待办清单）

> 维护约定：全仓未完成事项只维护本文一份。每条标注状态（未实现 / 部分实现（剩余项）/ 触发条件）；已完成事项的内容归档进对应权威文档（过滤门禁 30、术语 31、代理池 32、节点 33、状态模型 34）后，从本文移除，不在此留标注记录。
> 已关闭记录：CI 门禁（已跑 lint+build+test:coverage+docker 冒烟）、覆盖率门禁（thresholds 已配置且 CI 执行）、Web 前端显式 any 债务（web/src 现行 : any/as any 为 0）；依赖卫生的 knip/depcheck 经确认无长期价值，已整体移除（2026-12-16）；重译版本号回滚经确认取消不做（选版删其他版本即采纳路径，见 34 号 §8）。

## 未完成

### 4. 手动添加代理端点（前端入口）

- **状态**：部分实现。后端手写端点插入已存在（含凭据，见 32 号 §7）；前端仅有订阅导入与本地 YAML 导入入口，缺页面手动添加表单。
- **优先级**：低。

### 12. load-aware 调度算法

- **状态**：部分实现（剩余项：权重算法本体）。观测已落地：节点级耗时统计 nodeStats、资源压力采样与 transition 观测日志（见 33 号 §7）；按观测数据调整调度权重（节点优先级/并发分配）的算法未做，待积累观测数据后再设计。
- **优先级**：低。

### 21. 任务耗时汇总日志（原 #17 尾项）

- **状态**：未实现。任务耗时记录与前端耗时列已落地（见 33 号 §7），仅任务级汇总日志（整任务各阶段耗时汇总）未做。
- **优先级**：低。

### 18. Playwright 浏览器冒烟扩展

- **状态**：部分实现（接入已完成，扩展后置）。已引入 @playwright/test、playwright.config.ts（独立端口 62199 + 临时库启动守护，支持 PLAYWRIGHT_CHROMIUM_PATH 用本地浏览器）与 tests/e2e/smoke.spec.ts（登录取 token → /ui 渲染断言 + /health），2/2 通过。WS 实时刷新、核心翻译链路等扩展场景待后置补充，与 web-build-smoke 互补。
- **优先级**：低。


### 23. node-service 定性（D2 尾项）

- **状态**：部分实现。6 个零引用草稿模块已删（report/checkpoint-service/budget/orchestrator/paid-api-node/worker）；node/node-service.ts（81 行，CircuitState 熔断设计）保留待定性：接线进调度或删除，二选一待决策。cli/run.ts、merge.ts、config/profile-loader.ts 为守护进程外历史入口，确认保留。
- **优先级**：低。


### 27. 巨型文件拆分（D6）

- **状态**：未实现。run-translation.ts 987 行（认领/结算/版本记录可拆三）、web/src/main.ts 992 行（handler 下沉 pages）、tasks-routes.ts 585 行（按资源拆）。纯结构收益，放最后择时做。
- **优先级**：低。
