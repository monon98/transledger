# 架构审计 Backlog（t1 · architect）

基线（2026-12-11，工作区 `D:\Code\translate`）：`tsc -p tsconfig.json` / `tsconfig.test.json` 均通过；
`vitest run` 20 文件 171 用例全绿。`src` 共 6362 行；显式 `any` = 0（strict + noUncheckedIndexedAccess +
exactOptionalPropertyTypes 已开启，这是优点，别退化）。本文件为只读审计结论，未改任何代码。

## 规模热点（wc -l）

| 文件 | 行数 | 说明 |
|---|---|---|
| `src/runtime/daemon/routes.ts` | 1553 | 任务 CRUD + 导入引擎 + 翻译运行引擎 + 术语路由，四合一 |
| `web/app.js` | 1603（95KB） | 单文件前端，9 个页面加载器全在里面 |
| `src/runtime/daemon/proxy-routes.ts` | 469 | 15 个代理路由 + 池快照逻辑，已独立 |
| `src/application/proxy/proxy-pool.ts` | 414 | 接口+实现+Clash YAML 解析同文件 |
| `src/domain/term/cluster.ts` | 376 | 纯领域计算，可接受、暂不动 |
| `src/runtime/daemon/server.ts` | 295 | 引导+鉴权+钩子+静态服务+清理任务+WS 推送，职责过载 |
| `src/infrastructure/storage/storage.ts` | 260 | 迁移（~35 条 ALTER）+种子数据，职责混杂 |
| `tests/integration/daemon/task-import.test.ts` | 785 | 唯一的路由层集成测试 |

## P0 — 热路径风险（先修）

1. **proxy-fetch 每请求新建 SQLite 连接** — `src/infrastructure/proxy/proxy-fetch.ts:21`
   `loadProxyConfig()` 在每次 `proxyFetch` 调用时 `new DatabaseSync(dbPath)` + `existsSync` +
   `SELECT * FROM proxy_endpoints`，用完 close。与 `proxy-pool.ts`（路由层池）形成两套代理真相源。
   改法：注入共享 `Storage` 句柄或带失效的短 TTL 缓存；二选一统一到 ProxyPool 一处配置源。
2. **整文件读日志** — `src/runtime/daemon/ops-routes.ts:198`（`GET /logs` 整文件 `readFile`+split+filter）
   与 `src/runtime/daemon/server.ts:255`（WS 每 3 秒整文件读 `LOG_PATH` 只取尾 20 行）。
   日志越大内存/延迟越高。改法：按字节尾部读（`fs/promises` open + 区间 read）或维护尾行环形缓冲。
3. **WS 未鉴权存疑** — `server.ts` preHandler 对 `/ws` 放行（注释称 handler 内校验），
   但 `routes.ts:105` 的 ws handler 直接 `wsClients.add`，未见 token 校验；未授权连接可收广播（含日志尾）。
   需复核并在 upgrade/handshake 时校验，否则移出放行名单。
4. **env 每次访问重解析 zod** — `src/infrastructure/config/env.ts:37` Proxy 的 get 每次调
   `loadEnv()` 全量 `schema.parse(process.env)`，热路径（proxy-fetch、handler）频繁访问。
   改法：按 `process.env` 快照缓存/只解析一次，测试侧保留显式 reload 入口。

## P1 — routes.ts 按域拆分（逻辑不变，逐步验证）

现状所有权：已拆出 `proxy-routes.ts`(469)、`ops-routes.ts`(247)、`ledger-routes.ts`(125)、
`nodes-routes.ts`(38)；但 `routes.ts` 仍独占任务、导入引擎、运行引擎、术语四块，且子模块注册调用
埋在文件深处（nodes 在 1239 行、ledger/ops 在 1504–1507 行），共享 helper 反向定义在 routes.ts 里传给子模块。

推荐顺序（每步 `registerXxxRoutes(ctx)` 接口 + tsc + 全量 vitest，单步可回滚）：

1. **共享 helper 外移** — `routes.ts:73-101` 的 `getSetting/setSetting/getRetentionDays/sanitizeName/
   safeOutputPath/errMsg/rowCount` → 新 `src/runtime/daemon/http-helpers.ts`（settings 类可进 storage 层，见 P1 存储）。
