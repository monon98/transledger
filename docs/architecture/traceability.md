# 追溯矩阵（产品功能 → 设计模块 → 代码模块）

从产品需求出发，逐项落到设计文档与当前代码路径（post-t12/t7 现实）。
需求来源：[product/01-product-requirements.md](../product/01-product-requirements.md)、
[product/00-overview.md](../product/00-overview.md) 及各期反馈（24/25/26 号）。

| # | 产品功能 | 设计模块 | 代码模块 |
|---|---|---|---|
| F1 | 多节点翻译引擎：节点排序、优先级、失败换节点、全部失败才冷却 | [design/16-scheduler.md](../design/16-scheduler.md)、[design/23-translation-failure-proxy-subscription.md](../design/23-translation-failure-proxy-subscription.md) | `src/application/translation/run-translation.ts`、`src/application/scheduler/`、`src/infrastructure/nodes/factory.ts` |
| F2 | 全局条数批派发：先选代理再按优先级选翻译节点，条数全局公用默认 5 | [design/16-scheduler.md](../design/16-scheduler.md)、[product/27-session-summary-2026-12-09.md](../product/27-session-summary-2026-12-09.md) | `src/application/scheduler/`、`src/presentation/http/routes/ops-routes.ts`（`/settings/entry-concurrency`） |
| F3 | 代理池：配置一次性下发（保存只写快照、开跑时应用）、订阅默认参数与自动刷新单开关 | [design/18-proxy-pool.md](../design/18-proxy-pool.md)、[design/23-translation-failure-proxy-subscription.md](../design/23-translation-failure-proxy-subscription.md) | `src/application/proxy/proxy-pool.ts`、`src/infrastructure/proxy/proxy-fetch.ts`、`src/presentation/http/routes/proxy-routes.ts` |
| F4 | 节点管理：UI 可管理、节点测试流程、节点排序 | [design/04-node-management.md](../design/04-node-management.md)、[design/24-ui-proxy-artifacts-v2.md](../design/24-ui-proxy-artifacts-v2.md) | `src/presentation/http/routes/nodes-routes.ts`、`src/application/node/node-service.ts`、`web/src/pages/nodes.ts` |
| F5 | 任务生命周期：创建、暂停/继续/取消、进度、版本、回滚选择、删除 | [design/modules/task-lifecycle.md](../design/modules/task-lifecycle.md)、[design/12-api.md](../design/12-api.md) | `src/presentation/http/routes/tasks-routes.ts`、`src/application/task/`、`web/src/pages/tasks.ts` |
| F6 | 大文件导入异步化：分片进度、导入中禁开跑 | [design/22-term-extraction.md](../design/22-term-extraction.md)、[product/27-session-summary-2026-12-09.md](../product/27-session-summary-2026-12-09.md) | `src/application/task/task-import-service.ts`、`src/presentation/http/routes/task-import-routes.ts` |
| F7 | 术语管理：术语表、归一/聚类、术语门禁（未完成禁止开译）、纯数字/编号自动标记无需翻译 | [design/08-glossary.md](../design/08-glossary.md)、[design/22-term-extraction.md](../design/22-term-extraction.md)、[design/05-special-text.md](../design/05-special-text.md) | `src/domain/term/`、`src/domain/text/special.ts`、`src/application/term/`、`src/presentation/http/routes/glossary-routes.ts`、`web/src/pages/glossary.ts` |
| F8 | 特殊文本处理与条目分类 | [design/05-special-text.md](../design/05-special-text.md) | `src/domain/translation/classify.ts`、`entry.ts`、`src/domain/text/special.ts` |
| F9 | 增量翻译与任务场景、基于已有任务完整继承词条状态 | [product/07-incremental-tasks.md](../product/07-incremental-tasks.md)、[design/modules/incremental-matcher.md](../design/modules/incremental-matcher.md) | `src/application/incremental/`、`src/application/task/` |
| F10 | 多任务隔离 | [product/09-multi-task-isolation.md](../product/09-multi-task-isolation.md) | `src/infrastructure/storage/repositories/`（按 task 维度隔离）、`src/application/task/` |
| F11 | 断点续跑（Checkpoint） | [design/modules/checkpoint.md](../design/modules/checkpoint.md) | `src/application/checkpoint/` |
| F12 | 质量门禁（QA gate）与重译标记 | [design/modules/translation-domain.md](../design/modules/translation-domain.md)、[design/24-ui-proxy-artifacts-v2.md](../design/24-ui-proxy-artifacts-v2.md) | `src/application/quality/`、`web/src/pages/review.ts`、`retranslate.ts` |
| F13 | 日志与审计追溯、日志分批 | [design/10-logging-audit.md](../design/10-logging-audit.md)、[design/modules/logging-audit.md](../design/modules/logging-audit.md) | `src/application/audit/audit-service.ts`、`src/infrastructure/logging/logger.ts`、`src/presentation/http/routes/ops-routes.ts`、`web/src/pages/logs.ts`、`audit.ts` |
| F14 | 产物管理：产物列表、下载 `{原文:译文}`、设置 | [design/24-ui-proxy-artifacts-v2.md](../design/24-ui-proxy-artifacts-v2.md) | `src/presentation/http/routes/ops-routes.ts`、`web/src/pages/artifacts.ts` |
| F15 | Web UI 与认证、全局状态统一、UI 放置（v2/v3） | [design/11-web-ui.md](../design/11-web-ui.md)、[design/24-ui-proxy-artifacts-v2.md](../design/24-ui-proxy-artifacts-v2.md)、[design/25-ui-placement-status-v3.md](../design/25-ui-placement-status-v3.md)、[product/26-v4-feedback.md](../product/26-v4-feedback.md) | `web/src/`（`main.ts`、`state.ts`、`ui.ts`、`pages/*`）、`src/presentation/http/routes/auth.ts`、`static-web.ts`、`ws-push.ts` |
| F16 | API 契约（含请求校验 schema） | [design/12-api.md](../design/12-api.md) | `src/presentation/http/routes/*-routes.ts`（50/66 注册点带 schema；剩余为无输入 GET/POST、`/ws`、`/health`、静态端点）、`src/domain/translation/api-schemas.ts` |
| F17 | 部署与守护进程（PM2/Docker、watchdog） | [implementation/14-deployment.md](../implementation/14-deployment.md)、[implementation/19-deployment.md](../implementation/19-deployment.md) | `src/runtime/daemon/server.ts`、`src/runtime/watchdog/`、`ecosystem.config.cjs`、`Dockerfile` |
| F18 | 高规模存储策略与离线分析（可选） | [architecture/06-storage-scale.md](06-storage-scale.md)、[architecture/21-duckdb.md](21-duckdb.md) | `src/infrastructure/storage/`、`src/application/analytics/` |
| F19 | 下载/导出合并（译文合并导出） | [design/12-api.md](../design/12-api.md) | `src/presentation/cli/merge.ts`、`src/presentation/http/routes/tasks-routes.ts`（export） |
| F20 | 实时进度推送（WS） | [design/11-web-ui.md](../design/11-web-ui.md) | `src/presentation/http/routes.ts`、`ws-push.ts`、`web/src/main.ts`（WS 连接与调度） |

## 注记

- 旧路径换算：设计稿成文时的 `src/runtime/daemon/*-routes.ts` → `src/presentation/http/routes/*`；
  `src/runtime/daemon/{static-web,ws-push,http-helpers,routes}.ts` → `src/presentation/http/`；
  `src/infrastructure/{config/env,profile/profile-loader}.ts` → `src/config/`；
  `web/app.js`、`web/js/*` → `web/src/*.ts`（产物 `dist-web/`）。
- 未落代码的需求：`product/19-future-optimizations.md`（未来优化）与
  `architecture/21-duckdb.md`（DuckDB 离线分析，可选）为未实现/可选，
  分别对应 F18 的 analytics 占位与未来项，不计入已交付功能。
- 校验覆盖：F16 的 16 个无 schema 运行时端点为设计性省略（无 query/params/body 输入、
  WS 升级与静态文件），详见 audits 分层 Round 3 审计与 t4 交付记录。
