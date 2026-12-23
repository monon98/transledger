# 系统架构、模块地图与功能追溯（唯一维护）

本文是仓库唯一的现行架构文档，唯一维护架构全貌、模块地图、功能追溯与多任务隔离。基线 HEAD `c6f8040`，统计日期 **2026-12-23**（含 A1–A4 及代理/账本路由续拆工作树改动）。旧 `architecture/02-architecture.md` 等历史设计说明已归档至 [设计历史归档](../audits/design-history-archive.md#design-02)，与代码冲突时以源码与本文为准。原模块地图、追溯矩阵与多任务隔离三份文档已并入本文并删除，不再单独维护。

## 进程与入口

| 入口 | 源码 | 产物 / 启动方式 | 说明 |
|---|---|---|---|
| Daemon（HTTP + WS） | `src/runtime/daemon/server.ts`（仅引导并转出 `buildServer`，装配在 `src/presentation/http/server-app.ts`） | `dist/runtime/daemon/server.js`，`pnpm start` | 监听 `0.0.0.0:${PORT}`，`PORT` 默认 **62163**（`src/config/env.ts`）；SIGTERM/SIGINT 优雅关闭 |
| CLI 一次运行 | `src/presentation/cli/run.ts` | `pnpm cli` | 命令行运行翻译 |
| CLI 合并导出 | `src/presentation/cli/merge.ts` | `pnpm merge` | 译文合并导出 |
| Watchdog | `src/runtime/watchdog/watchdog.ts` | `pnpm watchdog` | spawn `dist/runtime/daemon/server.js`；非零退出 2s 后重启，最多 10 次 |

- 运行时要求 Node `>=22.5.0`（`.nvmrc` 为 `22.21.1`），包管理器 `pnpm@12.11.2`。
- `package.json` 的 `main` 指向 `dist/runtime/daemon/server.js`，无 `bin`（非 npm 包分发）。`build` = `tsc -p tsconfig.json && vite build --config web/vite.config.ts`；`build:web` 只构建前端；`dev` = `tsx src/runtime/daemon/server.ts`。
- 部署配置：`ecosystem.config.cjs`（PM2）、`Dockerfile`（多阶段）。

## 分层与依赖方向

```
presentation/  cli、http（Fastify 路由/静态文件/WS）   ← 入口适配
      ↓
application/   任务、翻译运行、调度、术语、QA、代理池、增量、格式、队列
      ↓                    ↘
domain/（纯逻辑与端口契约）   infrastructure/（SQLite 存储/仓储、翻译节点适配器、代理请求、日志）
      ↑                    ↗
runtime/（daemon 引导与组合装配、watchdog）   config/（env、profile-loader）
```

- 以源码 import 实际为准：`presentation → application → domain / infrastructure`；`domain` 为纯逻辑，翻译节点端口契约在 `src/domain/translation/node-port.ts`，由 `src/infrastructure/nodes/` 实现；`src/config/` 的 `env.ts`、`profile-loader.ts` 提供配置；`runtime/daemon/` 负责组合装配。
- 进程内没有事件总线（无 EventBus）：HTTP 装配是 Fastify 实例 + 插件注册（`@fastify/websocket`、`@fastify/multipart`）+ 显式依赖注入；实时进度通过 `createTaskRuntime()` 的内存 `wsClients` 集合广播。
- 翻译节点创建统一经 `src/infrastructure/nodes/factory.ts`（`createNodeById` / `createNodeRegistry` / `buildNodeAdapterMap`）；路由层不得直接 import 具体节点类（ESLint Rule C）。
- 旧设计里的 `src/runtime/worker/`、`src/application/checkpoint/`、`src/application/pipeline/`、`src/application/analytics/`、`src/application/node/node-service.ts`、`src/application/audit/audit-service.ts`、`src/infrastructure/nodes/paid/` 均不存在。
- **目录约定（2026-12-22 A3）**：保留现有按层目录，只做低风险归并。HTTP 路由注册根由 `src/presentation/http/routes.ts` 合入 `src/presentation/http/routes/index.ts`，各资源处理器仍在 `src/presentation/http/routes/*-routes.ts`；节点验证器由 `src/application/node/verifier.ts` 移到 `src/application/nodes/verifier.ts`（与 `tests/unit/nodes/` 对齐）；Web 前端把纯格式化/下载模块放入 `web/src/format/`（5 个文件），页面状态与视图片段放入 `web/src/view/`（5 个文件），页面装配仍在 `web/src/pages/`（10 个文件），入口与共享基础模块留在 `web/src/` 根目录（11 个 `.ts`）；测试镜像分别归并到 `tests/unit/web/{format,view}/` 与 `tests/unit/nodes/`。节点适配器仍按现有 `infrastructure/nodes/{free,local}/` 组织，未在本轮移动；`src/application/audit/duckdb-export.ts`、`src/application/quality/` 等其余路径不变。

## HTTP 路由与实时进度

全部路由无 `/api` 前缀。**静态计数口径**（2026-12-23，HEAD `c6f8040` + A1–A4 与代理/账本路由续拆工作树）：对 `app.get/post/put/delete/patch` 调用逐行计数，并把 `src/presentation/http/routes/tasks-routes.ts` 中 `for (const action of ['pause','cancel'])` 的 `/tasks/:id/${action}` 循环展开为 2 个，结果为 **92 个路由注册，60 个带 Fastify schema，32 个无 schema**（A4 与代理/账本路由续拆仅移动导出路由与注册逻辑，不增删路由）；这是静态普查结果，不是运行时打印。

| 文件（`src/presentation/http/`） | 路由注册 | 带 schema | 无 schema 说明 |
|---|---:|---:|---|
| `routes/auth.ts` | 4 | 1 | `/auth/session`、`/auth/logout`、`/auth/ws-ticket` |
| `routes/glossary-routes.ts` | 13 | 13 | — |
| `routes/ledger-routes.ts` + `routes/ledger/` | 12 | 9 | `/ledger/validate-all` 的 current / jobId 查询与 cancel |
| `routes/nodes-routes.ts` | 3 | 0 | `/nodes` 列表与启停/更新 |
| `routes/ops-routes.ts` | 19 | 8 | 审计、产物、设置、日志等 11 个 |
| `routes/proxy-routes.ts` + `routes/proxy/` | 16 | 12 | `/proxy`、设置、健康检查、挑选 |
| `routes/task-import-routes.ts` | 4 | 3 | `POST /tasks/import-zip` |
| `routes/tasks-routes.ts` | 13（12 字面量 + 1 循环展开为 2） | 12 | `POST /tasks/pause-all` |
| `routes/index.ts` | 1 | 0 | `GET /ws` |
| `server-app.ts` | 2 | 0 | `/health`、`/readyz` |
| `static-web.ts` | 4 | 1 | `/`（302→`/ui`）、`/ui`、`/app` 无 schema；`/web/*` 带 schema |

- 32 个无 schema 端点中 26 个在 `routes/` 目录，6 个为 `/ws`、`/health`、`/readyz`、`/`、`/ui`、`/app`；均为无 query/params/body 校验需求或静态/探针/WS 端点（其中 `/auth/session`、`/auth/logout` 无请求体校验需求）。
- `/health` 恒返回 `{ok:true}`；`/readyz` 通过 `storage.ping()` 检查 SQLite，失败返回 503。`buildServer` 另注册 `onRequest`/`onResponse` 日志钩子、`onSend` 安全响应头、`setErrorHandler`，并在启动时执行 `runCleanup`、每 300000ms 再跑一次，以及 `startWsPush` 与资源压力/事件循环停滞监控。
- **WebSocket `/ws`**：认证开启时先在 `POST /auth/ws-ticket`（需 Bearer 登录令牌）取一次性 ticket（TTL 60s），再用 `/ws?ticket=...` 握手，`src/presentation/http/routes/auth.ts` 的 `preHandler` 只接受 `?ticket=` 并一次性消费；关闭认证（`AUTH_ENABLED=false`）时直接签发。连接建立后服务端先发 `{type:'hello'}`。
- **推送**：`src/presentation/http/ws-push.ts` 每 3000ms 广播 `{type:'progress', tasks, nodes, ts}`（任务与节点状态快照）；日志不随广播下发，走 `GET /logs`。另有任务导入进度、删除等事件即时广播。前端 `web/src/main.ts` 包含取 ticket、建立 WS 与断线重连的代码，但 HEAD `e621eca` 上 `connectWs` 只有定义与重试自引用、没有首次调用，因此浏览器端实际不会主动连接，任务页由 `tasksFallbackPoller`（每 4s，页面可见且有导入/运行中任务时）轮询兜底（静态核对，未做浏览器实测）。**没有 SSE `/events`，也没有断点续传或事件回放**。

## 翻译节点

- 工厂 `src/infrastructure/nodes/factory.ts` 的 `NODE_CTORS` 共 **9 个适配器**：8 个 free（`google-free`、`google-internal`、`mymemory`、`bing`、`alibaba`、`lara`、`lingvanex`、`bilibili`，位于 `src/infrastructure/nodes/free/`）+ `local-llama`（`src/infrastructure/nodes/local/llama-node.ts`）。**没有 paid 适配器**（`paid/` 目录已删）。
- 种子 `src/infrastructure/storage/seeds.ts` 的 `DEFAULT_NODES` 有 **10 行**：上述 9 个实现之外另含 `paid-api`（`type='paid'`，`enabled=0`，无适配器实现，不可用）。`enabled=1` 的默认仅 `google-free`、`google-internal`、`bing`。
- `NodeRegistry`（`src/infrastructure/nodes/registry.ts`）是进程内内存列表，方法 `add/list/enabled/get`；节点启停、优先级等持久化在 SQLite `nodes` 表，由 `src/infrastructure/storage/repositories/nodes.ts` 读写。

## 存储、配置与环境变量

- SQLite 使用 Node 内置 `node:sqlite`（`DatabaseSync`），统一在 `src/infrastructure/storage/`：`db.ts` 打开库并设 `journal_mode=WAL`、`busy_timeout=5000`、`foreign_keys=ON`；`storage.ts` 提供 `ping()`（`SELECT 1`）与关闭时 `wal_checkpoint(TRUNCATE)`；`migrations.ts` 定义 schema；`seeds.ts` 写默认节点；`statement-cache.ts` 缓存预处理语句。
- `migrations.ts` 实际建表 **15 张**：`tasks`、`queue`、`ledger`、`checkpoint`、`nodes`、`audit_log`、`glossary`、`proxy_endpoints`、`proxy_subscriptions`、`proxy_settings`、`entry_versions`、`entry_backups`、`artifacts`、`app_settings`、`glossary_translate_jobs`。其中 `glossary_new` 只是迁移期间重建 `glossary` 的临时表（建完即 `RENAME TO glossary`），不计入表数。
- 仓储层 `src/infrastructure/storage/repositories/` 共 **13 个文件**：`artifacts`、`audit`、`checkpoint`、`entry-backups`、`glossary-jobs`、`glossary`、`ledger`、`nodes`、`proxy`、`queue`、`settings`、`tasks`、`versions`。
- 配置：`config/default.json`（含 profile 相关字段，运行时端口/认证等以 `src/config/env.ts` 为准）+ `src/config/profile-loader.ts`（`loadProfile`）。
- `src/config/env.ts` 用 zod 校验 **19 个环境变量**（启动时 fail-fast，值变化时重解析）：

| 分组 | 变量与默认值 |
|---|---|
| 基础 | `NODE_ENV`=development；`PORT`=62163；`DB_PATH`=data/translate.sqlite；`LOG_PATH`=data/daemon.log；`LOG_LEVEL`（未设时 production=info，其余=debug）；`LOG_MAX_BYTES`=10485760（10MB） |
| 资源压力 | `TRANSLATE_MEM_LIMIT_MB`=2048；`TRANSLATE_MEM_PRESSURE_PCT`=80；`TRANSLATE_MEM_RELEASE_PCT`=65；`TRANSLATE_MEM_HOLD_PCT`=60；`TRANSLATE_LOOP_MEDIUM_MS`=250；`TRANSLATE_LOOP_HIGH_MS`=1000 |
| 认证 | `AUTH_ENABLED`（未设或非 `false` 即开启，只有显式 `false` 关闭）；`ADMIN_USER`=admin；`ADMIN_PASS`=admin（默认凭据仅启动告警） |
| 代理/限流 | `PROXY_ENABLED`=false（仅 `true` 开启）；`TRUST_PROXY`=false（仅 `true` 开启）；`PROXY_IP_RATE_PER_SEC`=10；`PROXY_IP_BURST`=20 |

## Web 前端

- `web/src/` 是 TypeScript 源码：2026-12-22 实测共 **31 个实现 `.ts` 文件 + 2 个 `.d.ts`**（`dom-augment.d.ts`、`globals.d.ts`）。根目录 11 个 `.ts`：`main.ts`、`api.ts`、`api-error.ts`、`auth.ts`、`boot.ts`、`login-view.ts`、`state.ts`、`ui.ts`、`utils.ts`、`async-lifecycle.ts`、`target-lang.ts`；`format/` 5 个：`audit-format.ts`、`download-format.ts`、`log-format.ts`、`node-format.ts`、`proxy-format.ts`；`view/` 5 个：`artifact-view.ts`、`glossary-state.ts`、`retranslate-state.ts`、`review-state.ts`、`task-view.ts`；`pages/` 10 个：`artifacts.ts`、`audit.ts`、`glossary.ts`、`ledger-shared.ts`、`logs.ts`、`nodes.ts`、`proxy.ts`、`retranslate.ts`、`review.ts`、`tasks.ts`。
- `tsconfig.web.json` 开启 `strict: true`，`lib` 含 `DOM`、`DOM.Iterable`，`noEmit: true`；`web/src` 无 `@ts-nocheck`/`@ts-ignore`。
- 构建：`web/vite.config.ts`（root=`web`、base=`/web/`、publicDir=`styles`、outDir=`../dist-web`），输出到仓库根 `dist-web/`（构建产物，勿手改）。
- 服务：`src/presentation/http/static-web.ts` 从 `dist-web/` 提供 `/`（302 到 `/ui`）、`/ui`、`/app` 与 `/web/*` 静态资源（带 ETag/304 与路径越界防护）。

## 质量门禁与测试

- ESLint 以 `eslint.config.mjs` 为准（flat config，`@eslint/js` + `typescript-eslint` 推荐规则，非 type-aware）：
  - **Rule A**：`src/runtime/daemon/*.ts` 与 `src/presentation/http/**/*.ts` 禁止直接调用 `storage.db.prepare`，必须经 `src/infrastructure/storage/repositories/`。
  - **Rule B**：除 `src/infrastructure/storage/**` 外，`src/**/*.ts` 与 `tests/**/*.ts` 禁止 `as unknown` / `as unknown as` 类型逃逸。
  - **Rule C**：daemon/HTTP 文件禁止静态或动态 import `infrastructure/nodes/{free,paid,local}/**` 下的具体节点实现，必须经工厂/注册表。
  - 其他：`src/**/*.ts` 与 `web/src/**/*.ts` 的 `@typescript-eslint/no-explicit-any` 为 error；`linebreak-style: windows` 覆盖 src/tests/web/src/scripts 的 TS、`vitest.config.ts`、`web/vite.config.ts`，以及 `web/index.html`、`web/styles/styles.css`。
- `pnpm lint` = `eslint .` + `tsc -p tsconfig.json --noEmit` + `tsc -p tsconfig.test.json --noEmit` + `tsc -p tsconfig.web.json --noEmit`。
- 后端与前端单测/集成测试：Vitest 在 **2026-12-23 全量运行 109 个测试文件 / 1230 条用例通过（约 23s，含 A1–A4 及代理/账本路由续拆工作树改动）**；用例分布于 `tests/unit/` 与 `tests/integration/`。
- 浏览器回归：`pnpm exec playwright test --list` 为 **13 个 spec / 34 条用例**（`tests/e2e/`）；由 `playwright.config.ts` 与 `scripts/run-e2e-server.mjs` 驱动真实守护进程与页面链路。

## 模块地图

代码路径为 2026-12-23 工作树现实；设计文档为现存文件（历史设计稿以归档锚点表示）。

### presentation（入口适配层）

| 模块 | 代码路径 | 职责 | 设计文档 |
|---|---|---|---|
| HTTP 装配 | `src/presentation/http/server-app.ts` | `buildServer`：Fastify 插件、存储、探针、启动清理、WS 推送、错误处理 | [12-api.md](../design/12-api.md) |
| 认证与 WS 握手 | `src/presentation/http/routes/auth.ts` | 登录、会话探测、退出、Bearer 令牌、WS 一次性 ticket、preHandler | [11-web-ui.md](../design/11-web-ui.md) |
| 任务路由 | `src/presentation/http/routes/tasks-routes.ts` | 任务列表/进度/版本、暂停/继续/取消/暂停全部/删除（暂停与取消为模板循环） | [12-api.md](../design/12-api.md) |
| 任务导出路由 | `src/presentation/http/routes/tasks/tasks-export-routes.ts`、`task-export-helpers.ts` | `GET /tasks/:id/export`（JSON/TXT/ZIP 分发与产物登记）及导出映射/JSON 骨架读取辅助 | [29-zip-import-export.md](../design/29-zip-import-export.md) |
| 任务导入路由 | `src/presentation/http/routes/task-import-routes.ts` | 文件/zip 导入、术语抽取触发、开始运行 | [35-task-import-completion-flow.md](../implementation/35-task-import-completion-flow.md) |
| 术语路由 | `src/presentation/http/routes/glossary-routes.ts`（入口装配）+ `routes/glossary/` 下的 `glossary-crud-routes.ts`、`glossary-change-helpers.ts`、`glossary-translate-routes.ts`、`glossary-term-translator.ts`、`glossary-translate-jobs.ts` | 术语表查询/增删、批量操作、冲突与受影响重译、节点共识翻译、异步翻译任务；入口只负责装配 | [31-glossary-rules.md](../design/31-glossary-rules.md) |
| 账本路由 | `src/presentation/http/routes/ledger-routes.ts`（入口）+ `routes/ledger/` 下的 `ledger-batch-routes.ts`、`ledger-validate-routes.ts`、`ledger-query-routes.ts`、`ledger-entry-routes.ts`、`ledger-backup-helpers.ts` | 入口装配子路由并传入依赖/广播；批量重译/保留、校验任务单飞、条目查询、单条重译/备份恢复/候选与采纳分别下沉，备份审计辅助独立 | [12-api.md](../design/12-api.md) |
| 节点路由 | `src/presentation/http/routes/nodes-routes.ts` | 节点列表、启停/更新 | [33-node-management.md](../design/33-node-management.md) |
| 代理路由 | `src/presentation/http/routes/proxy-routes.ts`（入口）+ `routes/proxy/` 下的 `proxy-state.ts`、`proxy-runtime.ts`、`proxy-core-routes.ts`、`proxy-subscription-routes.ts` | 入口创建状态/运行时并注册；状态快照与持久化、定时 ping/刷新与订阅拉取、核心设置/健康/挑选端点、订阅导入/刷新/删除分别下沉 | [32-proxy-pool.md](../design/32-proxy-pool.md) |
| 运维路由 | `src/presentation/http/routes/ops-routes.ts` + `routes/ops/` 下的 `ops-artifact-routes.ts`、`ops-artifact-helpers.ts`、`ops-settings-routes.ts`、`ops-log-routes.ts` | `ops-routes.ts` 仅注册审计并组装子路由；产物、设置（并发/日志/产物/目标语言/代码片段过滤开关/日志级别）、日志分别下沉到独立模块 | [10-logging-audit.md](../design/10-logging-audit.md) |
| 路由注册与 WS | `src/presentation/http/routes/index.ts`、`ws-push.ts` | 路由总注册、`/ws` 升级、`hello`、每 3s `progress` 快照 | [11-web-ui.md](../design/11-web-ui.md) |
| 静态 Web | `src/presentation/http/static-web.ts` | 从 `dist-web/` 提供 `/ui`、`/app`、`/web/*` | [11-web-ui.md](../design/11-web-ui.md) |
| HTTP/CSV 辅助 | `src/presentation/http/http-helpers.ts`、`audit-csv.ts` | 路由共享辅助、审计 CSV 格式化 | — |
| CLI | `src/presentation/cli/run.ts`、`merge.ts` | 命令行运行与合并导出 | [19-deployment.md](../implementation/19-deployment.md) |

### application（用例服务层）

| 模块 | 代码路径 | 职责 | 设计文档 |
|---|---|---|---|
| 翻译运行 | `src/application/translation/run-translation.ts`（入口）+ `translation/run/` 下的 `run-finalize.ts`、`run-entry-signals.ts`、`run-node-timing.ts` | 单任务运行引擎（批次认领、节点轮换/失败切换、AIMD 爬坡、QA 结果落账本）；`run-finalize.ts` 负责完成后的最终产物生成、产物台账登记、临时文件清理与任务终态广播；入口信号负责成人检测与 code/plain 瞬时路由，节点计时辅助负责节点耗时/占位符/分隔符统计并生成运行快照 | [33-node-management.md](../design/33-node-management.md)、[05-special-text.md](../design/05-special-text.md) |
| 全局预算与压力 | `src/application/translation/global-budget.ts`、`resource-pressure.ts` | 跨任务 FIFO 并发预算；内存/事件循环压力分级 | [20-performance.md](20-performance.md) |
| 失败分类/快照/发送 | `src/application/translation/failure-classifier.ts`、`glossary-snapshot.ts`、`send-text.ts` | 失败归类、术语快照、文本发送辅助 | [33-node-management.md](../design/33-node-management.md) |
| 任务导入 | `src/application/task/task-import-service.ts` | 分片导入、状态机、术语抽取管线 | [35-task-import-completion-flow.md](../implementation/35-task-import-completion-flow.md) |
| 任务上下文与清理 | `src/application/task/task-context.ts`、`cleanup.ts`、`task-name.ts` | `createTaskContext`（`data/work/<id>`、`task.sqlite`、`task.log`，仅测试接线）；任务文件清理 | [06-storage-scale.md](06-storage-scale.md) |
| 调度器 | `src/application/scheduler/scheduler.ts`、`load-tracker.ts`、`types.ts` | 节点优先级/冷却/权重/in-flight；内存 EWMA 节点负载观测 | [33-node-management.md](../design/33-node-management.md) |
| 术语 | `src/application/term/term-service.ts`、`term-normalizer.ts`、`term-consensus.ts`、`candidate-extractor.ts` | 术语抽取、归一、共识与服务 | [31-glossary-rules.md](../design/31-glossary-rules.md) |
| 质量门禁 | `src/application/quality/qa-gate.ts`、`validate-all.ts` | 结构与语义检查、全量校验 | [30-filtering-and-gates.md](../design/30-filtering-and-gates.md) |
| 节点验证 | `src/application/nodes/verifier.ts` | 节点可用性/翻译验证 | [33-node-management.md](../design/33-node-management.md) |
| 代理池 | `src/application/proxy/proxy-pool.ts`、`proxy-subscription-parser.ts` | 全局代理池：健康/延迟、挑选与释放；`proxy-subscription-parser.ts` 是无状态的 Clash YAML / URI / base64 订阅文本解析纯函数，不持有池运行状态 | [32-proxy-pool.md](../design/32-proxy-pool.md) |
| 增量匹配/导出 | `src/application/incremental/matcher.ts`、`export.ts` | 增量继承匹配与已翻译条目筛选导出 | [07-incremental-tasks.md](../product/07-incremental-tasks.md) |
| 队列/场景/格式 | `src/application/queue/queue-service.ts`、`scenario/import-translated.ts`、`format/{txt,zip,export-json}.ts` | 队列服务、已翻译文本导入、TXT/ZIP/JSON 格式化 | [28-txt-format-layer.md](../design/28-txt-format-layer.md)、[29-zip-import-export.md](../design/29-zip-import-export.md) |
| 离线分析 | `src/application/audit/duckdb-export.ts` | `exportLedgerForDuckDb` 纯函数生成 JSONL/SQL；仅单测引用，无 HTTP/CLI 接线 | [21-duckdb.md](21-duckdb.md) |

### domain 与 infrastructure

| 模块 | 代码路径 | 职责 | 设计文档 |
|---|---|---|---|
| 节点端口契约 | `src/domain/translation/node-port.ts` | `TranslationNode` 适配器接口（infra 实现、application 消费） | [33-node-management.md](../design/33-node-management.md) |
| API 校验/手工条目 | `src/domain/translation/api-schemas.ts`、`manual-entry.ts` | 外部 API 响应校验边界、手工条目类型 | [design-23 归档](../audits/design-history-archive.md#design-23) |
| 术语纯函数 | `src/domain/term/{normalize,cluster,term-conflicts,term-matcher}.ts` | 归一、聚类、冲突与匹配 | [31-glossary-rules.md](../design/31-glossary-rules.md) |
| 文本纯函数 | `src/domain/text/special.ts`、`rules.ts` | 特殊文本判定、`TEXT_RULES`/`classifyEntryText` | [05-special-text.md](../design/05-special-text.md) |
| 节点/代理纯逻辑 | `src/domain/nodes/node-update.ts`、`src/domain/proxy/proxy-settings.ts` | 节点更新与代理设置类型/规则 | [32-proxy-pool.md](../design/32-proxy-pool.md) |
| 节点工厂/注册表 | `src/infrastructure/nodes/factory.ts`、`registry.ts` | 9 个适配器组装、内存注册表、presentation 取节点唯一通道 | [33-node-management.md](../design/33-node-management.md) |
| 免费/本地节点 | `src/infrastructure/nodes/free/`（8 个 `*-node.ts`）、`local/llama-node.ts` | google-free/google-internal/mymemory/bing/alibaba/lara/lingvanex/bilibili、local-llama | [33-node-management.md](../design/33-node-management.md) |
| 存储 | `src/infrastructure/storage/{db,storage,migrations,seeds,ledger,queue,checkpoint,statement-cache}.ts`、`repositories/`（13） | SQLite 连接、迁移、种子、仓储 | [06-storage-scale.md](06-storage-scale.md) |
| 代理请求 | `src/infrastructure/proxy/proxy-fetch.ts` | 经代理池的外部请求 | [32-proxy-pool.md](../design/32-proxy-pool.md) |
| 日志 | `src/infrastructure/logging/logger.ts` | pino 单一日志流（stdout + `LOG_PATH` 同步轮转文件） | [10-logging-audit.md](../design/10-logging-audit.md) |

### runtime / config / web / tests

| 模块 | 代码路径 | 职责 | 设计文档 |
|---|---|---|---|
| Daemon 引导 | `src/runtime/daemon/server.ts` | 入口判定、`buildServer`、监听、信号与异常处理 | [19-deployment.md](../implementation/19-deployment.md) |
| 任务运行时容器 | `src/runtime/daemon/task-runtime.ts` | `wsClients`、`broadcast`、`runningTasks`、`taskStopFlags`、`runStats`、导入等待器 | [12-api.md](../design/12-api.md) |
| 清理与崩溃恢复 | `src/runtime/daemon/cleanup-jobs.ts` | `runCleanup`：过期删除、孤儿清理、running→pending、产物/审计/日志保留 | [06-storage-scale.md](06-storage-scale.md) |
| Watchdog | `src/runtime/watchdog/watchdog.ts` | 守护并重启 daemon | [19-deployment.md](../implementation/19-deployment.md) |
| 配置 | `src/config/env.ts`、`profile-loader.ts`、`config/default.json` | 环境变量校验与 profile 装配 | [19-deployment.md](../implementation/19-deployment.md) |
| 前端源码 | `web/src/`（根目录入口/共享模块 + `format/*` + `view/*` + `pages/*`，含 `import-flow.ts`；审校页辅助在 `pages/review/{review-validate,review-edit-dialog}.ts`）、`web/index.html`、`web/vite.config.ts`、`web/styles/` | TS 页面（tasks/nodes/proxy/glossary/review/retranslate/artifacts/audit/logs）；导入/重试/ZIP 导入流程独立在 `import-flow.ts`，格式化/下载与页面状态片段独立分层 | [11-web-ui.md](../design/11-web-ui.md) |
| 前端产物 | `dist-web/`（构建输出） | daemon 静态服务根 | [11-web-ui.md](../design/11-web-ui.md) |
| 后端测试 | `tests/unit/`、`tests/integration/`（含 `http/`、`storage/`、`task/`、`translation/` 等） | 单元与集成测试 | [13-test-cases.md](../implementation/13-test-cases.md) |
| 前端测试 | `tests/unit/web/` | 前端运行时行为、错误归一化与页面视图单测 | [13-test-cases.md](../implementation/13-test-cases.md) |
| 浏览器回归 | `tests/e2e/`（13 spec）、`playwright.config.ts`、`scripts/run-e2e-server.mjs` | Playwright 真实守护进程与页面链路回归 | [13-test-cases.md](../implementation/13-test-cases.md) |

## 功能追溯矩阵

| # | 产品功能 | 设计文档 | 代码模块 |
|---|---|---|---|
| F1 | 多翻译节点翻译引擎：排序、优先级、失败换节点、全部失败才冷却 | [33-node-management.md](../design/33-node-management.md) | `src/application/translation/run-translation.ts`、`src/application/scheduler/`、`src/infrastructure/nodes/factory.ts` |
| F2 | 全局条数批派发：先选代理再按优先级选节点，条数全局公用默认 5 | [33-node-management.md](../design/33-node-management.md) | `src/application/scheduler/`、`src/presentation/http/routes/ops-routes.ts`（`/settings/entry-concurrency`） |
| F3 | 代理池：配置保存只写快照、开跑时应用；订阅参数与自动刷新开关 | [32-proxy-pool.md](../design/32-proxy-pool.md) | `src/application/proxy/proxy-pool.ts`、`src/infrastructure/proxy/proxy-fetch.ts`、`src/presentation/http/routes/proxy-routes.ts` + `routes/proxy/` |
| F4 | 翻译节点管理：UI 可管理、节点测试、排序 | [33-node-management.md](../design/33-node-management.md) | `src/presentation/http/routes/nodes-routes.ts`、`src/application/nodes/verifier.ts`、`web/src/pages/nodes.ts` |
| F5 | 任务生命周期：创建、暂停/继续/取消、进度、版本、回滚选择、删除 | [12-api.md](../design/12-api.md) | `src/presentation/http/routes/tasks-routes.ts`、`src/application/task/`、`web/src/pages/tasks.ts` |
| F6 | 大文件导入异步化：分片进度、导入中禁开跑 | [35-task-import-completion-flow.md](../implementation/35-task-import-completion-flow.md) | `src/application/task/task-import-service.ts`、`src/presentation/http/routes/task-import-routes.ts` |
| F7 | 术语管理：术语表、归一/聚类、术语门禁、纯数字/编号自动标记 | [31-glossary-rules.md](../design/31-glossary-rules.md)、[05-special-text.md](../design/05-special-text.md) | `src/domain/term/`、`src/domain/text/special.ts`、`src/application/term/`、`src/presentation/http/routes/glossary-routes.ts` |
| F8 | 特殊文本处理 | [05-special-text.md](../design/05-special-text.md) | `src/domain/text/special.ts`、`src/domain/text/rules.ts` |
| F9 | 增量翻译与任务场景、基于已有任务完整继承词条状态 | [07-incremental-tasks.md](../product/07-incremental-tasks.md) | `src/application/incremental/`、`src/application/task/` |
| F10 | 多任务隔离 | [本文 · 多任务隔离与共享资源](#多任务隔离与共享资源) | `src/infrastructure/storage/repositories/`（按 `task_id`）、`src/application/task/`、`src/application/translation/global-budget.ts` |
| F11 | 断点续跑（Checkpoint） | [06-storage-scale.md](06-storage-scale.md) | 无 `application/checkpoint`；由 `src/infrastructure/storage/{queue,ledger,checkpoint}.ts`、`repositories/` 持久化，`src/runtime/daemon/cleanup-jobs.ts` 崩溃恢复 |
| F12 | 质量门禁（QA gate）与重译标记 | [30-filtering-and-gates.md](../design/30-filtering-and-gates.md) | `src/application/quality/`、`web/src/pages/review.ts`、`web/src/pages/retranslate.ts` |
| F13 | 日志与审计追溯、日志分批 | [10-logging-audit.md](../design/10-logging-audit.md) | `src/infrastructure/logging/logger.ts`、`src/infrastructure/storage/repositories/audit.ts`、`src/presentation/http/routes/ops-routes.ts`、`web/src/pages/{logs,audit}.ts` |
| F14 | 产物管理：产物列表、下载 `{原文:译文}`、设置 | [11-web-ui.md](../design/11-web-ui.md)、[12-api.md](../design/12-api.md) | `src/presentation/http/routes/ops-routes.ts`、`web/src/pages/artifacts.ts` |
| F15 | Web UI 与认证、全局状态统一、UI 放置（v2/v3） | [11-web-ui.md](../design/11-web-ui.md)、[design-24 归档](../audits/design-history-archive.md#design-24)、[design-25 归档](../audits/design-history-archive.md#design-25) | `web/src/`（`main.ts`、`state.ts`、`ui.ts`、`pages/*`）、`src/presentation/http/routes/auth.ts`、`static-web.ts` |
| F16 | API 契约（含请求校验 schema 与 Swagger） | [12-api.md](../design/12-api.md) | 运行时注册 94 条业务路由（含隐藏的 `/ws`），其余 93 条 OpenAPI 操作均带摘要/标签与请求 schema；文档元数据 `src/presentation/http/swagger.ts`，请求校验 schema 在路由与 `src/domain/translation/api-schemas.ts` |
| F17 | 部署与守护进程（PM2/Docker、watchdog） | [19-deployment.md](../implementation/19-deployment.md) | `src/runtime/daemon/server.ts`、`src/runtime/watchdog/watchdog.ts`、`ecosystem.config.cjs`、`Dockerfile` |
| F18 | 高规模存储策略与离线分析（可选） | [06-storage-scale.md](06-storage-scale.md)、[21-duckdb.md](21-duckdb.md) | `src/infrastructure/storage/`、`src/application/audit/duckdb-export.ts`（仅离线函数，无 HTTP/CLI 接线） |
| F19 | 下载/导出合并（译文合并导出） | [12-api.md](../design/12-api.md) | `src/presentation/cli/merge.ts`、`src/presentation/http/routes/tasks-routes.ts`（`/tasks/:id/export`）、`src/application/format/` |
| F20 | 实时进度推送（服务端 WebSocket，非 SSE；HEAD 客户端缺首次 `connectWs()` 调用，任务页以 4s 轮询兜底） | [11-web-ui.md](../design/11-web-ui.md) | `src/presentation/http/routes/index.ts`（`/ws`）、`src/presentation/http/ws-push.ts`（每 3s `progress`）、`web/src/main.ts`（`connectWs`、`tasksFallbackPoller`） |
| F21 | 简单认证：默认开启（仅 `AUTH_ENABLED=false` 关闭），默认 admin/admin 仅告警；Web 登录页、会话探测、401 回登录页、退出登录，无硬编码凭据 | [11-web-ui.md](../design/11-web-ui.md) | `src/presentation/http/routes/auth.ts`、`src/config/env.ts`、`web/src/auth.ts`、`web/src/login-view.ts`、`web/src/boot.ts` |

## 多任务隔离与共享资源

- **按任务隔离（共享 SQLite 内的 `task_id` 维度）**：`tasks`、`ledger`、`queue`、`entry_versions` 等表都以 `task_id` 归属；`glossary` 主键为 `(term, task_id)`，`task_id=''` 是全局术语行，任务级行按 `task_id` 独立；不自动跨任务提升。
- **任务工作目录**：`src/application/task/task-context.ts` 的 `createTaskContext(baseDir, taskId)` 计算 `workDir = <baseDir>/work/<taskId>`，并返回 `dbPath`（`task.sqlite`）与 `logPath`（`task.log`）；该函数目前只被 `tests/integration/task/task.test.ts` 引用，**主流程并未为每个任务启用独立 SQLite/日志文件**，翻译与状态仍写入共享库 `DB_PATH`（默认 `data/translate.sqlite`）。`cleanup.ts` 与 `cleanup-jobs.ts` 仍会操作/清理 `data/work/<id>` 与任务文件。
- **共享资源**：全局术语库（`glossary` 的 `task_id=''` 行）；`nodes` 表与内存 `NodeRegistry`；全局审计中心 `audit_log`；全局翻译并发预算 `GlobalBatchBudget`；跨任务的节点负载观测 `NodeLoadTracker`（内存 EWMA，进程重启清零）；全局代理池 `ProxyPool`（单一实例注入各次运行）。
- **并发模型**：没有 per-task 独立 worker 进程或线程（`src` 无 `worker_threads`，`child_process` 仅 watchdog 使用）。`run-translation.ts` 在单进程内用 Promise 异步 worker 循环执行批次；每次运行先过自身 AIMD 爬坡 `rampAcquire`，再向共享的 `globalBudget.acquire(taskId, isStopped)` 申请全局名额（FIFO 等待，高压/资源压力期不放行新名额，任务停止可放弃排队），上限取 `min(条目并发设置, 代理启用时的可用端点数)`，随后认领 `queue` 批次并在 `finally` 中 `release()`。`NodeLoadTracker` 只做观测与调度参考；无 per-task 配额，节点 `max_concurrent` 在单次运行的 `Scheduler` 内限制在飞数。
- **状态持久化与崩溃恢复**：状态以 SQLite 为唯一权威存储（WAL 模式）。`src/runtime/daemon/cleanup-jobs.ts` 的 `runCleanup` 在 `buildServer` 启动时执行并每 5 分钟重复：把仍为 `running` 的任务重置为 `pending`，并把该任务 `queue` 中 `claimed` 的行重置为 `pending`（`resetClaimedQueue`），同时清理过期待删任务、孤儿备份/术语、无主任务文件与过期产物/审计/日志；恢复续跑依赖 `ledger`/`queue` 中已持久化的条目状态，`checkpoint` 表与 WAL 只是其中一部分。另有导入任务在路由注册时被标记失败。
- **日志**：单一 `logger.ts` 输出流（stdout + 轮转文件 `data/daemon.log`），任务相关日志通过 `taskId` 字段区分，不存在 per-task 日志文件。
- **实时进度**：服务端 WebSocket `/ws`（`src/presentation/http/routes/index.ts`）与 `ws-push.ts` 每 3s 广播 `{type:'progress', tasks, nodes, ts}` 已存在；认证开启时握手先 `POST /auth/ws-ticket` 取 ticket 再 `/ws?ticket=`。但 `web/src/main.ts` 的 `connectWs` 在 HEAD 上没有首次调用，当前任务页实际由 `tasksFallbackPoller`（每 4s，页面可见且有导入/运行中任务时）轮询兜底（静态核对，未做浏览器实测）。服务端无事件回放、无断点续传，也没有 SSE `/events`。单任务失败/卡住只影响该任务自身运行状态，不终止其他任务或守护进程。

## 注记

- **旧路径换算**：设计稿成文时的 `src/runtime/daemon/*-routes.ts` → `src/presentation/http/routes/*-routes.ts`；`src/runtime/daemon/{static-web,ws-push,http-helpers,routes}.ts` → `src/presentation/http/`（其中路由注册根在 A3 后为 `src/presentation/http/routes/index.ts`）；`src/infrastructure/{config/env,profile/profile-loader}.ts` → `src/config/`；`web/app.js`、`web/js/*` → `web/src/*.ts`（产物 `dist-web/`）；旧 `application/node/node-service.ts` → 现行 `src/application/nodes/verifier.ts` + `routes/nodes-routes.ts`；旧 `application/audit/audit-service.ts` → `repositories/audit.ts` + `routes/ops-routes.ts`。A3 前的 `src/application/node/verifier.ts`、`src/presentation/http/routes.ts`、`web/src/{audit-format,proxy-format,log-format,node-format,download-format,artifact-view,glossary-state,task-view,retranslate-state,review-state}.ts`、`web/src/pages/{retranslate-state,review-state}.ts`、`tests/unit/node/*`、`tests/unit/web/{audit-format,log-format,node-format,proxy-format,artifact-view,glossary-state,retranslate-state,review-state,task-view}.test.ts` 均以本文映射后的现行路径为准。代理/账本路由续拆后，`proxy-routes.ts` 与 `ledger-routes.ts` 保留为依赖装配入口：代理实现在 `routes/proxy/`（状态与运行时在 `proxy-state.ts` / `proxy-runtime.ts`，端点在 `proxy-core-routes.ts` / `proxy-subscription-routes.ts`），账本实现在 `routes/ledger/`（批量、校验、查询、单条操作分别在 `ledger-batch-routes.ts` / `ledger-validate-routes.ts` / `ledger-query-routes.ts` / `ledger-entry-routes.ts`，备份辅助在 `ledger-backup-helpers.ts`）；旧路由文件内行号不再指向端点实现。
- **未落代码/未接线项**：`paid-api` 无适配器实现；QA 门禁已实现但自动修复未实现（未过门禁走重译/人工选择流程）；跨任务术语提升未实现；`duckdb-export.ts` 仅离线函数、无 HTTP/CLI 接线；`task-context.ts` 的 per-task 工作目录未接入主流程；无 per-task worker 进程或线程。
- **历史设计文档**：`design/23`、`24`、`25`、`27`、`28-term-placeholder-probe`、`36` 已归档至 [design-history-archive.md](../audits/design-history-archive.md)（锚点 `design-23` 等）；旧架构审计报告归档至 [architecture-audit-archive.md](../audits/architecture-audit-archive.md)（锚点 `round-4`、`round-5`）。这些历史文本中的旧路径与旧数字不回写修正，一律以本文与源码为准。
- **测试口径**：Vitest 全量为 2026-12-23 本机复跑实测（109 文件 / 1230 用例通过，约 23s，含 A1–A4 及代理/账本路由续拆工作树改动）；`playwright test --list` 为本机复核实测（13 spec / 34 用例）。