2. **运行态抽成对象（前置条件）** — `routes.ts:69-71,404-465` 的 `wsClients/broadcast/runningTasks/
   taskStopFlags/runStats/importingTasks/importWaiters/whenImportSettled` 抽为 `TaskRuntime` 类/对象
   （如 `src/runtime/daemon/task-runtime.ts`）。不先抽它，拆 run/导入/术语都会互相咬闭包。
3. **导入引擎出 routes** — `runTermExtraction`(`499-622`) + `runTaskImport`(`623-793`) →
   `src/application/task/task-import-service.ts`（依赖注入 storage/broadcast/checkpoint）；
   routes 只留 `POST /tasks` 外壳（794–819）与 `POST /tasks/:id/terms/extract`（820–851）。
4. **翻译运行引擎出 routes** — `POST /tasks/:id/run` 的 handler 本体（852–1242，约 390 行，
   内联实例化 9 个具体节点类，见 `routes.ts:18-27`）→ `src/application/translation/run-translation.ts`；
   节点改走既有的 `NodeRegistry`（`src/infrastructure/nodes/registry.ts`，daemon 目前完全不用它）+ 工厂函数，
   消掉 presentation 层对 infra 具体类的直接依赖。
5. **任务 CRUD 独立** — list/export/progress/retry/retranslate/versions/delete/pause-resume-cancel
   （116–401）→ `tasks-routes.ts`。
6. **术语独立** — glossary 8 个端点（1243–1553）→ `glossary-routes.ts`。注意 `/glossary/batch-delete`
   必须注册在 `/glossary/:term` 之前（现注释已说明），拆分时保持顺序。
7. **注册调用上移** — 3 个子模块注册 + `registerProxyRoutes` 全部提到 `registerRoutes` 开头，
   routes.ts 最终只做组合根（目标 <200 行）。

## P1 — 存储层被旁路（核心边界问题）

- `Storage` 只有 `{ db, close }`（`storage.ts:155`），没有任何仓储封装；路由层直接 SQL 量：
  `routes.ts` 159 处 `prepare`、server 16、proxy-routes 21、ops 10、ledger 18。SQL 与 HTTP 展示逻辑
  焊在一起，存储层实际只是建表脚本。改法：按表建仓储（`tasks/ledger/glossary/settings/proxy/artifacts`
  repo，放 `src/infrastructure/storage/repositories/`，或扩展已有 application 服务模式如 queue/node/audit-service），
  repo 内部做唯一一处类型化行映射后，routes 的 81 处 `as unknown as …` 大半自然消失。
- 迁移：`storage.ts` 的 `createStorage` 内有约 35 条 `try{ ALTER }catch{}` 补丁式迁移 + 种子，
  且 `src/infrastructure/storage/migrations/001_init.sql` 无人引用（死文件）。改法：引入 `PRAGMA user_version`
  版本化迁移清单（顺序数组模块），种子数据拆到独立 seed 模块；删除或真正启用 001_init.sql，二选一。
- `SELECT *` 广泛存在（ledger/nodes/audit/artifacts/glossary/proxy_endpoints 等 15+ 处），列名漂移无编译期保护；
  随仓储化逐表改显式列名。注：`node:sqlite` 的 `DatabaseSync` 本就是同步驱动，不必追异步 DB；
  该优化的是查询次数与 prepared statement 复用（storage 层加 SQL→statement 缓存）。

## P2 — 同步 I/O 分类处置（多数是启动期，仅两处/两类要动）

- **请求路径（必改）**：proxy-fetch（见 P0-1）；其余请求路径已是 async（ops 日志读、server 静态服务、
  routes 导出写文件都用了 `fs/promises`）。
- **定时器路径（建议改 async）**：`server.ts:152-238` 清理任务每 5 分钟同步 `unlinkSync/rmSync/
  readdirSync/statSync/renameSync`，文件多时会卡事件循环。可随 server 拆分时一并换 `node:fs/promises`。
- **启动期（可保留同步，明确豁免）**：`server.ts:21 mkdirSync`、`logger.ts:11 mkdirSync`、
  `proxy-routes.ts:132-133` 的 proxy.json 一次性迁移读、`profile-loader.ts:24`、CLI 一次性读写
  （`presentation/cli/run.ts,merge.ts`）。`duckdb-export.ts` 的 `writeFileSync` 是批处理任务，低优先。

## P2 — 类型逃逸与入参校验

