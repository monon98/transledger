# 模块地图（模块 → 职责 → 代码路径 → 设计文档）

代码路径为当前工作树现实（post-t12/t7/t2/t3/t4）。设计文档中成文时的旧路径
（如 `src/runtime/daemon/*-routes.ts`、`web/app.js`）以本表为准换算。

## presentation（入口适配层）

| 模块 | 代码路径 | 职责 | 设计文档 |
|---|---|---|---|
| HTTP 装配 | `src/presentation/http/server-app.ts` | `buildServer`：Fastify 实例、插件、路由注册、WS 挂载 | [design/12-api.md](../design/12-api.md) |
| 任务路由 | `src/presentation/http/routes/tasks-routes.ts` | 任务 CRUD、进度、版本、重译、暂停/继续/取消（模板循环） | [design/12-api.md](../design/12-api.md)、[product/07-incremental-tasks.md](../product/07-incremental-tasks.md) |
| 任务导入路由 | `src/presentation/http/routes/task-import-routes.ts` | 文件导入、术语抽取触发 | [design/22-term-extraction.md](../design/22-term-extraction.md) |
| 术语路由 | `src/presentation/http/routes/glossary-routes.ts` | 术语表查询/删除、受影响条目重译（经 factory 取节点） | [design/08-glossary.md](../design/08-glossary.md) |
| 账本路由 | `src/presentation/http/routes/ledger-routes.ts` | 条目查询、候选翻译（经 factory 取节点子集） | [design/12-api.md](../design/12-api.md) |
| 节点路由 | `src/presentation/http/routes/nodes-routes.ts` | 节点列表与管理（04 号设计） | [design/04-node-management.md](../design/04-node-management.md) |
| 代理路由 | `src/presentation/http/routes/proxy-routes.ts` | 代理池设置、健康检查、代理挑选 | [design/18-proxy-pool.md](../design/18-proxy-pool.md)、[design/23-translation-failure-proxy-subscription.md](../design/23-translation-failure-proxy-subscription.md) |
| 运维路由 | `src/presentation/http/routes/ops-routes.ts` | 审计、产物、设置（并发条数/日志/产物）、日志 | [design/10-logging-audit.md](../design/10-logging-audit.md) |
| 认证 | `src/presentation/http/routes/auth.ts` | 登录与鉴权前置钩子 | [design/11-web-ui.md](../design/11-web-ui.md) |
| 静态 Web | `src/presentation/http/static-web.ts` | 从仓库根 `dist-web/` 提供 `/ui`、`/app`、`/web/*` | [design/11-web-ui.md](../design/11-web-ui.md) |
| WS 推送 | `src/presentation/http/routes.ts`、`src/presentation/http/ws-push.ts` | WebSocket 升级与任务状态推送 | [design/11-web-ui.md](../design/11-web-ui.md) |
| HTTP 工具 | `src/presentation/http/http-helpers.ts` | 路由共享辅助 | — |
| CLI | `src/presentation/cli/run.ts`、`src/presentation/cli/merge.ts` | 命令行一次运行与合并导出 | [implementation/14-deployment.md](../implementation/14-deployment.md) |

## application（用例服务层）

| 模块 | 代码路径 | 职责 | 设计文档 |
|---|---|---|---|
| 翻译运行引擎 | `src/application/translation/run-translation.ts` | 批次派发、节点轮换、失败换节点、冷却 | [design/16-scheduler.md](../design/16-scheduler.md)、[design/23-translation-failure-proxy-subscription.md](../design/23-translation-failure-proxy-subscription.md) |
| 任务导入服务 | `src/application/task/task-import-service.ts` | 导入解析、分片进度、状态机 | [design/22-term-extraction.md](../design/22-term-extraction.md) |
| 任务服务 | `src/application/task/`（其余） | 任务生命周期、版本、继承 | [design/modules/task-lifecycle.md](../design/modules/task-lifecycle.md) |
| 调度器 | `src/application/scheduler/` | 全局条数批派发（先代理后节点） | [design/16-scheduler.md](../design/16-scheduler.md)、[design/modules/scheduler.md](../design/modules/scheduler.md) |
| 术语规范化 | `src/application/term/term-normalizer.ts` 等 | 术语归一/聚类入口（调用 domain 纯函数） | [design/08-glossary.md](../design/08-glossary.md) |
| QA 门禁 | `src/application/quality/` | 译文质量门禁（替代已删除的 domain/quality/gate） | [design/modules/translation-domain.md](../design/modules/translation-domain.md) |
| 节点服务 | `src/application/node/node-service.ts` 等 | 节点配置与可用性 | [design/04-node-management.md](../design/04-node-management.md)、[design/modules/node-adapter.md](../design/modules/node-adapter.md) |
| 代理池服务 | `src/application/proxy/proxy-pool.ts` | 代理池快照下发、订阅刷新 | [design/18-proxy-pool.md](../design/18-proxy-pool.md) |
| 审计服务 | `src/application/audit/audit-service.ts` 等 | 审计记录写入/查询 | [design/10-logging-audit.md](../design/10-logging-audit.md)、[design/modules/logging-audit.md](../design/modules/logging-audit.md) |
| 增量匹配 | `src/application/incremental/` | 增量继承与匹配 | [design/modules/incremental-matcher.md](../design/modules/incremental-matcher.md) |
| 检查点 | `src/application/checkpoint/` | 断点续跑状态 | [design/modules/checkpoint.md](../design/modules/checkpoint.md) |
| 队列/场景/管线/分析 | `src/application/queue/`、`scenario/`、`pipeline/`、`analytics/` | 队列抽象、场景、管线与分析 | [design/modules/scheduler.md](../design/modules/scheduler.md) |

