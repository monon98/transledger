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
domain/ (纯逻辑，无 IO)          infrastructure/ (存储、节点适配器、代理、日志、队列)
        ↑            ↗
        └─ 节点端口契约在 domain/translation/node-port.ts，由 infrastructure/nodes 实现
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
- 节点创建统一走工厂：`src/infrastructure/nodes/factory.ts`
  （`createNodeById` / `listNodeIds` / `createNodeRegistry` / `buildNodeAdapterMap`），
  注册表在 `src/infrastructure/nodes/registry.ts`；路由层不再动态 import 具体节点类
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
- Rule C：presentation 禁止动态 import 具体节点类（必须经 factory）。
- 规则作用域覆盖 `src/presentation/http/**`；行尾由 `.gitattributes` 统一为 CRLF
  （`*.ts/*.js/*.mjs/*.json/*.md`，见 ADR-0003）。