- 显式 `any` 为 0（好）。主要逃逸是 `as unknown as T`：routes.ts 81 次、ops 5、proxy-routes 3、
  ledger 直连 `as {...}` 多处（proxy-routes:73-93 每行一个 setting key 一次 prepare+cast）。
  处置：仓储行映射 + settings 仓储批量读，统一收口到 storage 层一处 cast。
- `JSON.parse` 后直 cast：`routes.ts:186,486,831`（checkpoint data）、`proxy-routes.ts:133`。用 zod schema 校验。
- 入参校验形同虚设：只有 2 处 Fastify schema 且都是 `additionalProperties: true`
  （`routes.ts:794`、`server.ts:48`）；其余全靠 `req.body as {…?: unknown}` + 手动 String()/Number() 兜底。
  zod 已在依赖里（只用在 env），建议给每个 POST 路由配 JSON Schema 或 zod 定义的 schema。
- 零星异味：`routes.ts:534` 读 `globalThis.__config`；`routes.ts:396` 的 `as 'paused'|'cancelled'`
  （应改为动作→状态的类型映射表）；非空断言 `!`（bing-node:36、export.ts:14、routes 的 `batch[0]!`）。

## P2 — 前端 web/app.js（1603 行经典脚本）

- 结构：全局可变状态（`pageState/authToken/importJob/proxyEditing` 等散落 let）+ 9 个页面加载函数同居一文件：
  `loadTasks`(239–378)、`loadGlossary`(379–540)、`loadProxy`(579–798，单函数 ~220 行)、
  `loadReview`(799–936)、`loadRetranslate`(937–1032)、`loadArtifacts/logs/audit` + 导入流程(1116–) + WS/轮询双通道刷新。
- 无模块、无类型、无构建：`index.html:269` 以经典 `<script src="/web/app.js">` 直供，
  `styles.css` 仅 37 行，大量内联 style 与 `onclick`（index.html 多处）。`esc()` 纪律尚可
  （54 次调用对 24 处 innerHTML，抽样均转义），但纯靠自觉、无前端测试兜底。
- 最低成本拆法（零构建链变化）：改 ES modules（`type="module"`），按域拆 `web/js/{api,auth,pages/*,import}`，
  共享状态收进一个 state 模块；是否上 TS+Vite 作为单独决策（牵动 Dockerfile 的 `COPY web`）。
- 服务端静态直供无缓存头：`server.ts` 的 `/web/*` 每请求 `readFile` 无 ETag/Cache-Control，
  可加缓存头或改 `@fastify/static`。

## P2 — server.ts 职责拆分（295 行）

一个 `buildServer` 里塞了：鉴权（令牌/限流/登录端点/preHandler，28–102）、 hooks、安全头、
静态 web、清理任务（138–250）、WS 定时推送（253–269）、关停逻辑。
拆为 `auth.ts`（登录端点+hook，抽成 Fastify plugin）、`web-static` 或静态配置、
`cleanup-jobs.ts`（并入已有 `application/task/cleanup.ts` 的职责域）、推送定时器；
server.ts 只留组装与 listen。安全头/错误处理 hook 保留在组装层即可。

## P3 — 工程化与测试

- 无 ESLint/Prettier（`lint` 脚本实为双 tsconfig 类型检查，`package.json scripts`）。
  建议加 eslint flat config 并用规则固化分层：禁止 routes 层直接 `storage.db.prepare`（仓储化后）、
  禁止 storage 层之外 `as unknown as`。
- 测试覆盖盲区：路由层仅 `task-import.test.ts`（785 行/29 用例）一处集成测试；
  proxy/ops/glossary/ledger/nodes 路由、server 鉴权与清理、web 前端均无测试；
  `tests/perf/**` 被 vitest.config 排除（等于死测试）。每拆一个路由域，先补该域的 inject 路由测试再搬。
- 构建：`tsconfig.json` 开 `declaration+sourceMap` 进生产 dist（189 文件/1.2M，未入库、.gitignore 正常）；
  应用项目可关 declaration。Dockerfile 是标准两阶段 + `.dockerignore` 存在，无大问题；
  前端无压缩/指纹（见前端节，属可选演进）。

## 建议执行顺序一览

P0 四项 → 拆分前置（helper+TaskRuntime）→ 导入/运行引擎出层 → tasks/glossary 路由拆分 →
仓储化（顺带收口类型逃逸与校验）→ server 拆分 → 前端模块化 → lint/补测固化。
每步标准验证：`npx tsc --noEmit`（双配置）+ `npx vitest run` + `npm run build`（现有全绿基线：171 用例）。