## domain（纯逻辑层，无 IO、无外部依赖）

| 模块 | 代码路径 | 职责 | 设计文档 |
|---|---|---|---|
| 节点端口契约 | `src/domain/translation/node-port.ts` | 节点适配器接口（infra 实现、application 消费） | [design/modules/node-adapter.md](../design/modules/node-adapter.md) |
| 条目类型与分类 | `src/domain/translation/entry.ts`、`classify.ts` | 翻译条目类型、特殊条目分类（classify 当前仅测试引用） | [design/05-special-text.md](../design/05-special-text.md) |
| API 模式校验 | `src/domain/translation/api-schemas.ts` | 外部 API 响应的运行时校验边界（Rule B 豁免） | [design/23-translation-failure-proxy-subscription.md](../design/23-translation-failure-proxy-subscription.md) |
| 术语纯函数 | `src/domain/term/`（`normalize`、`cluster`） | 术语归一与聚类（539 行级纯逻辑） | [design/08-glossary.md](../design/08-glossary.md)、[design/modules/glossary-domain.md](../design/modules/glossary-domain.md) |
| 文本纯函数 | `src/domain/text/special.ts` | 特殊文本（纯数字/编号等）判定 | [design/05-special-text.md](../design/05-special-text.md) |

已删除的死 domain 文件（t12，零引用）：`glossary/glossary.ts`、`translation/mask.ts`、
`translation/validate.ts`、`quality/gate.ts`、`ratelimit/policy.ts`。详见 audits 分层 t13 分析。

## infrastructure（基础设施层）

| 模块 | 代码路径 | 职责 | 设计文档 |
|---|---|---|---|
| 节点注册表 | `src/infrastructure/nodes/registry.ts` | 节点登记、启用过滤、按 id 查询 | [design/04-node-management.md](../design/04-node-management.md) |
| 节点工厂 | `src/infrastructure/nodes/factory.ts` | `createNodeById`/`buildNodeAdapterMap`：presentation 取节点的唯一通道（Rule C） | [design/04-node-management.md](../design/04-node-management.md) |
| 免费节点 | `src/infrastructure/nodes/free/`（8 个） | google-free/google-internal/mymemory/bing/alibaba/lara/lingvanex/bilibili | [design/modules/node-adapter.md](../design/modules/node-adapter.md) |
| 本地/付费节点 | `src/infrastructure/nodes/local/`、`paid/` | local-llama 等 | [design/modules/node-adapter.md](../design/modules/node-adapter.md) |
| 存储层 | `src/infrastructure/storage/`（`ledger`、`queue`、`migrations`、`seeds`、`statement-cache`）+ `repositories/`（11） | SQLite 账本、队列、迁移、仓储 | [design/modules/storage.md](../design/modules/storage.md)、[architecture/06-storage-scale.md](06-storage-scale.md) |
| 代理请求 | `src/infrastructure/proxy/proxy-fetch.ts` | 经代理池的外部请求 | [design/18-proxy-pool.md](../design/18-proxy-pool.md) |
| 日志 | `src/infrastructure/logging/logger.ts` | 结构化日志 | [design/10-logging-audit.md](../design/10-logging-audit.md) |

## runtime / config / web / tests

| 模块 | 代码路径 | 职责 | 设计文档 |
|---|---|---|---|
| Daemon 引导 | `src/runtime/daemon/server.ts` | 监听启动（产物 `dist/runtime/daemon/server.js`，路径不可变） | [implementation/14-deployment.md](../implementation/14-deployment.md) |
| 守护任务 | `src/runtime/daemon/cleanup-jobs.ts`、`task-runtime.ts` | 清理作业与任务运行时装配 | [design/modules/task-lifecycle.md](../design/modules/task-lifecycle.md) |
| Worker/Watchdog | `src/runtime/worker/`、`src/runtime/watchdog/` | 工作进程与看护 | [implementation/19-deployment.md](../implementation/19-deployment.md) |
| 配置装配 | `src/config/env.ts`、`src/config/profile-loader.ts` | 环境变量、profile 合并 | [implementation/14-deployment.md](../implementation/14-deployment.md) |
| 前端源码 | `web/src/`（`main`、`api`、`auth`、`state`、`ui`、`utils`、`pages/*`）、`web/index.html`、`web/vite.config.ts`、`web/styles/` | TS 页面（tasks/nodes/proxy/glossary/review/retranslate/artifacts/audit/logs） | [design/11-web-ui.md](../design/11-web-ui.md)、[design/24-ui-proxy-artifacts-v2.md](../design/24-ui-proxy-artifacts-v2.md)、[design/25-ui-placement-status-v3.md](../design/25-ui-placement-status-v3.md) |
| 前端产物 | `dist-web/`（构建输出，勿手改） | daemon 静态服务根 | [design/11-web-ui.md](../design/11-web-ui.md) |
| 后端测试 | `tests/unit/`、`tests/integration/http/`（smoke-routes、schema-validation、task-import、logs-bound、ws-handshake） | 单元与 HTTP 集成测试 | [implementation/13-test-cases.md](../implementation/13-test-cases.md) |
| 前端测试 | `tests/unit/web/runtime-smoke.test.ts` | 前端运行时行为冒烟（引用 `web/src`） | [implementation/13-test-cases.md](../implementation/13-test-cases.md) |
