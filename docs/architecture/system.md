# 系统架构（当前代码现实 · post-t12/t7）

本文描述当前仓库的真实结构（Round 3 t12 目录重组 + t7 Web TS/Vite 迁移之后），
供追溯矩阵与模块地图引用。原始设计稿见 [02-architecture.md](02-architecture.md)，
技术路线见 [03-technology-stack.md](03-technology-stack.md)；两者与代码冲突时以代码为准。

## 进程与入口

| 入口 | 源码 | 构建产物 | 启动方式 |
|---|---|---|---|
| Daemon（HTTP 服务） | `src/runtime/daemon/server.ts`（仅引导 + 转出 `buildServer`） | `dist/runtime/daemon/server.js` | `node dist/runtime/daemon/server.js`（`WEB_PORT`/`PORT`，默认 3000） |
| CLI 一次运行 | `src/presentation/cli/run.ts` | `dist/presentation/cli/run.js` | `node dist/presentation/cli/run.js --profile default` |
| CLI 合并导出 | `src/presentation/cli/merge.ts` | `dist/presentation/cli/merge.js` | 按 CLI 参数调用 |

`package.json` 的 `main` 指向 `dist/runtime/daemon/server.js`；`bin` 未定义（非 npm 包分发）。
`build` 脚本 = `tsc -p tsconfig.json && vite build --config web/vite.config.ts`，
另有 `build:web` 只构建前端。tsconfig `declaration: false`、`sourceMap: true`
（无 `.d.ts` 消费者，见 ADR-0004）。

## 分层与依赖方向

```
presentation/ (cli, http)      ← 入口适配：argv 解析 / Fastify 路由 / 静态文件 / WS 推送
        ↓
application/                   ← 用例服务：任务、翻译运行、调度、术语、QA、增量、代理池、审计、队列
        ↓            ↘
domain/ (纯逻辑，无 IO)          infrastructure/ (存储、翻译节点适配器、代理、日志、队列)
        ↑            ↗
        └─ 翻译节点端口契约在 domain/translation/node-port.ts，由 infrastructure/nodes 实现
runtime/ (daemon 引导、watchdog、worker)  ← 组合根之外的进程装配
config/ (env, profile-loader)  ← 环境变量与 profile 装配，被 runtime/presentation 引用
```

- `src/presentation/http/server-app.ts` 是 `buildServer` 装配点（Fastify 实例、插件、路由注册）；
  `src/runtime/daemon/server.ts` 只做引导并启动监听，产物路径保持不变（PM2/Docker 依赖此路径）。
- HTTP 路由按域拆分在 `src/presentation/http/routes/`：
  `auth`、`glossary`、`ledger`、`nodes`、`ops`、`proxy`、`tasks`、`task-import`，
  外加 `routes.ts`（WS）、`static-web.ts`（页面与静态资源）、`ws-push.ts`、`http-helpers.ts`。
  全部 66 个路由注册点中 50 个带 schema（52/68 运行时路由，含模板循环展开），
  剩余为无输入的 GET/POST 与静态/WS 端点（见 traceability.md 注记）。
- 翻译节点创建统一走工厂：`src/infrastructure/nodes/factory.ts`
  （`createNodeById` / `listNodeIds` / `createNodeRegistry` / `buildNodeAdapterMap`），
  注册表在 `src/infrastructure/nodes/registry.ts`；路由层不再动态 import 具体翻译节点类
  （ESLint Rule C）。

## Web 前端（t7 后）

- 源码：`web/src/`（TypeScript，`main.ts` 为入口，含 `api/auth/state/ui/utils` 与 `pages/*`；
  单文件以 `// @ts-nocheck` 务实迁移，无 DOM lib，`tsconfig.web.json` 放宽严格项）。
- 入口 HTML：`web/index.html`（`<script src="/src/main.ts">`，样式 `/web/styles.css`）。
- 构建：`web/vite.config.ts`（root=`web`，base=`/web/`，publicDir=`web/styles`，
  outDir=`../dist-web`，即仓库根 `dist-web/` 单一输出）。
- 服务：daemon 经 `src/presentation/http/static-web.ts` 从 `dist-web/` 提供 `/ui`、`/app`、`/web/*`；
  Dockerfile 运行时镜像 `COPY --from=build /app/dist-web ./dist-web`。
- 注意：实际输出是仓库根 `dist-web/`，而非 t13 建议的 `web/dist/`（D1 的偏离，见 ADR-0002）。

## 存储与配置

- SQLite 存储层在 `src/infrastructure/storage/`（`ledger.ts`、`queue.ts`、`migrations.ts`、
  `seeds.ts`、`statement-cache.ts` 与 `repositories/`）；死文件 `migrations/001_init.sql` 已删除，
  schema 以 `migrations.ts` 为准。
- 配置：`config/default.json` + `src/config/profile-loader.ts` profile 装配；
  环境变量 `PORT`、`DB_PATH`、`AUTH_ENABLED`、`ADMIN_USER`、`ADMIN_PASS` 由 `src/config/env.ts` 读取。
- 部署：`ecosystem.config.cjs`（PM2）、`Dockerfile`（多阶段）；重复的 `ecosystem.config.js` 已删除。

## 质量门禁（与 ESLint 配置对应）

- Rule A：application 禁止 import infrastructure（端口在 domain 层）。
- Rule B：禁止 `as unknown as` 双重断言逃逸（`src/domain/translation/api-schemas.ts` 为豁免边界）。
- Rule C：presentation 禁止动态 import 具体翻译节点类（必须经 factory）。
- 规则作用域覆盖 `src/presentation/http/**`；行尾由 `.gitattributes` 统一为 CRLF
  （`*.ts/*.js/*.mjs/*.json/*.md`，见 ADR-0003）。

## 历史索引（原 design.md）（合并自 `docs/architecture/design.md` · Round4 文档整合）

## 翻译文本程序 · 设计文档（索引）

本项目设计文档已按职责拆分至 [`docs/`](../README.md) 目录。本文件为索引。

### 文档入口

- [docs/README.md](../README.md) — 文档中心与目录
- [docs/00-overview.md](../product/00-overview.md) — 概述、目标、术语
- [docs/01-product-requirements.md](../product/01-product-requirements.md) — 产品需求清单（PRD）
- [docs/02-architecture.md](02-architecture.md) — 架构分层与图
- [docs/03-technology-stack.md](03-technology-stack.md) — 技术栈与路线
- [docs/33-node-management.md](../design/33-node-management.md) — 翻译节点管理（统一）
- [docs/05-special-text.md](../design/05-special-text.md) — 特殊文本处理
- [docs/06-storage-scale.md](06-storage-scale.md) — 存储策略（高规模）
- [docs/07-incremental-tasks.md](../product/07-incremental-tasks.md) — 增量翻译与任务场景
- [docs/31-glossary-rules.md](../design/31-glossary-rules.md) — 术语管理规则（统一）
- [docs/09-multi-task-isolation.md](../product/09-multi-task-isolation.md) — 多任务隔离
- [docs/10-logging-audit.md](../design/10-logging-audit.md) — 日志与审计追溯
- [docs/11-web-ui.md](../design/11-web-ui.md) — Web UI 与认证
- [docs/12-api.md](../design/12-api.md) — API 契约
- [docs/13-test-cases.md](../implementation/13-test-cases.md) — 测试用例
- [implementation/19-deployment.md](../implementation/19-deployment.md) — 部署与守护进程
- [architecture/adr/README.md](adr/README.md) — 决策与确认记录
- [docs/33-node-management.md](../design/33-node-management.md) — 调度与翻译节点管理（统一，见上）
- [docs/17-lessons-from-old.md](17-lessons-from-old.md) — 旧版经验与避坑
- [docs/32-proxy-pool.md](../design/32-proxy-pool.md) — 代理池（统一）
- [docs/19-deployment.md](../implementation/19-deployment.md) — 部署与守护进程
- [docs/19-future-optimizations.md](../product/19-future-optimizations.md) — 未来优化
- [docs/20-performance.md](20-performance.md) — 性能与压测
- [docs/21-duckdb.md](21-duckdb.md) — DuckDB 离线分析
- [docs/31-glossary-rules.md](../design/31-glossary-rules.md) — 术语抽取流程（统一，见上）
- [docs/23-translation-failure-proxy-subscription.md](../design/23-translation-failure-proxy-subscription.md) — 翻译失败处理与代理池/订阅增强

### 确认状态

所有 8 项确认事项已记录于 [architecture/adr/README.md](adr/README.md) 并已落地实现。
