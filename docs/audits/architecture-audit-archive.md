# 架构审计与产品历史归档（合并版）

本文件由 Round4 文档整合将 audits 下 4 份审计报告与 product/26、27 两份历史文件糅合而成，原文件删除。按时间顺序保留原文（标题已降级），最新结论以 Round4 审计（t1）与 architecture/system.md 为准。

# audits/ · 审计层

历次架构审计与分析报告。均为历史记录：文中的代码路径（`src/runtime/daemon/*`、旧 `web/**` JS 等）
为成文时状态，不回写修正；当前路径换算见 [../architecture/traceability.md](../architecture/traceability.md) 注记。

| 文档 | 职责 |
|---|---|
| [architecture-audit-backlog.md](architecture-audit-archive.md) | 架构审计 Backlog（待办池） |
| [architecture-audit-round2.md](architecture-audit-archive.md) | Round 2 审计：对 HEAD `a04e8b6` 复验 backlog |
| [architecture-audit-round3.md](architecture-audit-archive.md) | Round 3 审计：对 HEAD `a159ba2` 复验（含 §8 目录结构审计与目标树，t12/t14 的依据） |
| [domain-layer-and-web-separation-analysis.md](architecture-audit-archive.md) | t13 分析：domain 层必要性（保留但收缩）与 web src/output 分离程度（D1；实际落位见 ADR-0002） |


---

## 附录：architecture-audit-backlog.md（合并自 `docs/audits/architecture-audit-backlog.md`）

## 架构审计 Backlog（t1 · architect）

基线（2026-12-11，工作区 `D:\Code\translate`）：`tsc -p tsconfig.json` / `tsconfig.test.json` 均通过；
`vitest run` 20 文件 171 用例全绿。`src` 共 6362 行；显式 `any` = 0（strict + noUncheckedIndexedAccess +
exactOptionalPropertyTypes 已开启，这是优点，别退化）。本文件为只读审计结论，未改任何代码。

### 规模热点（wc -l）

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

### P0 — 热路径风险（先修）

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

### P1 — routes.ts 按域拆分（逻辑不变，逐步验证）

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

### P1 — 存储层被旁路（核心边界问题）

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

### P2 — 同步 I/O 分类处置（多数是启动期，仅两处/两类要动）

- **请求路径（必改）**：proxy-fetch（见 P0-1）；其余请求路径已是 async（ops 日志读、server 静态服务、
  routes 导出写文件都用了 `fs/promises`）。
- **定时器路径（建议改 async）**：`server.ts:152-238` 清理任务每 5 分钟同步 `unlinkSync/rmSync/
  readdirSync/statSync/renameSync`，文件多时会卡事件循环。可随 server 拆分时一并换 `node:fs/promises`。
- **启动期（可保留同步，明确豁免）**：`server.ts:21 mkdirSync`、`logger.ts:11 mkdirSync`、
  `proxy-routes.ts:132-133` 的 proxy.json 一次性迁移读、`profile-loader.ts:24`、CLI 一次性读写
  （`presentation/cli/run.ts,merge.ts`）。`duckdb-export.ts` 的 `writeFileSync` 是批处理任务，低优先。

### P2 — 类型逃逸与入参校验

- 显式 `any` 为 0（好）。主要逃逸是 `as unknown as T`：routes.ts 81 次、ops 5、proxy-routes 3、
  ledger 直连 `as {...}` 多处（proxy-routes:73-93 每行一个 setting key 一次 prepare+cast）。
  处置：仓储行映射 + settings 仓储批量读，统一收口到 storage 层一处 cast。
- `JSON.parse` 后直 cast：`routes.ts:186,486,831`（checkpoint data）、`proxy-routes.ts:133`。用 zod schema 校验。
- 入参校验形同虚设：只有 2 处 Fastify schema 且都是 `additionalProperties: true`
  （`routes.ts:794`、`server.ts:48`）；其余全靠 `req.body as {…?: unknown}` + 手动 String()/Number() 兜底。
  zod 已在依赖里（只用在 env），建议给每个 POST 路由配 JSON Schema 或 zod 定义的 schema。
- 零星异味：`routes.ts:534` 读 `globalThis.__config`；`routes.ts:396` 的 `as 'paused'|'cancelled'`
  （应改为动作→状态的类型映射表）；非空断言 `!`（bing-node:36、export.ts:14、routes 的 `batch[0]!`）。

### P2 — 前端 web/app.js（1603 行经典脚本）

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

### P2 — server.ts 职责拆分（295 行）

一个 `buildServer` 里塞了：鉴权（令牌/限流/登录端点/preHandler，28–102）、 hooks、安全头、
静态 web、清理任务（138–250）、WS 定时推送（253–269）、关停逻辑。
拆为 `auth.ts`（登录端点+hook，抽成 Fastify plugin）、`web-static` 或静态配置、
`cleanup-jobs.ts`（并入已有 `application/task/cleanup.ts` 的职责域）、推送定时器；
server.ts 只留组装与 listen。安全头/错误处理 hook 保留在组装层即可。

### P3 — 工程化与测试

- 无 ESLint/Prettier（`lint` 脚本实为双 tsconfig 类型检查，`package.json scripts`）。
  建议加 eslint flat config 并用规则固化分层：禁止 routes 层直接 `storage.db.prepare`（仓储化后）、
  禁止 storage 层之外 `as unknown as`。
- 测试覆盖盲区：路由层仅 `task-import.test.ts`（785 行/29 用例）一处集成测试；
  proxy/ops/glossary/ledger/nodes 路由、server 鉴权与清理、web 前端均无测试；
  `tests/perf/**` 被 vitest.config 排除（等于死测试）。每拆一个路由域，先补该域的 inject 路由测试再搬。
- 构建：`tsconfig.json` 开 `declaration+sourceMap` 进生产 dist（189 文件/1.2M，未入库、.gitignore 正常）；
  应用项目可关 declaration。Dockerfile 是标准两阶段 + `.dockerignore` 存在，无大问题；
  前端无压缩/指纹（见前端节，属可选演进）。

### 建议执行顺序一览

P0 四项 → 拆分前置（helper+TaskRuntime）→ 导入/运行引擎出层 → tasks/glossary 路由拆分 →
仓储化（顺带收口类型逃逸与校验）→ server 拆分 → 前端模块化 → lint/补测固化。
每步标准验证：`npx tsc --noEmit`（双配置）+ `npx vitest run` + `npm run build`（现有全绿基线：171 用例）。


---

## 附录：architecture-audit-round2.md（合并自 `docs/audits/architecture-audit-round2.md`）

## 架构审计 Round 2（t1 · architect）— 对 HEAD `a04e8b6` 复验 backlog

基线（2026-12-11，工作区 `D:\\Code\\translate`，HEAD `a04e8b66d16ce9ba6c612275e2bde89231cb8aec`
"refactor: modularize daemon routes and web client, optimize hot paths"）：

- 验证基线仍全绿：`npx tsc -p tsconfig.json --noEmit` = 0，`npx tsc -p tsconfig.test.json --noEmit` = 0，
  `npx vitest run` = **20 文件 / 171 用例全过**（perf 被排除，见 §8）。
- 本文件只交付审计结论（`docs/architecture-audit-round2.md` 这一个文档），未改任何生产代码。
- 判定词：**CONFIRMED** = 在 HEAD 上仍成立；**PARTIAL** = Round 1 做了一部分、剩余部分仍成立；
  **DONE** = Round 1 已关闭；**REFUTED** = backlog 原述在 HEAD 上不成立/已被后续工作覆盖。
- Round 1 已做、经复验属实的（不再重复列为待办，但其"半成品"部分单列）：glossary 路由拆出
  （`src/runtime/daemon/glossary-routes.ts` 339 行）、前端改 ES module 并抽 `web/utils.js`(112) /
  `web/apm.js`(56)、env 解析缓存、`proxy-fetch` 复用 SQLite 句柄、存储层事务化 + 索引 + `user_version` 戳 +
  幂等 `close`。`src` 显式 `any` 仍为 **0**（strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes 在），优点未退化。

### 规模快照（HEAD）

| 文件 | 行数 | 备注 |
|---|---|---|
| `web/app.js` | 1504（91KB） | Round 1 前 1603；页面加载器仍全同居一文件 |
| `src/runtime/daemon/routes.ts` | 1253 | Round 1 前 1553（glossary 拆出约 300 行）；仍含任务 CRUD + 导入引擎 + 运行引擎 |
| `src/runtime/daemon/proxy-routes.ts` | 469 | 15 路由，未变 |
| `src/runtime/daemon/glossary-routes.ts` | 339 | Round 1 新增 |
| `src/runtime/daemon/server.ts` | 295 | 与 Round 1 前同数，零拆分 |
| `src/infrastructure/storage/storage.ts` | 274 | 迁移逻辑仍内嵌 `createStorage` |
| `src/runtime/daemon/ops-routes.ts` | 247 | 与 Round 1 前几乎同数（日志整读仍在） |
| `src/runtime/daemon/ledger-routes.ts` | 125 | 未变 |
| `web/utils.js` / `web/apm.js` | 112 / 56 | Round 1 新增的唯二前端模块 |

---

### 1. P0-2 整文件读日志 — **CONFIRMED**（两处都在，且第三处同病）

1. **WS 定时推送** `src/runtime/daemon/server.ts:251-264`：每 3 秒 `readFile(env.LOG_PATH,'utf8')`
   整文件读入后 `content.split('\\n').slice(-20)` 只取尾 20 行广播。日志越大、每 3 秒的分配/延迟越高；
   10MB 轮转（`server.ts:226-239`，仅在每 5 分钟的清理任务里）只能兜底到 ~10MB 量级，轮转失败/间隔内仍全量读。
2. **GET /logs** `src/runtime/daemon/ops-routes.ts:198-246`：先 `readFile(env.LOG_PATH,'utf8')`（:206）
   整文件 `split`，再在内存里做 date 过滤(:208-221)、`q` 搜索(:222-223)、level 过滤(:224-235)、
   offset/limit 与 tail 切片(:236-241)；无参时也先全读再 `slice(-100)`(:238-240)。
3. **POST /logs/refresh**（同文件 :189-196，backlog 未单列）：同样整文件 `readFile` 只为数 `lines.length`。

改法（不变）：`fs/promises` open + 按字节区间读尾部 / 按日期定位区间的 tail-read 共享 helper，
三处共用；过滤型查询（date/q/level）至少先按尾部字节窗口或分块流式扫，避免整文件进内存。

### 2. P0-3 WS 未鉴权 — **CONFIRMED（已坐实，不是存疑）**

精确链路（HEAD）：

1. `src/runtime/daemon/server.ts:75-83` 的 `preHandler`：`authEnabled` 时对 `/health`、`/ui`、`/app`、
   `/web/*`、`/auth/login` 放行，并额外 **`if (req.url === '/ws') return; // websocket 在 handler 内校验 token`（:78）**。
2. handler 内并无校验：`src/runtime/daemon/routes.ts:106-115` 的 `app.get('/ws', {websocket:true}, (socket) => …)`
   直接 `wsClients.add(socket)`、发 `hello`、挂 close/error——没有 token、Authorization、query 或 Origin 任何检查。
   `wsClients`（:69）与 `broadcast`（:70-73）是无差别广播集合。
3. 广播内容含敏感尾部：`server.ts:251-261` 每 3 秒以 `{type:'progress', tasks, nodes, logs}` 广播，
   其中 `logs` 是 §1 的日志尾 20 行（任务 id、节点、报错信息都在内），`tasks` 含全部任务 id/profile/status。
4. 前端 `web/app.js` 以裸 `new WebSocket(wsProto + '//' + location.host + '/ws')` 连接，不带任何凭据
   （浏览器 WebSocket 本来也不能设 Authorization 头——修复须用一次性 ticket / 短时 query token / cookie，
   不能指望补个 header）。这也意味着前端当前连接方式在开启鉴权的环境下本就可以裸连成功。

**影响边界（需在修复单中写明）**：`AUTH_ENABLED=false` 时全站 HTTP 也无鉴权，属部署明示选择，不算此 bug；
bug 是 **`AUTH_ENABLED=true` 时 HTTP 401 而 WS 绕过**。服务监听 `0.0.0.0`（`server.ts:274`），
若部署面不只本机回环，属 P0；仅本机使用则降为 P1，但结论不变：注释承诺的"handler 内校验"不存在。

**测试盲区对位**：现有 auth 用例 `tests/integration/daemon/task-import.test.ts:767-784` 只测了
`GET /tasks` 无 token → 401、错密码登录无 token、正确 token → 200、`/health` 放行；WS 仅以 fake handler
捕获方式出现（:66），**直连握手的未授权拒绝用例不存在**。修复时必须补一条真实 WS 握手用例
（无 ticket → 升级被拒；带有效 ticket → 收到广播）。

### 3. P0-1 / P0-4 — **PARTIAL（Round 1 已做主体，两条 t10 非阻塞 memo 均成立）**

- **P0-1 proxy-fetch 每请求新建连接**：主体已修——`src/infrastructure/proxy/proxy-fetch.ts` 现有模块级
  `cachedProxyDb` 按 `dbPath` 复用 `DatabaseSync` 句柄（`getProxyDb`），不再每请求 open/close/self-close。
  仍有两个尾巴：(a) 它仍是**自己的第二个 DatabaseSync 句柄**（非注入共享 `Storage`），且每次 `proxyFetch`
  仍走 `loadProxyConfig()` 做 3 条 prepare + `SELECT * FROM proxy_endpoints`（含 SELECT *，见 §5）——
  "两套代理真相源"只解了连接开销，没解数据源统一；(b) 见 memo-2。
- **P0-4 env 每访问重解析**：主体已修——`src/infrastructure/config/env.ts` 现按 `ENV_KEYS` 快照比对缓存
  （`cachedEnv`/`cachedSource`，约 :27-50），`process.env` 相关键未变则不重复 `schema.parse`，测试动态改 env 仍可触发重解析。
- **memo-1（t10）env 缓存同对象引用可变性**：**成立，非阻塞**。`loadEnv()` 直接返回同一 `cachedEnv` 对象，
  Proxy get 返回 `loadEnv()[prop]`；`envChanged()` 只比对 `process.env` 快照，不检测返回对象被写。
  任何 `env.PORT = …` 式赋值（当前 `src` 内 grep 无此种写入点）会静默改坏全局缓存并对所有后续读者生效，
  且测试侧对象污染会跨用例泄漏。建议：缓存冻结（`Object.freeze(parsed)`）或返回浅拷贝；成本一行。
- **memo-2（t10）proxy-fetch inode-替换后句柄陈旧**：**成立，非阻塞**。`getProxyDb` 的缓存键只有
  `dbPath` 字符串 + `existsSync`；若 DB 文件被**替换为新文件**（删后重建、备份恢复、整文件替换），
  路径仍存在且字符串相同，缓存的 `DatabaseSync` 仍指向已被替换的旧 inode，后续读到旧库直至进程重启
  （仅当路径消失 `existsSync` 失败时才关句柄失效）。建议：缓存打开时的 (dev, ino) 或文件 mtime/size 并定期复核，
  与 memo-1 一并记入 Round 2 的"顺手收口"清单，不单独立项。

### 4. routes.ts 剩余拆分 — **CONFIRMED（glossary 一项 DONE，其余全在原地）**

`routes.ts` 现 1253 行、15 条路由，仍独占任务 CRUD + 导入引擎 + 翻译运行引擎：

- **共享 helper 未外移**：`getSetting/setSetting/getRetentionDays/sanitizeName/safeOutputPath/errMsg/rowCount`
  仍在 `routes.ts:74-102`，并以 deps 形式传给子模块（ops 的 `OpsRouteDeps`、nodes 的 `sanitizeName`）。
  无 `http-helpers.ts`。**CONFIRMED**。
- **TaskRuntime 未抽（拆分前置条件未满足）**：无 `task-runtime.ts`；运行态仍是散落闭包变量——
  `wsClients:69`、`broadcast:70-73`、`runningTasks:405`、`taskStopFlags:407`、`runStats:409`、
  `importingTasks:422`、`importWaiters:424`、`whenImportSettled:425-436`，且有相当一部分声明在
  CRUD handlers（:117-401）**之后**，靠"handlers 在注册完成后才被调用"躲过 TDZ。**CONFIRMED**，
  且这是第 5/6 项拆分的先行条件，不抽它后续拆分会互相咬闭包。
- **导入引擎未出 routes**：`runTermExtraction`（:500 起）与 `runTaskImport`（:624 起）仍内嵌，
  `POST /tasks` 外壳在 :795、术语提取外壳在 :821。**CONFIRMED**。
- **翻译运行引擎未出 routes**：`POST /tasks/:id/run` handler 本体 :853 至 :1238 约 385 行，
  在 :891-899 内联 `new` 了 9 个具体节点类（Google/GoogleInternal/Alibaba/Bilibili/Bing/Lara/Lingvanex/
  MyMemory/LocalLlama），:944 还有 `new GoogleFreeNode()` 兜底；daemon 层对 NodeRegistry 的使用 grep 为 **0**，
  presentation 层仍直依赖 infra 具体类。**CONFIRMED**。
- **任务 CRUD 未独立**：list(:117)/export(:149)/progress(:184)/retry-failed(:202)/retranslate-marked(:222)/
  versions(:245)/retranslate-entries(:279)/版本选择(:312,:327)/delete(:333)/pause-resume-cancel 动作路由(:394)
  仍全在 `routes.ts`。**CONFIRMED**。注意 :394 的动作路由与 :397 的 `as 'paused'|'cancelled'` 逃逸在同一处（见 §6）。
- **glossary 已独立（DONE）**：`glossary-routes.ts` 8 条路由，`/glossary/batch-delete`（:37）
  仍注册在 `/glossary/:term`（:52）之前，顺序约束 comment 在 :36；Round 2 上移注册时必须保持该顺序。
- **注册调用仍埋在文件尾部**：proxy 已在开头（:104），但 nodes(:1240)、glossary(:1242)、ledger(:1244)、
  ops(:1247) 四个注册仍在文件末尾；`routes.ts` 远未成为 backlog 目标的 <200 行组合根。**CONFIRMED（proxy 一项已上移）**。

### 5. 存储层旁路 — **CONFIRMED（计数已更新；仓储层与版本化迁移均未落地）**

- `Storage` 接口仍只有 `{ db, close }`（`storage.ts:158-161`），`src/infrastructure/storage/` 下**无 repositories/ 目录**；
  已有的分层执行者只有零散的 queue/ledger/checkpoint 小服务（`queue.ts`/`ledger.ts`/`checkpoint.ts` 共约 165 行），
  路由层直连 SQL 仍是主体。`prepare(` 调用计数（src+web 全量 **262**；daemon 层合计 **229**）：

  | 文件 | prepare |
  |---|---|
  | `src/runtime/daemon/routes.ts` | 132 |
  | `src/runtime/daemon/glossary-routes.ts` | 29（Round 1 从 routes 拆出） |
  | `src/runtime/daemon/proxy-routes.ts` | 21 |
  | `src/runtime/daemon/ledger-routes.ts` | 18 |
  | `src/runtime/daemon/server.ts` | 16 |
  | `src/runtime/daemon/ops-routes.ts` | 10 |
  | `src/runtime/daemon/nodes-routes.ts` | 3 |

  （另：`node-service.ts` 7、`queue.ts` 6、`storage.ts` 自身 6 等非路由层直连点在仓储化时一并定界。）
- **`SELECT *` 仍 22 处**：ops-routes 6（audit/artifacts 多处）、glossary 2、ledger-routes 2、proxy-routes 2、
  `storage/ledger.ts` 2、audit-service 2、node-service 2、nodes-routes 1、routes 1（`GET /tasks` :120）、
  proxy-fetch 1、duckdb-export 1。列漂移无编译期保护的结论不变，随逐表仓储化改显式列名。
- **迁移仍为补丁式（计数口径订正）**：`storage.ts` 内 `ALTER TABLE` 文本出现 **22 次**；展开 for-loop 的列清单后，
  实际尝试执行的补丁约 **32 条**（nodes 4 列循环 + last_failure_type、glossary 的 task_id 主键升级整表重建 +
  count/normalized_key/cluster_id/source、ledger 4 列、tasks 3 列、queue 3 列、proxy_endpoints 4 列循环、
  proxy_subscriptions 5 列循环 + id、artifacts 4 列循环），全部 `try{ db.exec(ALTER…) }catch{}` 吞错，
  每次启动无条件全跑（现已包在 `BEGIN/COMMIT` 事务内，异常回滚——这点 Round 1 已改善）。
  **`PRAGMA user_version` 只是戳、不是门**：:258-260 仅在为 0 时写 `=1`，从不读取它来决定跳过哪些迁移；
  种子数据 `DEFAULT_NODES`（:169-180）与两条 app_settings 种子（:250-251）仍内嵌 `createStorage`。**CONFIRMED**。
- **死文件 `001_init.sql` 仍死**：`src/infrastructure/storage/migrations/001_init.sql`（1810 字节）在 src/tests 中
  grep 引用为 **0**，与内嵌 `MIGRATION_SQL` 双写漂移风险仍在。处置二选一：删除，或真正启用为版本化清单的第 1 号。
- 正面增量（已确认在 HEAD）：建表 SQL 带全索引、整段迁移单事务、`close` 幂等 + wal_checkpoint/optimize。
  这些不改变"无仓储层 + 无版本门"的结论。

### 6. 同步 I/O、类型逃逸与入参校验 — **CONFIRMED（三块均未收口；仅 proxy-fetch 一处已修，见 §3）**

- **同步清理 I/O 未改 async**：`server.ts` 的 `runCleanup`（:138-241）仍全同步：`existsSync/unlinkSync`（:152）、
  `rmSync`（:155）、`readdirSync`（:178）、`unlinkSync`（:184）、产物清理 `unlinkSync`（:208）、
  日志轮转 `statSync/renameSync/unlinkSync`（:232-236）；函数虽是 `asyncizer` 外壳（`await import('node:fs')`），
  内层全是 Sync 调用，照样阻塞事件循环。启动时 `await runCleanup()`（:244）+ 每 5 分钟 `setInterval`（:248）。
  服务内 Sync FS 调用合计 16 处。启动期豁免项（`server.ts:21 mkdirSync` 等）维持不变。**CONFIRMED**。
- **`as unknown as` 仍 111 处**（src+web）：routes.ts **67**（backlog 原 81，glossary 拆走后下降）、
  glossary-routes **14**、ops 5、proxy-routes 3、server 3、proxy-fetch 3，其余在 ledger/audit/node/checkpoint/
  queue/storage 与 CLI。显式 `any` 仍 0。仓储行映射一次收口的主张不变。
- **`JSON.parse` 后直 cast 仍在**：routes.ts 共 4 处 `JSON.parse`，其中 checkpoint 数据
  `JSON.parse(String(r.data)) as CheckpointData`（:487、:832）与 config 读取（:536）无 schema 校验。
- **零星异味四项全在**：`globalThis.__config` 读取在 `routes.ts:535`
  （以 `(globalThis as unknown as Record<…>).__config` 形式，普通 grep `globalThis.__config` 会漏）；
  `status as 'paused' | 'cancelled'` 在 :397；运行引擎内非空断言 `batch[0]!` 在
  :910,911,913,916,918,921,926,940,941,1183 共 10 处；proxy-routes 的 proxy.json 迁移读未变。
- **入参校验仍形同虚设**：全 `src` 只有 **2 处** Fastify schema（`routes.ts:795` 的 POST /tasks 与
  `server.ts:48` 的登录），且都是 `additionalProperties: true`——其中 POST /tasks 甚至没有 `properties`。
  daemon 层共 **61 条路由**（routes 15 + proxy 15 + ops 15 + glossary 8 + ledger 5 + nodes 3），
  其余全部靠 `req.body as {…?: unknown}` + 手动 `String()/Number()` 兜底（如 ops 产物 POST :124-148、
  各 settings POST :168-186）。zod 已在依赖里（现仅用于 env）。**CONFIRMED**，且每条路由迁出时应就地配 schema，
  不再单独立项补校验（顺序见 §9）。

### 7. server.ts 职责与前端单体 — **server CONFIRMED；前端 PARTIAL**

**server.ts（295 行，一行未拆）**：单个 `buildServer` 内仍塞着——登录端点（:48，含限流状态机 :49-66）、
令牌表与清理定时器（:28-37,:69-73）、`preHandler` 鉴权与豁免名单（:75-83，含 §2 的 /ws 豁免）、
onResponse/onSend 安全头 hook（:85-95）、统一错误处理（:98-103）、`/health`/`/ui`/`/app` 与 `/web/*`
静态服务（:104-133；`/web/*` 每请求 `readFile`，**无 ETag/Cache-Control**，:126）、
`runCleanup` 五段清理（:138-241，见 §6）、WS 3 秒推送定时器（:251-264）、关停与 main（:266-294）。
拆 `auth` plugin / `cleanup-jobs` / 静态服务的 backlog 方案原样有效；其中 auth 拆分须与 §2 的 WS ticket 机制一起做，
不能先拆再改。

**前端（1504 行）**：Round 1 已完成的：`index.html:269` 改 `<script type="module">`、抽出 `utils.js`
（esc/formatBytes/状态文案等 112 行）与 `apm.js`（authToken/ensureAuth/api/downloadWithAuth 56 行）、
全局可变状态收成 `pageState` 对象（`app.js:6`）。**仍在 `app.js` 的单体余量**：
`loadNodes:85`、`loadTasks:119`、`loadGlossary:266`、`loadAudit:428`、`loadLogs:441`、
`loadProxy:466`（到 `loadReview:686` 前约 220 行）、`loadReview:686`、`loadRetranslate:824`、
`loadArtifacts:920`，以及 :966 之后至文件尾约 540 行的 `loadAll`/导入流程/WS 与轮询双通道；
`let termScopeFilter/pageSizes/logsPageSize/proxyEditing` 等散装状态仍在文件头。
`index.html` 的内联 `style=` 与 `onclick` 仍广泛存在（仅剩 :24-25 两处 onclick 较显眼，其余以内联样式为主），
`styles.css` 仍 37 行。`esc()` 纪律复验：94 次 `esc(` 调用对 24 处 `innerHTML`（backlog 原 54 次，
Round 1/utils 抽取后更高），抽样均转义——此条维持"靠自觉、无前端测试"（见 §8）。
结论：**最低成本拆法不变**——按域拆 `web/js/pages/*` ES module + state 模块，零构建链；
是否上 TS+Vite 仍为独立决策（牵动 Dockerfile 的 `COPY web`）。

### 8. 工程化与测试 — **CONFIRMED（lint 规则零落地；测试盲区需按新证据订正）**

- **无 ESLint/Prettier**：仓库无 eslint/prettier 配置文件，`package.json` 的 `lint` 脚本实为双 tsconfig
  类型检查。backlog 建议的规则（禁 routes 层直连 `storage.db.prepare`、禁 storage 层外 `as unknown as`）
  在仓储化完成前只能先对增量代码开绿灯、存量文件豁免，顺序见 §9。**CONFIRMED**。
- **测试盲区订正（backlog 原述需修正）**：backlog 说"路由层仅 task-import.test.ts 一处集成测试，
  proxy/ops/glossary/ledger/nodes 路由均无测试"——HEAD 复验为**部分已覆盖**：
  `tests/integration/daemon/task-import.test.ts`（785 行/29 用例）现已通过真实 `buildServer` + `inject`
  覆盖：glossary batch-delete 顺序（:557）、proxy settings（:582）、`/logs` 的 q+level 过滤（:624）与
  date 含 pino JSON 行（:738）、auth 401/登录发令牌（:767）、export 格式（:676）等。
  **剩余盲区精确化为**：无以域命名的独立路由测试文件（grep `registerGlossary/registerOps/registerProxy/
  registerLedger/registerNodes` 于 tests 为 0）；无 **WS 握手鉴权**用例（见 §2，伪 handler 捕获绕过握手层）；
  无 server 级用例（静态 `/web/*`、清理任务、登录限流的 429 路径、token 过期）；**前端零测试**
  （`web/*.js` 在 tests 中引用为 0）。`tests/perf/**`（2 文件，basic 4 用例 + bench 空壳）仍被
  `vitest.config` 的 `exclude: ['tests/perf/**']` 排除 = 死测试，处置：修好纳入或删除，二选一。
- **生产 dist 声明**：`tsconfig.json` 仍开 `declaration: true` + `sourceMap: true`，本地 `dist` 192 文件/1.2M，
  已被 `.gitignore` 正确忽略（未入库）。应用项目关 declaration 属一行配置的卫生项，Round 2 顺手关掉即可，不单独立项。

### 9. Round 2 执行顺序（建议；每步沿用既有验证标准）

标准验证（每步）：`npx tsc -p tsconfig.json --noEmit` + `npx tsc -p tsconfig.test.json --noEmit` +
`npx vitest run`（171 基线）+ `npm run build`。步骤间单提交可回滚；路由拆分步必须"先补该域 inject 用例再搬代码"。

1. **WS 鉴权修复（P0，独立小步，先行）**：握手时校验一次性/短时 ticket（登录签发，前端连接 URL 携带），
   无效拒绝升级；删除 `preHandler` 的 `/ws` 豁免注释依赖（改为校验通过才放行，与 HTTP 同源 auth 逻辑共用）；
   补真实 WS 握手用例（无 ticket 被拒、带 ticket 收到 progress）。理由：这是唯一影响"未授权可读日志尾"的项，
   且后续 server.ts auth 拆分依赖其机制定型。
2. **日志 tail-read（P0）**：抽共享尾读 helper（字节区间读 + 可选日期定位），替换 §1 三处
   （WS 推送 :251-264、GET /logs、POST /logs/refresh）；WS 推送在流量大时改为增量偏移读。
   与 1 无依赖，可并行；完成后 GET /logs 的 q/level/date 过滤在窗口内做，语义不变（保持现有测试 :624/:738 绿）。
3. **TaskRuntime 抽取（拆分前置，必先行）**：把 §4 所列八个运行态量收进 `task-runtime.ts`
   （`wsClients/broadcast/runningTasks/taskStopFlags/runStats/importingTasks/importWaiters/whenImportSettled`），
   `registerRoutes` 改为构造 runtime 后下发；顺手外移共享 helper 到 `http-helpers.ts`
   （`sanitizeName/safeOutputPath/errMsg/rowCount/getSetting/setSetting/getRetentionDays`，后三者归属 storage 层时一并定）。
4. **导入引擎出层**：`runTermExtraction`+`runTaskImport` → `src/application/task/task-import-service.ts`
   （注入 storage/runtime/checkpoint），routes 只留 `POST /tasks` 与术语提取外壳；inspected 用例在 task-import.test.ts:1-556 不得变红。
5. **翻译运行引擎出层**：`POST /tasks/:id/run` 本体 → `src/application/translation/run-translation.ts`，
   节点实例化改走 NodeRegistry + 工厂（消 :891-899 的 9 处直 `new` 与 presentation→infra 直依赖）；
   `batch[0]!` 等 10 处非空断言在此步随代码搬移一并收口（批次非空由调度层契约保证并显式校验）。
6. **tasks CRUD 独立 + 注册上移**：list/export/progress/retry/retranslate/versions/delete/动作路由（现 :117-401）
   → `tasks-routes.ts`；四个子模块注册全部上移到 `registerRoutes` 开头（不动 glossary 的
   batch-delete 先于 :term 的内域顺序）；目标 `routes.ts` <200 行只剩组合根（WS 端点本身可随 runtime 一并归位）。
7. **存储仓储层 + 版本化迁移（大步，可按表分片并入 4-6）**：按表建 repo（tasks/ledger/glossary/settings/
   proxy/artifacts/audit），repo 内唯一类型化行映射后删各文件 `as unknown as`（目标：daemon 层 229 处 `prepare`
   全部收进 repo/app 服务，`SELECT *` 22 处改显式列）；迁移改 `PRAGMA user_version` 驱动的顺序清单模块
   （现 :258-260 的戳升级为真正的门），种子拆出，`001_init.sql` 删除或启用二选一。
   随 4-6 每域搬移时同步配该域 repo 接口，避免二次搬运。
8. **入参校验与 Response 类型收口（随每域拆分就地做，不单独立项）**：每个 POST/PUT/DELETE 配 JSON Schema
   （zod 定义 → Fastify schema），`additionalProperties` 默认收紧（登录端点 :48 与 POST /tasks :795 先行试点）；
   `JSON.parse` 三处 cast（:487/:832/:536）加 zod 校验；`routes.ts:535` 的 `globalThis.__config` 改显式配置注入；
   :397 的动作→状态改类型映射表。
9. **server.ts 拆分 + async 清理**：`auth.ts`（登录/令牌/preHandler，Fastify plugin，须在第 1 步机制定型后做）、
   `cleanup-jobs.ts`（`runCleanup` 搬出并全改 `fs/promises`，并入 `application/task/cleanup.ts` 职责域）、
   静态服务加 Cache-Control/ETag（或换 `@fastify/static`）；`server.ts` 只留组装与 listen。
10. **前端页面模块拆分**：`web/js/{api,auth,pages/*,import}` ES module 按域拆 `loadXxx`，散装 `let` 状态收进
    state 模块；`index.html` 内联样式逐步收进 `styles.css`。TS+Vite 与否仍为独立决策，不在此步默认捆绑。
11. **固化（贯穿性，最后收口）**：ESLint flat config 分层规则（存量豁免名单、增量绿灯）；
    补 §8 所列测试盲区（WS 握手鉴权、登录限流、cleanup/static、每域独立路由测试、前端最低限度的冒烟）；
    perf 测试修好纳入或删除；`tsconfig` 关 `declaration`。另带两条 memo 顺手项：env 缓存对象冻结/拷贝、
    proxy-fetch 以 (dev,ino,mtime) 复核失效缓存句柄。

### 附：判定汇总

| backlog 项 | HEAD 复验 |
|---|---|
| P0-1 proxy-fetch 每请求新建连接 | **PARTIAL** — 句柄复用已修；第二真相源 + 每请求 3 prepare 未收（§3）；memo-2 成立 |
| P0-2 整文件读日志 | **CONFIRMED** — WS 3s 整读 / GET /logs 整读 / POST /logs/refresh 整读（§1） |
| P0-3 WS 未鉴权 | **CONFIRMED** — preHandler 豁免 + handler 零校验 + 无凭据可收日志尾广播（§2） |
| P0-4 env 重解析 | **PARTIAL** — 快照缓存已修；memo-1 同对象可变风险成立（§3） |
| routes helper 外移 / TaskRuntime / 导入引擎 / 运行引擎 / tasks CRUD / 注册上移 | 全部 **CONFIRMED** 未做（§4） |
| glossary 独立 | **DONE**（Round 1），batch-delete 顺序保持（§4） |
| 存储仓储层 / SELECT * / 版本化迁移 / 001_init.sql 死文件 | **CONFIRMED**（user_version 仅戳未用为门，§5） |
| 同步 cleanup I/O | **CONFIRMED** 未改 async（§6） |
| 类型逃逸 111 处 / JSON.parse 直 cast / globalThis.__config / batch[0]! / as 状态字面量 | **CONFIRMED** 全在（§6） |
| 入参校验（仅 2 schema 且 additionalProperties:true） | **CONFIRMED**，61 条 daemon 路由中仅 2 条有 schema（§6） |
| 前端单体 | **PARTIAL** — ES module + utils/apm 已抽，9 加载器 + 导入流仍在 app.js（§7） |
| server.ts 职责拆分 | **CONFIRMED** 295 行未拆（§7） |
| ESLint/分层规则 | **CONFIRMED** 未落地（§8） |
| 测试盲区（原述：路由层仅一文件） | **订正** — 该文件已覆盖多域 inject；真盲区 = WS 握手鉴权 / 限流 / cleanup·静态 / 前端零测 / perf 死测（§8） |
| prod dist declaration/sourceMap | **CONFIRMED** 仍开，仅卫生项（§8） |


---

## 附录：architecture-audit-round3.md（合并自 `docs/audits/architecture-audit-round3.md`）

## Round 3 Architecture Audit — re-verification of Round 2 leftovers vs HEAD a159ba2

- Baseline commit: `a159ba21c13e7c79a9c17ef8fde3be7c49165063` (`a159ba2`)
- Scope of this document: audit only. No production code was changed for Round 3 item (t1); the sole intended change is this file.
- Method: fresh textual census over tracked files (`git ls-files`, 203 tracked files) + ESLint JSON output (`npx eslint . -f json`) + route-registration scan of `src/runtime/daemon/*.ts`. Counts below are reproduced from those runs, not carried over from Round 2.
- Baseline re-verified green at audit time: `npx tsc -p tsconfig.json --noEmit` exit 0; `npx tsc -p tsconfig.test.json --noEmit` exit 0; `npx vitest run` = **25 test files / 206 tests passed**. Matches the Round 2 closing baseline exactly.

### Whole-repo lint at a159ba2 (context for items 1, 2, 6)

`npx eslint .` → **188 warnings, 0 errors**, split exactly:

| Rule / source | Count |
|---|---:|
| Rule B — type escapes (`as unknown` / `as unknown as`) outside `src/infrastructure/storage/**` | 44 (43 in `src` + 1 in tests) |
| Rule C — dynamic `import()` of concrete infrastructure | 27 |
| Rule A — direct `db.prepare` in daemon route files | **0** |
| `no-unused-vars` in `web/**` | 117 |
| **Total** | **188** |

All three custom rules are still configured as `warn` (`eslint.config.mjs`); promotion to `error` is a Round 3 task gated on the counts below reaching zero.

---

### 1. Rule C — dynamic-import violations in glossary/ledger routes: CONFIRMED, 27 sites

| File | Sites | Lines | Shape |
|---|---:|---|---|
| `src/runtime/daemon/glossary-routes.ts` | 19 | 102, 106–114, 177–185 | Two duplicated `adapterMap` constructions (translate-single handler ~L97 and translate-all handler ~L169), each dynamically importing 9 node classes; `google-free` appears twice (L102 + inside the map) |
| `src/runtime/daemon/ledger-routes.ts` | 8 | 74–81 | One `adapterMap` in translate-candidates handler, 8 classes (no LocalLlama) |

Notes for the fix task:

- There are **no static Rule C imports**; every violation is a runtime `import()` of `src/infrastructure/nodes/{free,local}/*.js` from the presentation layer.
- `NodeRegistry` exists at `src/infrastructure/nodes/registry.ts` but is only a collection (`add` / `list` / `enabled` / `get`, 18 lines) — it has **no factory / create-by-id**. Wiring the routes through it therefore requires adding a factory (e.g. `createNodeById(id)` / `buildDefaultRegistry()`) in infrastructure and injecting it, not merely swapping imports. The two duplicated maps in glossary-routes are the main de-duplication win.
- Constructor shapes are heterogeneous (some nodes take config/deps), so the factory must preserve per-class construction used today; verify against each node's constructor before promoting the rule.

### 2. `as unknown as` census: 46 occurrences / 45 lines in `src` (Round 2 closed at 45 *lines*)

The Round 2 figure "45 in src" is a **line** count. Fresh textual census: **46 occurrences on 45 lines** — the difference is `src/application/translation/run-translation.ts:307`, which carries two casts on one line.

#### 2a. By file (occurrences)

| File | Count |
|---|---:|
| `src/application/translation/run-translation.ts` | 19 |
| `src/application/task/task-import-service.ts` | 7 |
| `src/infrastructure/proxy/proxy-fetch.ts` | 3 |
| `src/infrastructure/storage/statement-cache.ts` | 2 |
| `src/infrastructure/storage/ledger.ts` | 2 |
| `src/infrastructure/storage/migrations.ts` | 2 |
| `src/application/node/node-service.ts` | 2 |
| `src/application/audit/audit-service.ts` | 1 |
| `src/application/proxy/proxy-pool.ts` | 1 |
| `src/infrastructure/nodes/free/alibaba-node.ts` | 1 |
| `src/infrastructure/nodes/free/lara-node.ts` | 1 |
| `src/infrastructure/nodes/free/lingvanex-node.ts` | 1 |
| `src/infrastructure/nodes/free/mymemory-node.ts` | 1 |
| `src/infrastructure/storage/queue.ts` | 1 |
| `src/presentation/cli/merge.ts` | 1 |
| `src/presentation/cli/run.ts` | 1 |
| **Total** | **46 occurrences / 45 lines** |

Of these, 7 occurrences are inside `src/infrastructure/storage/**` (ledger 2 + migrations 2 + queue 1 + statement-cache 2), where Rule B explicitly permits them. The 39 occurrences outside storage are all flagged by ESLint.

#### 2b. Bare `as unknown` (Rule B visible, not part of the 46)

| Site | Form |
|---|---|
| `src/application/task/task-import-service.ts:80` | `as unknown` |
| `src/infrastructure/nodes/free/bing-node.ts:74` | `as unknown` |
| `src/infrastructure/nodes/free/google-internal-node.ts:41` | `as unknown` |
| `src/infrastructure/nodes/free/google-node.ts:26` | `as unknown` |
| `src/application/task/task-import-service.ts:81` (×2) | `as unknown[]` — **not** matched by the Rule B selector (`TSUnknownKeyword` does not fire inside `TSArrayType`) |
| `src/infrastructure/nodes/free/google-internal-node.ts:46` | `as unknown[]` — same selector blind spot |

Total `as unknown` tokens in `src` = 46 + 4 + 3 = **53**. ESLint Rule B sees 43 in `src` (39 `as-as` + 4 bare) + 1 in `tests/integration/daemon/schema-validation.test.ts:47` = 44. The three `as unknown[]` sites are invisible to the current rule and should be fixed (or the selector widened) before Rule B is promoted to error, otherwise promotion silently blesses them.

#### 2c. `run-translation.ts` casts (19 of the 39 non-storage `as-as`)

Lines 77, 99, 116, 119, 226, 246, 256, 259, 277, 290, 293, 307 (×2), 322, 334, 337, 399, 407, 417. The dominant shape is `storage.db.prepare(...).get/all(...) as unknown as Row` — i.e. the application service talks to SQLite directly and casts rows, bypassing `src/infrastructure/storage/repositories/*`. Fixing these properly means routing those reads through repositories with typed row mappers (storage layer), which also removes the Rule A smell in the application layer (see §8, finding D-4); a purely cosmetic cast-removal would leave the layering problem intact.

#### 2d. `batch[0]!` x10: CONFIRMED, all in one file

`src/application/translation/run-translation.ts` lines **108, 109, 111, 114, 116, 119, 124, 138, 139, 381** — exactly 10 `batch[0]!` non-null assertions. (Other `[0]!` sites exist outside this scope and are not counted here: `src/domain/term/normalize.ts:138` `dp[0]!`, `bing-node.ts:34,36`, plus test files.) With `noUncheckedIndexedAccess` on, each `batch[0]!` is a runtime crash if the batch is empty; the fix task should replace them with an explicit emptiness guard/early-return rather than a different assertion.

### 3. Route validation census: CONFIRMED 28 validated; total is 66 (not 67)

Counting `app.get/post/delete/put/patch(...)` registrations in `src/runtime/daemon/*.ts` (including the template-literal registration loop at `tasks-routes.ts:294`, `app.post(\`/tasks/:id/${action}\`)`):

- **Total registrations: 66** (25 GET + 41 non-GET). The Round 2/task figure of 67 is off by one; no 66th+ registration exists in the daemon sources — the discrepancy is a prior counting artefact. False positives excluded: `.get('google-free')` on a `Map` in glossary-routes.
- **Validated (`schema:` present in the registration options): 28** — unchanged from Round 2.
- **Unvalidated: 38** = 24 GET + 14 non-GET.

Validated by file: auth 1, glossary 5, ledger 3, nodes 2, ops 4, proxy 11, task-import 2. Zero-schema files: `tasks-routes.ts` (0 of 10), `routes.ts` (`/ws`), `server.ts` (`/health`), `static-web.ts` (all 3).

**All 24 GET routes are unvalidated** (params/querystring never schema-checked):
`GET /glossary`, `GET /ledger`, `GET /nodes`, `GET /audit`, `GET /audit/export`, `GET /artifacts`, `GET /artifacts/:id`, `GET /artifacts/:id/download`, `GET /settings/artifacts`, `GET /settings/entry-concurrency`, `GET /settings/logs`, `GET /logs`, `GET /proxy`, `GET /proxy/settings`, `GET /ws`, `GET /health`, `GET /ui`, `GET /app`, `GET /web/*`, `GET /tasks`, `GET /tasks/:id/export`, `GET /tasks/:id/progress`, `GET /tasks/:id/versions`, `GET /tasks/:id/retranslate-entries`.

Unvalidated non-GET (14): `DELETE /glossary/:term`, `POST /glossary/:term/retranslate-affected`, `POST /ledger/:taskId/:idx/translate-candidates`, `DELETE /artifacts/:id`, `POST /logs/refresh`, `POST /proxy/health`, `POST /proxy/pick`, `POST /tasks/:id/terms/extract`, and the `tasks-routes.ts` mutations (`retry-failed`, `retranslate-marked`, `versions/:versionId/select`, `versions/:idx/clear-selection`, `DELETE /tasks/:id`, plus the `/tasks/:id/${action}` loop).

Note for the validation task: for GET routes the missing schema is `params`/`querystring`, not `body` — most handlers currently hand-parse `req.query`/`req.params` with ad-hoc casts (the `import('fastify').FastifyRequest<{...}>` inline generics). Schema completion and those casts should be done together.

### 4. `tsconfig` declaration/sourceMap vs dist consumers: NO consumer exists

- `tsconfig.json`: `declaration: true`, `sourceMap: true`, `outDir: dist`, `rootDir: src`, `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes`.
- `dist/` (git-ignored, present on disk) contains 88 `.js` + 88 `.d.ts` + 88 `.js.map`.
- Nothing consumes the declarations: `package.json` has **no `types`, no `exports`, no `bin`**, and `main: dist/index.js` is **stale** — there is no `src/index.ts` and `dist/index.js` does not exist (the real entry is `dist/runtime/daemon/server.js`). The runtime image (`Dockerfile`) copies all of `dist/` including the `.d.ts`/`.map` files.
- Recommendation: `declaration: false` (revisit only if this ever becomes a published library), keep `sourceMap` only if production stack traces are wanted — otherwise `false` too; and either fix `main` to the real entry or delete the field. This is a one-line tsconfig change plus `package.json` cleanup; it should not gate on anything else.

### 5. EOL: 123 LF / 77 CRLF / 3 mixed; no `.gitattributes` — policy decision required

Byte-level census over all 203 tracked text files (blob content):

| Class | Count |
|---|---:|
| LF-only | 123 |
| CRLF-only | 77 |
| Mixed | 3 |
| Binary / empty | 0 |

Mixed files: `docs/11-web-ui.md` (10 lone LF / 35 CRLF), `docs/18-proxy-pool.md` (4 / 121), `tests/results/verification-alibaba.md` (14 / 2).

There is **no `.gitattributes`** (`git check-attr text eol` → `unspecified` for sampled files) and no repo-level `core.autocrlf`/`core.eol` setting, so the current split is purely historical: older `src` files are CRLF (e.g. `run-translation.ts`, `task-import-service.ts`, `nodes/free/*`, scheduler) while newer files are LF (most docs, `presentation/cli/*`, watchdog, worker, newer domain files). Editors/agents that normalize on save therefore produce whole-file churn diffs.

Recommendation (Round 3 EOL task): add `.gitattributes` with `* text=auto eol=lf` (explicit `binary` markers for any future binary assets), then renormalize in a **dedicated commit** that contains no other change, ideally before the directory restructure (§8) so move diffs stay readable. Do not fold renormalization into functional commits.

### 6. Web unused imports: CONFIRMED 117 warnings (all in `web/**`)

`npx eslint web -f json` filtered to `no-unused-vars` = **117**. By file:

| File | Count | Dominant pattern |
|---|---:|---|
| `web/js/pages/audit.js` | 16 | unused page-boilerplate imports |
| `web/app.js` | 13 | `todayStr, statusZh, failureTypeZh, isNoTranslateStatus, reviewStatusOf/Zh, statusBadge, downloadWithAuth, parseTxtEntries` + locals `_ , fileName, btn, done` |
| `web/js/pages/nodes.js` | 13 | boilerplate + `state, pager` |
| `web/js/pages/logs.js` | 12 | boilerplate |
| `web/js/pages/retranslate.js` | 12 | boilerplate + unused catch params `e` ×3 |
| `web/js/pages/glossary.js` | 11 | boilerplate + `kindLabel` |
| `web/js/pages/proxy.js` | 11 | boilerplate |
| `web/js/pages/artifacts.js` | 9 | boilerplate |
| `web/js/pages/tasks.js` | 8 | boilerplate |
| `web/js/pages/review.js` | 7 | boilerplate + catch `e` |
| `web/js/auth.js` | 3 | `_` placeholders |
| `web/js/api.js` | 2 | `_getToken, currentToken` |

Pattern: every page module imports the same `utils.js`/`state.js`/`api.js`/`ui.js` bundle (Round 1/2 modularization copied the import lists) and uses only a subset. Cleanup is mechanical per file; the TS migration (§7) will surface the same list as compiler diagnostics, so doing the JS cleanup first (or letting t7 absorb it) is equivalent — but the 117 must reach zero before `no-unused-vars` can be promoted for `web/**`. Non-import leftovers (`_`, `e`, `kindLabel`, `selMark`, `ctx`) need case-by-case removal, not just import-line edits.

### 7. TS+Vite decision status: NO decision note exists; in-repo docs still say "no Vite"

Fresh search over tracked docs/code for "Vite":

- Current-state docs assert the opposite of migration: `docs/00-overview.md:46`, `docs/03-technology-stack.md:9,20,36`, `docs/11-web-ui.md:4`, `docs/15-decisions.md:5` all state native HTML/JS, **non-React/Vite, no build chain**, served from `/web/*`.
- The decision was explicitly deferred twice: `docs/architecture-audit-backlog.md:108` and `docs/architecture-audit-round2.md:190,247` ("是否上 TS+Vite 仍为独立决策，牵动 Dockerfile 的 `COPY web`").
- `PLAN.md:9,217` still describes a React/Vite plan — stale, contradicts the shipped UI (see §8, D-6).
- `package.json` has no `vite` dependency; `pnpm-workspace.yaml` contains only build-approval settings (`dangerouslyAllowAllBuilds`, `onlyBuiltDependencies: [esbuild]`) — no workspace packages, no Vite.

So as of a159ba2 there is no decision record to implement against; Round 3 t7 *is* the decision+implementation. This audit's only input to t7 is the recommended target web layout in §8.4 (per task contract, web internal layout ownership sits with t7). Whichever way t7 lands, `docs/03`, `docs/11`, `docs/15` and `PLAN.md` must be updated in the same change, and the served-path contract in §8.3 must be preserved or updated atomically.

---

### 8. Directory structure audit (NEW)

#### 8.1 Current tree (tracked files only)

```
src/                                                        (88 .ts + 1 .sql)
  application/   analytics audit checkpoint incremental node pipeline proxy
                 quality queue scenario scheduler task term translation
  domain/        glossary quality ratelimit term text translation
  infrastructure/
    config/env.ts          profile/profile-loader.ts
    logging/logger.ts      proxy/proxy-fetch.ts
    nodes/registry.ts      nodes/free/* (8) nodes/local/llama.ts nodes/paid/paid-api.ts
    storage/  db ledger migrations queue seeds statement-cache storage checkpoint .ts
              migrations/001_init.sql      repositories/* (11 files)
  presentation/
    api/                   <- EMPTY directory (untracked, nothing tracked beneath it)
    cli/  merge.ts run.ts  <- the ONLY tracked presentation code
  runtime/
    daemon/  server.ts auth.ts routes.ts *-routes.ts (glossary ledger nodes ops
             proxy task-import tasks) static-web.ts ws-push.ts http-helpers.ts
             cleanup-jobs.ts task-runtime.ts        (15 files)
    watchdog/watchdog.ts   worker/worker.ts
web/             index.html app.js(775 lines) utils.js apm.js(3-line shim) styles.css
                 js/{api,auth,state,ui}.js  js/pages/{9 page modules}.js
tests/           setup.ts
                 unit/{audit,frontend,incremental,node,proxy,quality,scenario,
                       scheduler,term,text,translation}/
                 integration/{checkpoint,daemon,storage,task}/
                 results/verification-*.md (9 generated reports, tracked)
docs/            00–27 numbered .md (two "19-" files) + 04-modules/ (9) + README
                 + architecture-audit-{backlog,round2}.md        (41 files)
scripts/         verify-nodes.ts
config/          default.json  profiles/default.json
root             DESIGN.md PLAN.md README.md Dockerfile docker-compose.yml
                 ecosystem.config.js AND ecosystem.config.cjs (duplicate pair)
                 eslint.config.mjs tsconfig.json tsconfig.test.json
                 vitest.config.ts pnpm-workspace.yaml .github/workflows/ci.yml
                 .gitignore .dockerignore
```

`src/presentation/api/` is an empty, untracked directory — `git ls-files src/presentation` returns only the two CLI files. On-disk but untracked/ignored workspace dirs: `data/`, `dist/`, `work/`, `old/`, `.pnpm-store/` (all git-ignored) and `tmp/`, `tmp_run/`, `.orchestrator/` (**not** in `.gitignore`; currently empty so `git status` stays clean by luck).

#### 8.2 Findings vs full-stack Node/Fastify conventions

- **D-1 Presentation layer is split across two roots.** HTTP routes, auth, static serving and WS live in `src/runtime/daemon/*`, while only CLI lives in `src/presentation/`. A reader (or a Fastify scaffold convention) expects routes/bootstrap under presentation; `runtime/daemon` mixes bootstrap (`server.ts` listen), presentation (routes/static/ws) and app-wiring (`task-runtime.ts`, `cleanup-jobs.ts`) in one flat folder.
- **D-2 No top-level `config/` code home.** Env parsing is `src/infrastructure/config/env.ts`, profile loading is `src/infrastructure/profile/profile-loader.ts`, and runtime JSON data is root `config/`. Code-config and data-config are in different conventions; `config/default.json` is additionally read by a hard relative path (`task-import-service.ts`) — see §8.3.
- **D-3 `runtime/` is a mixed bag.** Daemon (HTTP presentation + bootstrap), watchdog (standalone script process) and worker are siblings with no shared "runtime" concern; conventionally these are entrypoints. Only the daemon entrypoint path is load-bearing (§8.3).
- **D-4 Layering leak (not a move, a wiring fix):** application services (`run-translation.ts`, `task-import-service.ts`) call `storage.db.prepare(...)` directly (Rule A only polices `daemon/*`, which is clean at 0). The restructure should not paper over this; route those reads through `storage/repositories/*` as part of the §2c cast removal.
- **D-5 Tests mirror by feature, not by src path, and contain generated output.** `tests/unit/<feature>` / `tests/integration/{daemon,task,storage,checkpoint}` loosely echo src areas but there are no paths mirroring `src/{application,domain,infrastructure,presentation,runtime}`; several src areas have no direct unit counterpart (e.g. most `application/*` services, `infrastructure/nodes/*` beyond verifier, `runtime/daemon` HTTP surface is covered only via `integration/daemon/*`). `tests/results/verification-*.md` (9 files) are generated reports tracked in git: 8 written by `scripts/verify-nodes.ts`, and `verification-mock.md` is (re)written by its own test (`tests/unit/node/verification-report.test.ts:14-21` writes to `tests/results/`). Generated artifacts inside `tests/` will keep producing noise diffs.
- **D-6 Root clutter & duplicates.** `DESIGN.md` and stale `PLAN.md` (React/Vite plan, superseded by shipped native UI) sit at root instead of `docs/`. `ecosystem.config.js` and `ecosystem.config.cjs` are a duplicate pair differing only in `DB_PATH`/`max_memory_restart`; with `"type": "module"` in package.json the `.js` file's `module.exports` is the wrong format — `.cjs` is the safe keeper (verify PM2 loads it, then delete `.js` and fix the README reference). `.dockerignore` has a stray `.data` line next to `data`. `.gitignore` lacks `tmp/`, `tmp_run/`, `.orchestrator/`.
- **D-7 Dead file.** `src/infrastructure/storage/migrations/001_init.sql` (69 lines) has **zero code references** — migrations actually run from the inline `MIGRATION_SQL` string in `migrations.ts`. The `.sql` file is a stale duplicate snapshot; delete it or make it the single source (decision for the restructure task; deleting is the low-risk option since nothing reads it).
- **D-8 Web assets have no build/output separation (pre-t7 state).** Source, entry HTML and runtime-served files are the same `web/` tree, served verbatim by path from repo cwd. `web/apm.js` is a 3-line re-export shim with **no importer** (only a "// moved from apm.js" comment in `web/js/auth.js:1`; `index.html` loads `/web/app.js` only) — safe delete candidate in t7, modulo the public `/web/apm.js` URL. `web/utils.js` sits at web root while sibling modules live under `web/js/` — inconsistent even before any migration.
- **D-9 Size hotspots to split opportunistically during moves (no logic change):** `web/app.js` 775 lines, `src/runtime/daemon/proxy-routes.ts` 465, `src/application/translation/run-translation.ts` 438, `src/application/proxy/proxy-pool.ts` 414, `src/domain/term/cluster.ts` 376, `src/application/task/task-import-service.ts` 331, `src/runtime/daemon/glossary-routes.ts` 322, `src/runtime/daemon/tasks-routes.ts` 305. Moves are the cheap moment to split; do not gold-plate beyond that.

#### 8.3 Must NOT move (contracts) — or move only atomically with all listed updates

1. **Daemon static serving:** `src/runtime/daemon/static-web.ts` serves `web/index.html` then `dist-web/index.html` for `/ui` and `/app`, and resolves `/web/*` as `path.resolve(process.cwd(), 'web')` with a traversal guard. `Dockerfile` does `COPY web ./web`. Moving/renaming `web/` or the Vite output dir breaks serving unless `static-web.ts` + `Dockerfile` (+ compose/ecosystem cwd assumptions) change in the **same** task. This coupling belongs to t7; the restructure task (§8.5) must not move `web/` on its own.
2. **Entry-point dist paths:** `package.json` scripts (`start`, `watchdog`), `Dockerfile` CMD and both ecosystem files hardcode `dist/runtime/daemon/server.js` and `dist/runtime/watchdog/watchdog.js`; `dev` runs `tsx src/runtime/daemon/server.ts`. Moving `server.ts` or `watchdog.ts` changes the dist path and therefore requires updating **all** of: `package.json` (start/watchdog/dev), `Dockerfile` CMD, the surviving ecosystem file, and any docs quoting the path — atomically.
3. **`main: dist/index.js`** already points at a non-existent file (§4): fix-or-delete it in whichever task touches package.json; do not preserve it as a "contract". There is **no `bin`** field, so no bin-path contract exists (`cli`/`merge` scripts use `tsx src/presentation/cli/run.ts` etc. — moves of those need the script updates only).
4. **Root `config/` data path:** `src/application/task/task-import-service.ts` reads `config/default.json` by cwd-relative path, and `Dockerfile` copies `config/` into the runtime image. Moving root `config/` requires updating that read **and** the Dockerfile in the same commit. (Recommended target below keeps root `config/` as data — see §8.4 note.)
5. **`tests/results/` pair:** `scripts/verify-nodes.ts` (`mkdirSync('tests/results')`) and `tests/unit/node/verification-report.test.ts` both write there. If the output dir moves, both writers move together; the 9 tracked reports themselves are generated output and can be deleted once the dir is git-ignored (mock report is regenerated by its test).

#### 8.4 Target tree (recommended) and per-directory responsibilities

Design choice: **keep the two load-bearing entrypoint paths stable** (`src/runtime/daemon/server.ts` as the daemon bootstrap file, `src/runtime/watchdog/watchdog.ts`) so `dist/runtime/daemon/server.js` / `dist/runtime/watchdog/watchdog.js` do not change; move everything else to conventional homes. This gets the separation benefits without an atomic 4-file path-change gamble.

```
src/
  config/                 env.ts (from infrastructure/config/env.ts)
                          profile-loader.ts (from infrastructure/profile/profile-loader.ts)
                          -- code config only; runtime JSON data stays in root config/ (§8.3.4)
  domain/                 UNCHANGED (glossary quality ratelimit term text translation)
  application/            UNCHANGED (13 feature folders)
  infrastructure/
    logging/logger.ts     UNCHANGED
    nodes/                registry.ts + free/ local/ paid/ (UNCHANGED; factory added here for §1)
    proxy/proxy-fetch.ts  UNCHANGED
    storage/              as today, minus migrations/001_init.sql (delete, D-7)
                          repositories/ UNCHANGED
  presentation/
    http/                 NEW home for the daemon HTTP layer:
      server-app.ts       buildApp()/register* wiring extracted from runtime/daemon/server.ts
      routes.ts           (from runtime/daemon/routes.ts)
      routes/             auth.ts glossary-routes.ts ledger-routes.ts nodes-routes.ts
                          ops-routes.ts proxy-routes.ts tasks-routes.ts
                          task-import-routes.ts
      static-web.ts       (from runtime/daemon/static-web.ts — move with §8.3.1 caution)
      ws-push.ts          (from runtime/daemon/ws-push.ts)
      http-helpers.ts     (from runtime/daemon/http-helpers.ts)
    cli/                  merge.ts run.ts (UNCHANGED)
  runtime/
    daemon/server.ts      STAYS: bootstrap only — create app via presentation/http,
                          register plugins/jobs, listen. Path-stable (§8.3.2).
    daemon/task-runtime.ts, daemon/cleanup-jobs.ts
                          STAY for now (app-wiring tied to bootstrap); revisit only
                          if server.ts extraction makes their home ambiguous.
    watchdog/watchdog.ts  UNCHANGED (path-stable)
    worker/worker.ts      UNCHANGED
tests/
  unit/{application,domain,infrastructure,presentation,web}/   mirror src layer paths
                          (existing feature-named files move to their mirrored home;
                           new coverage from the test-blind-spots task lands here)
  integration/{http,storage,task,checkpoint}/   integration/daemon/* moves to
                          integration/http/* (name follows presentation/http)
  results/                git-ignored output dir (or artifacts/); tracked .md deleted (D-5)
web/                      t7 owns internal layout — recommended target in §8.4.1
scripts/
  verify-nodes.ts         STAYS (conventional); output path updated only if §8.3.5 applies
config/ (root)            default.json profiles/default.json — STAYS (data, §8.3.4)
docs/                     + architecture-audit-round3.md (this file)
                          DESIGN.md -> docs/design.md ; PLAN.md -> docs/plan.md (marked superseded)
root                      ONE ecosystem file survives: ecosystem.config.cjs (D-6)
```

##### 8.4.1 Recommended `web/` target layout (for t7 to adopt or explicitly override)

```
web/
  src/                    TS sources (entry main.ts replaces app.js; pages/ api/ auth/ state/ ui/ utils.ts)
  index.html              Vite entry (moved from web/ root once build exists)
  public/                 static passthrough if any (none needed today)
web-dist/  (or dist-web/) Vite build output — name it to match static-web.ts fallback
                          (dist-web/index.html is already the second-choice path in §8.3.1)
```
Rationale: sources under `web/src` mirror the backend's `src/` convention and keep `web/` from mixing source+output; build output gets the already-anticipated `dist-web/` name so `static-web.ts` needs only its `/web/*` root pointed at the output (plus Dockerfile `COPY` updated in t7). If t7 instead keeps sources at `web/` root, the non-negotiables remain: single build output dir, `COPY` in Dockerfile updated atomically, `/ui` + `/web/*` serving verified end-to-end. Internal module layout beyond this is t7's call.

#### 8.5 Explicit move list for the follow-up restructure task (from → to)

Server-side moves (import paths updated by the restructure task; no behaviour change):

| From | To |
|---|---|
| `src/runtime/daemon/routes.ts` | `src/presentation/http/routes.ts` |
| `src/runtime/daemon/auth.ts` | `src/presentation/http/routes/auth.ts` |
| `src/runtime/daemon/glossary-routes.ts` | `src/presentation/http/routes/glossary-routes.ts` |
| `src/runtime/daemon/ledger-routes.ts` | `src/presentation/http/routes/ledger-routes.ts` |
| `src/runtime/daemon/nodes-routes.ts` | `src/presentation/http/routes/nodes-routes.ts` |
| `src/runtime/daemon/ops-routes.ts` | `src/presentation/http/routes/ops-routes.ts` |
| `src/runtime/daemon/proxy-routes.ts` | `src/presentation/http/routes/proxy-routes.ts` |
| `src/runtime/daemon/tasks-routes.ts` | `src/presentation/http/routes/tasks-routes.ts` |
| `src/runtime/daemon/task-import-routes.ts` | `src/presentation/http/routes/task-import-routes.ts` |
| `src/runtime/daemon/static-web.ts` | `src/presentation/http/static-web.ts` (only together with §8.3.1 check; serving roots unchanged) |
| `src/runtime/daemon/ws-push.ts` | `src/presentation/http/ws-push.ts` |
| `src/runtime/daemon/http-helpers.ts` | `src/presentation/http/http-helpers.ts` |
| `src/runtime/daemon/server.ts` (app-wiring portion) | `src/presentation/http/server-app.ts`; bootstrap remainder stays at `src/runtime/daemon/server.ts` |
| `src/infrastructure/config/env.ts` | `src/config/env.ts` |
| `src/infrastructure/profile/profile-loader.ts` | `src/config/profile-loader.ts` |
| `src/infrastructure/storage/migrations/001_init.sql` | **delete** (dead duplicate of inline `MIGRATION_SQL`, D-7) |

Stays put (explicitly): `src/runtime/daemon/server.ts` (bootstrap file), `task-runtime.ts`, `cleanup-jobs.ts`, `runtime/watchdog/`, `runtime/worker/`, all of `domain/`, `application/`, `infrastructure/{nodes,proxy,logging,storage}`, root `config/`, `scripts/`, `web/` tree (t7).

Housekeeping moves (same restructure task or a trivial follow-up):

| From | To |
|---|---|
| `DESIGN.md` | `docs/design.md` |
| `PLAN.md` | `docs/plan.md` (+ superseded banner) |
| `ecosystem.config.js` | **delete** (keep `.cjs`; fix README reference) |
| `tests/results/verification-*.md` (9 tracked) | **delete from git**; add `tests/results/` to `.gitignore` |
| `tests/integration/daemon/*.test.ts` | `tests/integration/http/*.test.ts` |
| `tests/unit/frontend/runtime-smoke.test.ts` | `tests/unit/web/runtime-smoke.test.ts` (coordinate with t7 if it moves web sources first) |
| `.gitignore` | add `tmp/`, `tmp_run/`, `.orchestrator/` |
| `.dockerignore` | remove stray `.data` line |

Explicitly **not** in the restructure move list: renumbering the `docs/00–27` sequence (two `19-` files, `04-` namespace collision with `04-modules/`) — worth a docs-only cleanup later, but it would churn every cross-reference for no runtime benefit; and `web/utils.js` → `web/js/utils.js` normalization, which t7 should absorb into its layout decision rather than being half-done here.

#### 8.6 Sequencing advice for the captain

1. **Do not run the restructure in parallel with the Rule C (§1), cast (§2) or validation (§3) tasks** — they touch the same route/service files; moves would conflict with every hunk. Land restructure either first (clean tree, then tasks work in new homes) or after them (tasks' new code gets moved once). First is cheaper if the restructure task is truly move-only (git rename detection keeps history/diffs readable).
2. **ESLint promotion (Rules A/C → error) must come after §1 reaches zero** for Rule C; Rule A is already at zero in its current scope (daemon) — but if D-4 is fixed by extending Rule A to `application/**`, that extension is only promotable after §2c rewiring. Note the `as unknown[]` selector blind spot (§2b) before promoting Rule B.
3. **EOL renormalization (§5) before the restructure**, in its own commit, so rename diffs are not buried under line-ending churn.
4. **t7 (TS+Vite) owns `web/`**; the restructure task must not move web files except the single test-path rename above, coordinated with t7.
5. `tsconfig` declaration/sourceMap + stale `main` (§4) is a standalone micro-change; fold it into the restructure task's package.json pass or the EOL commit — not into a feature task.

### Appendix — verification commands used for this audit

```
git rev-parse HEAD                                   -> a159ba21c13e7c79a9c17ef8fde3be7c49165063
npx tsc -p tsconfig.json --noEmit                    -> exit 0
npx tsc -p tsconfig.test.json --noEmit               -> exit 0
npx vitest run                                       -> 25 files / 206 tests passed
npx eslint . -f json                                 -> 188 warnings (44 Rule B + 27 Rule C + 117 web unused; Rule A 0)
npx eslint web -f json                               -> 117 no-unused-vars
textual census: as-unknown-as 46 occ/45 lines; bare as-unknown 4 + as-unknown[] 3; batch[0]! x10 (run-translation.ts)
route scan: 66 registrations, 28 with schema:, 38 without (24 GET + 14 non-GET)
EOL byte census over git ls-files: 123 LF / 77 CRLF / 3 mixed, no .gitattributes
```


---

## 附录：domain-layer-and-web-separation-analysis.md（合并自 `docs/audits/domain-layer-and-web-separation-analysis.md`）

## Analysis (t13): domain layer necessity + web src/output separation degree

- Baseline: `a159ba21c13e7c79a9c17ef8fde3be7c49165063` (a159ba2), parent audit `docs/architecture-audit-round3.md` (t1).
- Consumers of this analysis: t12 (directory restructure, depends on t13) and t7 (TS+Vite migration).
- Nature: analysis only — no code changed. Evidence is a fresh census of `src/domain/*`, its importers in `src`/`tests`, `web/**`, `static-web.ts`, `Dockerfile`, `package.json`, `.gitignore`, CI.

### Verdicts up front

1. **Domain layer: KEEP, but shrink.** The live kernel (port contract + pure term/text algorithms, 4–6 files) is load-bearing and correctly placed. Five of the eleven domain files are dead code (zero users in `src` + `tests`) and should be deleted by t12. Collapsing domain into `application/` is rejected (it inverts the `node-port` dependency). No *new* domain layer/subdivision should be created — consistent with t12's stated scope.
2. **Web separation degree: full source/output separation, minimal layout separation (degree D1 below).** TS sources under `web/src/`, `web/index.html` stays as the Vite entry, single build output `web/dist/`, daemon served root switches `web/` → `web/dist/`. No root-level `dist-web/`, no separate workspace package, no Vite dev-server in the default loop.

---

### 1. Domain layer necessity

#### 1.1 Inventory (11 files, 864 lines) and usage status

Usage = imported (or symbol referenced) by any file under `src/` or `tests/` outside the file itself, fresh census at a159ba2.

| File | Lines | External imports | Used by | Status |
|---|---:|---|---|---|
| `domain/translation/node-port.ts` | 17 | none | 10 infrastructure nodes + `nodes/registry.ts` + `application/translation/run-translation.ts` + `application/node/verifier.ts` + daemon glossary/ledger routes (12 import statements) | **Live — the port contract** |
| `domain/term/cluster.ts` | 376 | `./normalize.js` only | `application/term/term-normalizer.ts`; tests `term/cluster-enhanced`, `term/term-normalize` | **Live** |
| `domain/term/normalize.ts` | 163 | none | `application/term/term-normalizer.ts`, `domain/term/cluster.ts`; tests | **Live** |
| `domain/text/special.ts` | 97 | none | `application/queue/queue-service.ts`, `runtime/daemon/routes.ts`; tests | **Live** |
| `domain/translation/entry.ts` | 53 | none | intra-domain type imports only (`classify`, `validate`, dead `glossary/glossary`) | Boundary types, no direct external importer |
| `domain/translation/classify.ts` | 25 | `./entry.js`, `../text/special.js` | **test only** (`tests/unit/translation/classify.test.ts`); no `src` importer | Test-only |
| `domain/translation/mask.ts` | 45 | none | — | **Dead** (0 users) |
| `domain/glossary/glossary.ts` | 23 | `../translation/entry.js` (type) | — | **Dead** |
| `domain/translation/validate.ts` | 16 | `./entry.js` (type) | — | **Dead** |
| `domain/quality/gate.ts` | 17 | none | — | **Dead** (superseded by `application/quality/qa-gate.ts`, which reimplements the concept) |
| `domain/ratelimit/policy.ts` | 32 | none | — | **Dead** |

Dead total: **5 files / 133 lines** (`mask`, `glossary`, `validate`, `quality/gate`, `ratelimit/policy`). Symbols `maskTerms`, `applyGlossary`, `validateResult`, `runQualityGate`, `createBucket`/`tryConsume` occur nowhere outside their own files.

#### 1.2 Purity evidence (why the layer earns its keep)

- **Zero external dependencies.** Across all 11 files there are only 5 import statements, all intra-domain relative (`./normalize`, `./entry`, `../text/special`, `../translation/entry`). No `node:*`, no zod, no infrastructure/application/presentation/runtime imports. The layer is a pure kernel today — by discipline, not by enforcement (see §1.5).
- **19 import statements in 18 `src` files depend on it**: infrastructure 11, application 5, runtime 3. Plus 4 test files import domain modules directly.
- **`node-port.ts` is the strongest necessity proof.** `TranslationNode`/`TranslateRequest`/`TranslateResponse` are implemented by all 10 concrete nodes in `infrastructure/nodes/{free,local,paid}` and consumed by the registry, verifier and run-translation. This is a textbook ports-and-adapters contract: it must live somewhere that both infrastructure (implementers) and application (consumers) can import without either depending on the other.

#### 1.3 Options considered

| Option | What it involves | Cost / risk | Verdict |
|---|---|---|---|
| **A. Keep as-is** | Nothing | Carries 133 dead lines; imports of dead modules remain possible | Rejected (dead weight) |
| **B. Keep, shrink (recommended)** | t12 deletes the 5 dead files; keeps `node-port`, `term/{normalize,cluster}`, `text/special`, `translation/entry`; `classify.ts` kept only if t3/run-translation adopts `classifyEntry`, else deleted with its test | 5-file deletion, zero import updates (nothing imports them); `entry.ts` types are exactly the boundary payload types t3 (type-escape closure) can adopt | **Adopt** |
| **C. Collapse domain into `application/`** | Move ~6 live files (731 lines incl. classify/entry) into `application/{term,text,translation}`; update 19 import statements in 18 src files + 4 test files | `infrastructure/nodes/*` would import `application/translation/node-port` — a layering inversion (infrastructure depending on application), while `application/translation/run-translation` imports the same module back: cycle-prone and backwards. Alternative home `infrastructure/nodes/port.ts` then makes application import infrastructure. Either way the "shared kernel independent of both sides" argument for a domain folder stands | Rejected |
| **D. Expand domain** (new domain subdivisions, move application logic down) | Re-classify application services | No evidence of need: application↔domain split that exists (`term-normalizer` orchestrating pure `normalize`/`cluster`) is the correct pattern already. t12 scope explicitly says "no new domain layer" | Rejected |

#### 1.4 Naming-overlap note (docs, not moves)

`application/term` vs `domain/term` and `application/quality` vs `domain/quality` look duplicative but are not: application folders hold orchestrating services (IO, persistence via repositories), domain folders hold pure functions/types. The one real overlap — `domain/quality/gate.ts` vs `application/quality/qa-gate.ts` — resolves by deleting the dead domain file (option B). t12/t14 should document this split in the module map rather than rename folders (renames churn 19+ import sites for zero behavioural gain).

#### 1.5 Enforcement gap (recommendation for t8, not t12)

ESLint currently encodes no domain-boundary rule (only storage-cast Rule B and daemon Rules A/C), so today's perfect purity is convention-only. Cheap hardening when t8 promotes rules: add a `no-restricted-imports` block for `src/domain/**/*.ts` forbidding relative imports escaping the domain (`../application/**`, `../infrastructure/**`, `../runtime/**`, `../presentation/**`, `../config/**`). Optional; do not block t12 on it.

**Directive for t12 from this analysis:** delete the 5 dead domain files listed in §1.1; keep the remaining domain folders at their current paths; create no new domain layer; `classify.ts` decision tied to t3 adoption.

---

### 2. Web src/output separation degree

#### 2.1 Current state (degrees of separation = 0)

- `web/` is served **in place** by `src/runtime/daemon/static-web.ts`: `/ui` · `/app` try `web/index.html` then `dist-web/index.html`; `/web/*` resolves under `path.resolve(process.cwd(), 'web')` with ETag + `Cache-Control: public, max-age=3600`.
- 18 files, all plain JS/HTML/CSS: `index.html` (271 lines, `<script type="module" src="/web/app.js">`, links `/web/styles.css`), `app.js` (775), `utils.js`, `js/{api,auth,state,ui}.js`, `js/pages/*.js` (9), `styles.css`, plus the dead 3-line `apm.js` shim (no importer).
- `Dockerfile` runtime stage: `COPY web ./web` (sources ship in the image because they *are* the served assets).
- CI (`.github/workflows/ci.yml`) already runs `pnpm build`; no `vite` dependency exists yet (vitest 3 is present — Vite core arrives with it under the hood, but no `vite` package/config).

#### 2.2 Degree ladder

| Degree | Sources home | Build output | Daemon served root | Assessment |
|---|---|---|---|---|
| **D0 — none (today)** | `web/` (served) | — | `web/` | Only viable for plain JS; impossible once TS sources exist (browser cannot run `.ts`) |
| **D1 — full src/output split, minimal layout split (recommended)** | `web/src/**` (TS), `web/index.html` stays as Vite entry | `web/dist/` (single output) | `web/` → `web/dist/` | Full separation of source vs shipped artifact; one root concept (`web/`); matches t7's stated target ("web/src TS sources to single web/dist output") |
| **D2 — root output dir** | `web/src/**` | repo-root `dist-web/` | `dist-web/` (outside `web/`) | Matches the legacy fallback literal `dist-web/index.html` already in `static-web.ts:6` and an existing `.gitignore` entry — but creates a second top-level asset root to know about, and `web/index.html` then lives in a different tree from its output |
| **D3 — separate package** | `apps/web-client/` workspace package | its own `dist/` | same, via base path | Maximum separation; requires pnpm-workspace packages (none today — `pnpm-workspace.yaml` is build-approval only), separate build/versioning story for 18 files with exactly one consumer. Disproportionate |

#### 2.3 Criteria check for D1 (the contracts it must satisfy)

- **Serving (`static-web.ts`)**: `serveWeb` candidates become `['web/dist/index.html', 'web/index.html']` during transition (built output **first**, legacy second — reverse order would keep serving stale sources), then legacy dropped. `/web/*` root becomes `web/dist`. Vite `base: '/web/'` so emitted asset URLs resolve under the existing `/web/*` route (or relative `./` — t7's choice, but pick one deliberately; `/ui` is served at root so absolute `/web/` base is the safe default).
- **Dockerfile**: build stage gains the Vite build (`pnpm build` = tsc + vite build); runtime stage replaces `COPY web ./web` with `COPY --from=build /app/web/dist ./web/dist` — TS sources no longer ship in the runtime image.
- **Cache**: `/web/*` keeps `max-age=3600` + ETag. Vite content-hashed asset filenames make this safe for JS/CSS under `assets/`; `index.html` is sent by `serveWeb` with no cache headers today — keep it that way (HTML must never be long-cached).
- **Dev loop**: do **not** introduce a Vite dev server by default. All 66 API/WS routes are mounted at root paths (`/tasks`, `/proxy`, `/ws`, … — there is no `/api` prefix), so a dev-server proxy would need broad prefix forwarding to the daemon on :3000. The repo's existing single-process convention (`pnpm dev` = tsx daemon) is preserved by `vite build --watch` → `web/dist`, served by the daemon exactly as in production. (t7 may offer an opt-in dev-server script; it must not replace the default loop.)
- **Gitignore**: `web/dist/` is already covered by the existing unanchored `dist/` pattern; the `dist-web/` line becomes obsolete under D1 and can be removed (harmless if left).
- **Lint/test plumbing**: ESLint web block (`web/**/*.js`) must extend to `web/src/**/*.ts` and explicitly ignore `web/dist/**` (built output must never be linted). `tsconfig.test.json`/vitest must be able to import `web/src` TS. The frontend smoke test (`tests/unit/frontend/runtime-smoke.test.ts`) currently imports `../../../web/js/state.js` and `../../../web/app.js` — under D1 it should import the TS sources (`web/src/...`, vitest transforms TS natively), and t9 should add one build-output assertion (exists `web/dist/index.html` after build) rather than testing the bundle.
- **Dead shim**: `web/apm.js` (no importer) is deleted by t7 during the move; note `/web/apm.js` is a public URL today — acceptable to break, flag in t7 output.

#### 2.4 Directive for t7 from this analysis

Adopt **D1**: `web/src/**` TS sources, `web/index.html` as entry (script → `/src/main.ts`), single output `web/dist/`, Vite `base '/web/'`, daemon root switch + Dockerfile `COPY --from=build` in the same commit, `vite build --watch` as the dev loop, no root `dist-web/`, no workspace package. This is full separation where it matters (nothing served is a source file; output is git-ignored and rebuildable) and minimal separation where it doesn't (one `web/` root, one daemon, one `pnpm build`).

### Appendix — evidence commands

```
Domain census: 11 files/864 lines; external imports in domain = 0 (5 intra-domain only)
Domain importers: 19 statements/18 src files (infra 11, application 5, runtime 3) + 4 test files
Dead domain files (0 users in src+tests): translation/mask, glossary/glossary, translation/validate,
  quality/gate, ratelimit/policy (133 lines); classifyEntry test-only
Web: 18 files served in place (static-web.ts webRoot=web/, fallback web/index.html→dist-web/index.html);
  Dockerfile COPY web ./web; routes mounted at root (no /api prefix)
Baseline: HEAD a159ba21c13e7c79a9c17ef8fde3be7c49165063 (unchanged by this analysis)
```


---

## 附录：26-v4-feedback.md（合并自 `docs/product/26-v4-feedback.md`）

## 26 · v4 反馈项处理需求

> 本文件是 `translate-ui-placement-status-v3` 团队 t9 的需求分析输出，汇总用户反馈并给出明确验收标准，作为后续实现与验证依据。

### 1. 目标
- 修复重译完成但重译管理页不可见的问题。
- 明确术语管理为空时的重译判断逻辑。
- 移除订阅链接池/备选池/全池之间的跳转链接。
- 将自动刷新/间隔与代理启用开关拆分为独立按钮/控件。
- 优化日志页日期默认、查询与分页。
- 修复产物下载失败、大小单位与文件名后缀问题。
- 调整术语模型：全局术语不强制关联词条，任务术语派生。
- 修复任务列表重复与 Profile 展示问题。

### 2. 反馈点与需求

#### F1 · 重译管理可见性
- 问题：词条已完成重译，但在重译管理页看不到。
- 需求：重译管理页应展示所有满足“需重译或已有重译版本”的词条；已完成重译的词条应仍可见并标识为“已重译”。
- 验收：完成重译后，对应词条在重译管理页可见且状态为“已重译”；未完成重译但已标记需重译的词条可见。

#### F2 · 术语管理为空时的重译判断
- 问题：术语管理为空时，重译判断逻辑不明确。
- 需求：当任务无术语记录时，自动需重译判断应跳过术语相关条件，不因空术语导致误判；术语为空时仅依据其他条件（如文本差异、失败标记）判断。
- 验收：术语为空的任务不会被错误标记需重译；有术语时按现有条件判断。

#### F3 · 移除池间跳转链接
- 问题：订阅链接池/备选池/全池之间存在跳转链接，造成干扰。
- 需求：移除池间跳转链接，各池区块独立展示，导航仅保留区块折叠/切换。
- 验收：页面中不存在池间跳转链接；各池仍可独立查看与操作。

#### F4 · 自动刷新/间隔与代理开关独立
- 问题：自动刷新/间隔与启用代理开关耦合。
- 需求：自动刷新/间隔控件与代理启用开关分别独立按钮/开关，互不影响；保存时分别提交。
- 验收：切换代理启用不影响自动刷新设置；修改自动刷新不影响代理启用状态。

#### F5 · 日志页日期默认与分页
- 问题：日志日期默认非当天；按日查询冗余；分页大小不可选。
- 需求：日志页默认日期为当天；移除冗余按日查询入口或合并为默认筛选；支持可选分页大小（如 20/50/100）。
- 验收：打开日志页默认显示当天日志；分页大小可切换且生效。

#### F6 · 产物下载与命名
- 问题：产物下载失败；大小单位不明确；文件名后缀为 -zh。
- 需求：修复下载接口与前端下载逻辑；大小显示带单位（B/KB/MB）；产物文件名后缀调整为约定格式（如 .zh 或可配置），避免 -zh 误导。
- 验收：点击下载可成功下载；大小显示带单位；文件名后缀符合约定。

#### F7 · 术语模型调整
- 问题：全局术语强制关联词条不合理。
- 需求：全局术语库不强制关联具体词条；任务术语从全局术语派生/引用，任务内术语可独立编辑而不反向强制全局。
- 验收：全局术语可独立维护；任务术语列表可派生自全局术语；修改任务术语不强制修改全局术语。

#### F8 · 任务列表重复与 Profile 展示
- 问题：任务列表出现重复；Profile 展示异常。
- 需求：任务列表去重（按任务 id）；Profile 信息正确展示且不重复。
- 验收：同一任务不重复出现；Profile 字段显示正常。

### 3. 非目标
- 不改变翻译调度算法。
- 不新增认证/权限模型。

### 4. 验收标准汇总
1. 重译完成后重译管理页可见并标记“已重译”。
2. 术语为空时不误判需重译。
3. 无池间跳转链接。
4. 自动刷新/间隔与代理开关独立。
5. 日志默认当天，分页大小可选。
6. 产物可下载，大小带单位，文件名后缀正确。
7. 全局术语与任务术语解耦，任务术语派生。
8. 任务列表无重复，Profile 正常展示。
9. 类型检查与前端语法检查通过。


---

## 附录：27-session-summary-2026-12-09.md（合并自 `docs/product/27-session-summary-2026-12-09.md`）

## 27 · 会话总结（2026-12-09 大文件导入与派发模型重构）

> 本文件总结 2026-12-09 长会话（`/agent-teams` 起，含多轮单人续作）从大文件导入卡死、
> 术语不自动生成、纯数字标记，到派发并发模型定版（全局条数批派发）、增量继承补齐的全部工作，
> 作为当前实现状态的单一入口。提交区间：`94698cb` … `f51900e`（共 27 个提交），
> 验证基线：全量 vitest 170 测试通过，`tsc --noEmit` exit 0，`node --check web/app.js` 通过。

### 1. 背景与目标演进

最初三项反馈（大文件导入卡死且前端无响应、导入后术语不生成、纯数字/编号应有「无需翻译」状态）
在 AgentTeams 下完成，但执行中反复出现子成员失败（额度耗尽、上游队列超时），按规则暂停等用户决策；
诊断与验证多次由队长补做。后续每轮用户反馈都追加新需求：术语门禁、五项术语优化、
停用词补漏、分页/批量删除/手动加词、六项体验问题、日志搜索、分页大小可配、
订阅默认参数、自动刷新双开关、节点去分页、保持原文、导出格式、暂停修复、
派发并发模型（15×3）、增量继承完整性。

### 2. 大文件导入异步化（94698cb）

- `POST /tasks` 快速返回 `{id, name, importing:true}`，导入在后台分片（500 条/事务）+ 让出事件循环执行，
  页面显示分片进度；导入中禁止 `/run`、重试失败、重译标记（返回 `importing`），重复 id 返回 409。
- Fastify `bodyLimit` 放宽到 100MB；队列改批量 `enqueueMany`。
- 术语自动生成：最小频次由 5% 线性阈值改对数封顶 8 次（`candidate-extractor.ts`），
  跨分片聚合频次后统一过滤，上限 `max(50, ceil(N/20))` ≤ 500。
  根因：8000 条时旧阈值 400 次必空、逐片过滤丢跨片频次、`slice(0,50)` 截断。
- 无需翻译新状态：纯整数/小数/±数/千分位/百分比/纯数字编号串/全数字日期落
  `ledger.channel='no-translation'`、`ok=1`、`target=原文`，不入队、单独计数。
  含字母（A1、v1.2.3、第3章）、货币符号、文字日期不属于此类。

### 3. 术语门禁与术语管理（f476f0e、8bfcf6c、c3b0d32 等）

- 术语分析未完成禁止开始翻译：服务端 `/run` 返回 `terms-not-ready`，前端开始前先查
  `/progress.terms`，未完成拦截、已完成弹确认框（显示术语数）。
- 存量任务处理：导入时自动提取；旧任务靠「术语分析」按钮手动重跑
  （`POST /tasks/:id/terms/extract` 与导入共用提取管线）。
- 全局术语派生只带任务文本中出现的术语（单词词元精确匹配防子串误判，多词/非ASCII 子串匹配）。
- 停用词：代词/介词/连词/助动词/感叹词/副词类（he/she/we/so/it/oh/do/like/always/neither 等）
  单词不入选，首词为功能词或任意位置命中核心功能词的短语整条丢弃（Do I、Like I、XXX I）。
- 删除单个 `fixed` 术语改异步：行同步删除，受影响词条后台分片标记重译，前端即时移除行。
- 术语管理服务端分页（`GET /glossary?page=` 返回 `{rows,total,page,pageSize,totalPages}`）；
  范围补「全部」并默认全部；全部范围按术语去重并过滤已删任务的孤儿行。
- 支持批量删除低频候选术语（`POST /glossary/batch-delete`，仅 candidate 且 count≤上限）

...[truncated for context space] — original ~4069 tokens]...

整理更新项目文档说明（README/docs 与当前实现对齐）", "status": "pending"}, {"content": "验证并提交", "status": "pending"}]

---

## 附录：implementation/plan.md 原文（历史规划，已被现行实现取代，Round4 补保留）

> **SUPERSEDED (Round 3, 2026-12-11):** 本文件为历史规划（React/Vite 设想），已被实际交付的原生 Web UI 取代，保留仅作溯源参考。现行前端迁移决策见 docs/domain-layer-and-web-separation-analysis.md 与后续 TS+Vite 任务记录。

## 翻译文本程序 · 总体任务规划

> 基于已确认设计（docs/）。每步含：目标、产出、验收、依赖。

### 全局约定

- 仓库根：`D:\Code\translate`（新项目，不修改 `old/`）。
- 新代码根：`src/`、`tests/`、`config/`。
- 语言/栈：TypeScript + Node.js 20+；Fastify；React/Vite；SQLite (WAL)；pino；vitest。
- 文档：每个模块附 `README` 与类型定义。
- 提交：小步提交，每 WP 一个 commit（可选）。

---

### Phase M1 · Domain + Storage + Checkpoint + 单节点 CLI 闭环

**目标**：可跑单任务端到端（source → queue → translate → ledger → output），支持断点恢复。

#### WP1.1 项目脚手架

1. 创建 `package.json`（name: translate-system, type module, scripts: dev/build/test/lint）。
2. 安装依赖：typescript, tsx, fastify, better-sqlite3, pino, vitest, @types/*。
3. 创建 `tsconfig.json`（strict, ES2022, moduleResolution bundler）。
4. 创建目录：`src/{domain,application,infrastructure,presentation,runtime}`、`tests/`、`config/`、`data/{source,output}`、`work/`、`docs/`。
5. 创建 `.gitignore`、`README.md`（指向 docs）。

**验收**：`pnpm install` 成功；`pnpm tsc --noEmit` 无错。

#### WP1.2 Domain 层（纯逻辑）

1. `src/domain/translation/entry.ts`：Entry、TranslationResult、EntryKind 类型。
2. `src/domain/translation/classify.ts`：`classifyEntry(text)` 纯函数。
3. `src/domain/translation/mask.ts`：`maskTerms`/`unmaskTerms` + 占位符保护。
4. `src/domain/translation/validate.ts`：`validateResult`。
5. `src/domain/glossary/glossary.ts`：术语类型、applyGlossary。
6. `src/domain/ratelimit/policy.ts`：RateLimitPolicy 接口 + 令牌桶纯函数。
7. `src/domain/quality/gate.ts`：QualityGate 结构/语义检查。

**验收**：unit/domain 全部通过；无 IO 依赖。

#### WP1.3 Storage 层（SQLite WAL）

1. `src/infrastructure/storage/db.ts`：打开 SQLite，启用 WAL、busy_timeout、foreign_keys。
2. `src/infrastructure/storage/migrations/001_init.sql`：tasks、queue、ledger、checkpoint、nodes、audit_log 表 + 索引。
3. `src/infrastructure/storage/storage.ts`：Storage Port 实现（CRUD + 事务）。
4. `src/infrastructure/storage/ledger.ts`：追加写、按 (taskId,idx) 查询、幂等。
5. `src/infrastructure/storage/queue.ts`：enqueue、claim (keyset pagination)、update status。
6. `src/infrastructure/storage/checkpoint.ts`：CheckpointStore（原子写）。

**验收**：integration/storage 通过；并发写不报 database locked。

#### WP1.4 Checkpoint 机制

1. `src/application/checkpoint/checkpoint-service.ts`：save/load/validate。
2. 原子写：temp file + rename；checksum (sha256)。
3. 恢复：以 ledger 为准重建进度；不一致记录告警。

**验收**：中断后恢复，进度正确；损坏 checkpoint 回退。

#### WP1.5 单节点适配器（Free Google）

1. `src/infrastructure/nodes/free/google-node.ts`：实现 TranslationNode。
2. 限流 + 重试 + 超时 + 错误分类。
3. 注册到 NodeRegistry（内存）。

**验收**：5 样本翻译返回目标语言。

#### WP1.6 Queue + Worker（单进程）

1. `src/infrastructure/queue/inmemory-queue.ts`（SQLite-backed）。
2. `src/runtime/worker/worker.ts`：claim → translate → ledger write → checkpoint。
3. `src/application/pipeline/orchestrator.ts`：Prepare → Translate → Finalize（M1 简化版）。

**验收**：100 条样本端到端完成；ledger 正确。

#### WP1.7 CLI 入口

1. `src/presentation/cli/run.ts`：`--profile --workers --dry-run`。
2. `src/presentation/cli/merge.ts`：ledger → output JSON。
3. Profile 加载：`config/profiles/*.json`。

**验收**：命令可跑；dry-run 100 条。

#### WP1.8 断点恢复验证

1. 测试：跑 50 条 → Ctrl+C → 重跑 → 仅剩 50 条翻译，无重复 ledger。

**验收**：integration/checkpoint 通过。

---

### Phase M2 · 多节点 + 调度/限流 + 术语闸门 + 特殊文本

#### WP2.1 NodeRegistry 持久化

1. `nodes` 表 CRUD；`src/application/node/node-service.ts`。
2. 启停/优先级/限流参数热更新（UI 与 API 共用）。
3. 健康检查定时器；熔断状态机。

**验收**：节点启停后路由变化；熔断触发与恢复。

#### WP2.2 调度器

1. `src/application/scheduler/scheduler.ts`：content-aware、priority+fallback、load-aware。
2. `PROVIDERS`/`PROVIDER_MAP`/`normalOrder`/`adultOrder`。
3. 限流：令牌桶节点级+全局级；可运行时调参。

**验收**：adult 文本路由到 adult-capable 节点；fallback 正常。

#### WP2.3 节点适配器扩展

1. Free：bilibili、mymemory、alibaba、lara、lingvanex、bing。
2. 每节点字符上限分片、批量策略。
3. 每节点通过 API Verification 10 步（tests/results/verification-*.md）。

**验收**：所有免费节点接入测试通过。

#### WP2.4 术语闸门

1. `src/application/term/term-service.ts`：keep_english/fixed/candidate。
2. `src/domain/glossary/term-gate.ts`：翻译后校验。
3. 自动修复：keep_english 不得被译；fixed 必须按固定译文。

**验收**：术语闸门单测 + 集成通过。

#### WP2.5 特殊文本处理

1. 占位符遮罩/还原 + 校验。
2. 代码片段识别与跳过。
3. 成人内容关键词分类器（google-profanity-words 基础词表 + 自定义 adult 关键词）。
4. 非正常字符：编码检测、控制字符、零宽、NFC、切分、空文本跳过。

**验收**：special-text 测试套件通过。

#### WP2.6 本地/付费节点预留

1. `LocalLlamaNode`（默认 disabled）。
2. `PaidApiNode` 抽象（优先级放低）。
3. 预算控制骨架。

**验收**：节点可注册但默认不启用；路由不选中。

#### WP2.7 代理池（多 IP）

1. `src/infrastructure/proxy/clash-subscription.ts`：解析 Clash 订阅 URL → 代理列表。
2. `src/application/proxy/proxy-pool.ts`：健康检查、轮换策略、per-IP 限流。
3. `src/infrastructure/proxy/proxy-agent.ts`：HTTP client 代理注入。
4. 节点绑定代理池；免费节点优先使用。
5. 开关 `proxyEnabled`（默认 false）。

**验收**：导入订阅 → 健康检查通过 → 轮换调用成功；per-IP 限流生效。

---

### Phase M3 · 增量匹配 + 多任务隔离 + QA

#### WP3.1 IncrementalMatcher

1. `src/application/incremental/matcher.ts`：hash/fuzzy/id-only。
2. 输出 toTranslate/reused/changed/removed。
3. 迁移 reused 译文到新任务 ledger。

**验收**：incremental 测试通过；二次运行仅翻译新增。

#### WP3.2 三种任务创建场景

1. 场景 1：全新文本 → 正常流程。
2. 场景 2：基于已有任务 → 先 exportTranslated → 走场景 3。
3. 场景 3：新+已翻译 → 解析已翻译词条 → 迁移 → 翻译。
4. `exportTranslated(task)` 实现。

**验收**：三场景 E2E 通过。

#### WP3.3 多任务隔离

1. 任务独立 workDir/queue/ledger/log。
2. 全局节点配额协调（NodeRegistry）。
3. 并发两任务数据不串。

**验收**：isolation 测试通过。

#### WP3.4 QA 质量闸门

1. 结构检查：JSON 完整性、占位符保留、长度比例。
2. 语义检查：未翻译检测、术语一致性。
3. 自动修复与重试循环（maxRounds）。

**验收**：QA 测试通过；失败条目重翻。

#### WP3.5 任务完成与清理

1. 完成后生成最终输出文件。
2. 清理过程文件（queue/checkpoint/中间）。
3. 删除任务强制导出已翻译文件（UI 确认 + 导出）。

**验收**：清理后可恢复输出；未导出不可删除。

---

### Phase M4 · Daemon + Web UI + 实时推送

#### WP4.1 Daemon

1. `src/runtime/daemon/server.ts`：Fastify HTTP + WS。
2. 优雅停机：SIGTERM/SIGINT → 完成当前批次 → fsync → checkpoint → 退出。
3. watchdog 自动重启。

**验收**：daemon 长跑；kill 后自动重启。

#### WP4.2 REST API

1. 任务/节点/术语/日志/审计端点（docs/12-api.md）。
2. 错误码与消息。

**验收**：API 测试通过。

#### WP4.3 Web UI（React/Vite）

1. 任务列表/创建/启动/暂停/恢复/取消。
2. 节点管理 UI（启停/限流/批量/maxChars/adult）。
3. 进度可视化；术语管理；日志 tail；审计。
4. 增量预览；任务删除强制导出。

**验收**：UI 手工验收清单通过。

#### WP4.4 实时推送

1. WS：任务进度、节点健康、日志流。

**验收**：前端实时更新。

#### WP4.5 简单认证

1. 用户名/密码；token 会话；单用户 admin。

**验收**：未认证请求 401。

---

### Phase M5 · 审计/日志追溯 + 部署 + 性能 + DuckDB

#### WP5.1 审计与追溯

1. audit_log 表 + AuditService。
2. 日志查询 API + 导出轨迹报告。

**验收**：追溯查询与导出通过。

#### WP5.2 部署打包

1. PM2/systemd/Docker 配置。
2. config/default.json + 环境变量覆盖。

**验收**：一键启动脚本可用。

#### WP5.3 性能优化

1. SQLite 批量写入/fsync 调优。
2. 流式读取 + 内存预算 + LRU 缓存。
3. 压测：10⁴/10⁵/10⁶ 条目。

**验收**：性能报告（tests/perf）。

#### WP5.4 DuckDB/Parquet 离线分析（可选）

1. 导出 ledger → Parquet。
2. DuckDB 聚合报表（术语频次、节点成功率、质量趋势）。

**验收**：离线报表可生成。

---

### 依赖关系

```
M1 (WP1.1→1.8) 
  → M2 (WP2.1→2.6)
    → M3 (WP3.1→3.5)
      → M4 (WP4.1→4.5)
        → M5 (WP5.1→5.4)
```

### 验收总览

- M1：单任务端到端 + 断点恢复。
- M2：多节点 + 术语闸门 + 特殊文本 + 节点 UI。
- M3：增量 + 三场景 + 多任务隔离 + QA + 清理。
- M4：Daemon + Web UI + 实时 + 认证。
- M5：审计追溯 + 部署 + 性能 + DuckDB。

---

### 新增需求调整（2026-12-05）

以下 11 项调整已纳入设计与规划：

1. **短词条策略**：多次翻译确认（顺序多次翻译 + 比对），不并行 → 影响 WP2.4/WP2.5 与调度器。
2. **批量拼接**：拼接前先判断是否到达；目标 ~80% 最大字符数 → WP2.3 节点适配器 + 调度器批量组装。
3. **批量内部化**：分配到 batch 节点时调度器内部等待下条数据至拼接限制再发送；不对外暴露批量方法 → WP2.2 调度器。
4. **QBS 初始值**：QBS=1，后续根据分析调整 → WP1.6/WP2.2。
5. **失败队列**：调度器维持 pending queue；失败词条入队尾标记失败源；分配时跳过失败源；全部失败则不入队并记录 → WP2.2 调度器。
6. **免费源优先级**：支持批量优先 → 字符数大优先 → 失败率低优先；支持配置排序 → WP2.1 NodeRegistry + WP2.2。
7. **失败冷却**：失败后至少 30s 才重试；记录完整失败原因 → WP2.2 + WP5.1 审计。
8. **调试开关与卡点**：整体流程 debug 开关；每阶段卡点控制（继续/跳过/终止） → WP4.1 Daemon + WP4.3 UI。
9. **手动审视翻译结果界面**：用户手动标记是否需要重新翻译 → WP4.3 UI。
10. **新增场景 4**：导入已翻译文本 + 手动标记重翻译 → WP3.2 任务场景。
11. **术语表结果界面**：手动标记是否为术语；可选择术语标记是否需重新翻译 → WP4.3 UI + WP2.4 术语。
12. **开关**：本地/付费/批量启用开关（`localEnabled`/`paidEnabled`/`batchEnabled`），UI/API 可运行时调整 → WP1.3 配置 + WP2.1/WP2.2/WP4.3。
13. **参考 old/ 代码**：可读取 `old/` 代码作为参考与审视，但不直接复制（旧实现有偏差）；设计与实现以新架构为准。
14. **代理池/多 IP**：Clash 订阅导入 + 健康检查 + 轮换策略 + per-IP 限流；节点可绑定代理池；开关 proxyEnabled → 新增 WP1.5 与 docs/18。

### 下一步

请回复 **"开始 M1"**，我将从 WP1.1 脚手架开始落地代码与测试。

---

## 附录：docs/product/README.md 原文（分层索引，已并入 docs/README.md）

## product/ · 产品层

产品定义层：需求、场景与路线。追溯关系见 [../architecture/traceability.md](../architecture/traceability.md)。

| 文档 | 职责 |
|---|---|
| [00-overview.md](00-overview.md) | 概述、目标、非目标、术语 |
| [01-product-requirements.md](01-product-requirements.md) | 产品需求清单（PRD） |
| [07-incremental-tasks.md](07-incremental-tasks.md) | 增量翻译与任务场景（增量继承、清理） |
| [09-multi-task-isolation.md](09-multi-task-isolation.md) | 多任务隔离 |
| [19-future-optimizations.md](19-future-optimizations.md) | 未来优化（尚未实现项） |
| [26-v4-feedback.md](26-v4-feedback.md) | v4 反馈项处理需求 |
| [27-session-summary-2026-12-09.md](27-session-summary-2026-12-09.md) | 会话总结：大文件导入异步化、术语门禁、代理池一次性下发、全局条数批派发、增量继承定版（现状快照） |

说明：24/25 号 UI 反馈处理稿属设计迭代而非原始产品需求，归入 [../design/](../design/README.md)；
其落地的产品行为由 F4/F14/F15 追溯项覆盖。新需求请先入本层，再在 design/ 建设计、architecture/traceability.md 登记。

---

## 附录：docs/architecture/README.md 原文（分层索引，已并入 docs/README.md）

## architecture/ · 架构层

系统级架构：当前系统全貌、模块地图、追溯矩阵与 ADR，以及原始设计稿。

| 文档 | 职责 |
|---|---|
| [system.md](system.md) | 系统架构（当前代码现实：post-t12/t7；与原始设计稿冲突时以代码为准） |
| [module-map.md](module-map.md) | 模块地图（模块 → 代码路径 → 设计文档） |
| [traceability.md](traceability.md) | 追溯矩阵（产品功能 → 设计模块 → 代码模块） |
| [adr/](adr/README.md) | 架构决策记录（ADR-0001..0006） |
| [02-architecture.md](02-architecture.md) | 架构分层 + 图（原始设计稿） |
| [03-technology-stack.md](03-technology-stack.md) | 技术栈 + 路线 + 确认记录 |
| [06-storage-scale.md](06-storage-scale.md) | 存储策略（高规模） |
| [15-decisions.md](15-decisions.md) | 决策与确认记录（ADR 素材源） |
| [17-lessons-from-old.md](17-lessons-from-old.md) | 旧版代码审视：经验与避坑点 |
| [20-performance.md](20-performance.md) | 性能与压测 |
| [21-duckdb.md](21-duckdb.md) | DuckDB/Parquet 离线分析（可选，未实现） |
| [design.md](design.md) | 历史设计文档索引 |

---

## 附录：docs/design/README.md 原文（分层索引，已并入 docs/README.md）

## design/ · 设计层

按模块/专题的技术设计。每篇设计应引用具体代码路径；当前代码对应见
[../architecture/module-map.md](../architecture/module-map.md)。
注意：专题设计成文较早，其中旧路径按 traceability.md 的换算表理解
（`src/runtime/daemon/*-routes.ts` → `src/presentation/http/routes/*`；`web/app.js`、`web/js/*` → `web/src/*.ts`）。

| 文档 | 职责 |
|---|---|
| [04-node-management.md](04-node-management.md) | 节点管理（UI 可管理 + 测试流程） |
| [05-special-text.md](05-special-text.md) | 特殊文本处理 |
| [08-glossary.md](08-glossary.md) | 术语管理 |
| [10-logging-audit.md](10-logging-audit.md) | 日志与审计追溯 |
| [11-web-ui.md](11-web-ui.md) | Web UI + 认证 |
| [12-api.md](12-api.md) | API 契约 |
| [16-scheduler.md](16-scheduler.md) | 调度器核心逻辑 |
| [18-proxy-pool.md](18-proxy-pool.md) | 代理池与多 IP 调用 |
| [22-term-extraction.md](22-term-extraction.md) | 术语抽取流程与逻辑架构 |
| [23-translation-failure-proxy-subscription.md](23-translation-failure-proxy-subscription.md) | 翻译失败处理与代理池/订阅链接增强设计 |
| [24-ui-proxy-artifacts-v2.md](24-ui-proxy-artifacts-v2.md) | UI/代理/产物 v2 反馈处理 |
| [25-ui-placement-status-v3.md](25-ui-placement-status-v3.md) | UI 放置调整与全局状态统一 v3 |

### 模块明细

- [translation-domain](modules/translation-domain.md)
- [glossary-domain](modules/glossary-domain.md)
- [node-adapter](modules/node-adapter.md)
- [scheduler](modules/scheduler.md)
- [incremental-matcher](modules/incremental-matcher.md)
- [storage](modules/storage.md)
- [task-lifecycle](modules/task-lifecycle.md)
- [checkpoint](modules/checkpoint.md)
- [logging-audit](modules/logging-audit.md)

---

## 附录：docs/implementation/README.md 原文（分层索引，已并入 docs/README.md）

## implementation/ · 实施层

实施与运维记录：测试、部署、历史规划。

| 文档 | 职责 |
|---|---|
| [13-test-cases.md](13-test-cases.md) | 测试用例设计（与 `tests/unit/`、`tests/integration/http/`、`tests/unit/web/` 对应） |
| [14-deployment.md](14-deployment.md) | 部署与守护进程 |
| [19-deployment.md](19-deployment.md) | 部署与运维 |

注记：14 号与 19 号同为部署主题（原目录索引标注 19 为副本，两文并存未合并）；
现行部署事实以代码为准：PM2 `ecosystem.config.cjs`、Dockerfile 多阶段构建、
入口产物 `dist/runtime/daemon/server.js`、前端产物 `dist-web/`
（见 [../architecture/system.md](../architecture/system.md)）。

| 文档 | 职责 |
|---|---|
| [plan.md](plan.md) | 总体任务规划（历史，已标注 superseded，仅作演进记录） |

---

## 附录：旧 docs/README.md 总索引原文（已被新总索引取代，Round4 补保留）

## 翻译文本程序 · 文档中心

本目录按职责分层组织（Round 3 t14 重组，文件名保持不变，仅归入分层目录）：

| 层 | 目录 | 内容 |
|---|---|---|
| 产品 | [product/](product/README.md) | PRD、产品需求、功能场景、路线与现状快照 |
| 架构 | [architecture/](architecture/README.md) | 系统架构、模块地图、ADR、技术路线、追溯矩阵 |
| 设计 | [design/](design/README.md) | 按模块/专题的技术设计（节点、调度、术语、代理池、API、Web UI 等） |
| 实施 | [implementation/](implementation/README.md) | 测试用例、部署运维、历史任务规划 |
| 审计 | [audits/](audits/README.md) | 历次架构审计报告与分析（历史记录，其中的路径为成文时状态） |

阅读顺序建议：先 [architecture/system.md](architecture/system.md)（当前系统全貌，
与代码现状对齐），再按需求进入 product/ 或 design/；追溯关系见
[architecture/traceability.md](architecture/traceability.md)，模块与代码路径对应见
[architecture/module-map.md](architecture/module-map.md)。

### 分层清单

#### product/
- [00-overview.md](product/00-overview.md) — 概述、目标、非目标、术语
- [01-product-requirements.md](product/01-product-requirements.md) — 产品需求清单（PRD）
- [07-incremental-tasks.md](product/07-incremental-tasks.md) — 增量翻译 + 任务场景
- [09-multi-task-isolation.md](product/09-multi-task-isolation.md) — 多任务隔离
- [19-future-optimizations.md](product/19-future-optimizations.md) — 未来优化
- [26-v4-feedback.md](product/26-v4-feedback.md) — v4 反馈项处理需求
- [27-session-summary-2026-12-09.md](product/27-session-summary-2026-12-09.md) — 会话总结：大文件导入异步化、术语门禁、代理池一次性下发、全局条数批派发、增量继承定版

#### architecture/
- [system.md](architecture/system.md) — 系统架构（当前代码现实：post-t12/t7）
- [module-map.md](architecture/module-map.md) — 模块地图（模块 → 代码路径）
- [traceability.md](architecture/traceability.md) — 追溯矩阵（产品功能 → 设计 → 代码）
- [adr/](architecture/adr/README.md) — 架构决策记录（ADR）
- [02-architecture.md](architecture/02-architecture.md) — 架构分层 + 图（原始设计稿）
- [03-technology-stack.md](architecture/03-technology-stack.md) — 技术栈 + 路线 + 确认记录
- [06-storage-scale.md](architecture/06-storage-scale.md) — 存储策略（高规模）
- [15-decisions.md](architecture/15-decisions.md) — 决策与确认记录（ADR 素材源）
- [17-lessons-from-old.md](architecture/17-lessons-from-old.md) — 旧版代码审视：经验与避坑点
- [20-performance.md](architecture/20-performance.md) — 性能与压测
- [21-duckdb.md](architecture/21-duckdb.md) — DuckDB/Parquet 离线分析（可选）
- [design.md](architecture/design.md) — 历史设计文档索引（路径已同步至分层目录）

#### design/
- [04-node-management.md](design/04-node-management.md) — 节点管理（UI 可管理 + 测试流程）
- [05-special-text.md](design/05-special-text.md) — 特殊文本处理
- [08-glossary.md](design/08-glossary.md) — 术语管理
- [10-logging-audit.md](design/10-logging-audit.md) — 日志与审计追溯
- [11-web-ui.md](design/11-web-ui.md) — Web UI + 认证
- [12-api.md](design/12-api.md) — API 契约
- [16-scheduler.md](design/16-scheduler.md) — 调度器核心逻辑
- [18-proxy-pool.md](design/18-proxy-pool.md) — 代理池与多 IP 调用
- [22-term-extraction.md](design/22-term-extraction.md) — 术语抽取流程与逻辑架构
- [23-translation-failure-proxy-subscription.md](design/23-translation-failure-proxy-subscription.md) — 翻译失败处理与代理池/订阅链接增强设计
- [24-ui-proxy-artifacts-v2.md](design/24-ui-proxy-artifacts-v2.md) — UI/代理/产物 v2 反馈处理
- [25-ui-placement-status-v3.md](design/25-ui-placement-status-v3.md) — UI 放置调整与全局状态统一 v3
- 模块明细见 [design/modules/](design/README.md#模块明细)

#### implementation/
- [13-test-cases.md](implementation/13-test-cases.md) — 测试用例设计
- [14-deployment.md](implementation/14-deployment.md) — 部署与守护进程
- [19-deployment.md](implementation/19-deployment.md) — 部署与运维（与 14 号文档主题重复，见分层索引注记）
- [plan.md](implementation/plan.md) — 总体任务规划（历史，已标注 superseded）

#### audits/
- [architecture-audit-backlog.md](audits/architecture-audit-backlog.md) — 架构审计 Backlog
- [architecture-audit-round2.md](audits/architecture-audit-round2.md) — Round 2 审计（对 HEAD `a04e8b6` 复验）
- [architecture-audit-round3.md](audits/architecture-audit-round3.md) — Round 3 审计（对 HEAD `a159ba2` 复验，含目录结构审计与目标树）
- [domain-layer-and-web-separation-analysis.md](audits/domain-layer-and-web-separation-analysis.md) — domain 层必要性与 web src/output 分离程度分析（t13）

---

> 维护说明：Round 4 / Round 5 单篇报告已并入本文末尾（锚点 round-4 / round-5），为历史快照，路径/数字反映成文时状态。

<a id="round-4"></a>
# Architecture Audit — Round 4 (re-verification of Round 3 leftovers)

> 归档：原文取自 HEAD e621eca；状态见上方目录。

Baseline: `16829bb` (Round 3 refactor) with one subsequent docs-only commit
`e279358` ("docs: consolidate duplicate documentation into archive").
`git diff --name-only 16829bb e279358` touches **only** `README.md` + 48 files
under `docs/` (49 files, +1868/−1687); the non-docs diff is **0 files**.
Every code/config number below is therefore identical at `16829bb` and at
current `HEAD e279358`; only the docs census differs (54 → 31 files under
`docs/`). Tracked files: 182 at HEAD (205 at `16829bb`).

Method (re-runnable, read-only): `git ls-files --eol`, `git ls-tree/show` blob
counts, regex censuses over tracked `.ts` files, and the baseline command runs
in §0. No production code was changed for this audit.

## 0. Baseline on `e279358` (= `16829bb` for code)

| Check | Command | Result |
|---|---|---|
| tsc main | `npx tsc -p tsconfig.json --noEmit` | exit 0 |
| tsc test | `npx tsc -p tsconfig.test.json --noEmit` | exit 0 |
| tsc web | `npx tsc -p tsconfig.web.json --noEmit` | exit 0 (vacuous for web src — see §1) |
| ESLint | `npx eslint .` (JSON: 132 files) | **0 errors, 0 warnings** — but see §4.4: the noisy rules are `off` |
| vitest | `npx vitest run` | **26 files / 214 tests passed** |
| Vite build | `npx vite build --config web/vite.config.ts` | exit 0, 18 modules, `dist-web/assets/index-*.js` 66.44 kB; one warning: `/web/styles.css doesn't exist at build time, it will remain unchanged to be resolved at runtime` (publicDir copy) |

`package.json` `lint` = `eslint .` + all three `tsc -p … --noEmit`;
`build` = `tsc -p tsconfig.json && vite build`. CI (`.github/workflows/ci.yml`)
runs `pnpm lint`, `pnpm test`, `pnpm build` on Node 20.

## 1. Web `@ts-nocheck` + `tsconfig.web` strictness (Round 3 leftover)

### 1.1 `@ts-nocheck` census — 16 of 16 web source files, plus 1 test harness

Every `.ts` file under `web/src/` carries exactly one `// @ts-nocheck`
(first lines). No file under `web/src/` is type-checked today.
`web/vite.config.ts` has none (it is ordinary Node-side config).

| File | Lines | File | Lines |
|---|---|---|---|
| `web/src/main.ts` | 759 | `web/src/pages/artifacts.ts` | 52 |
| `web/src/state.ts` | 22 | `web/src/pages/audit.ts` | 8 |
| `web/src/ui.ts` | 49 | `web/src/pages/glossary.ts` | 137 |
| `web/src/utils.ts` | 118 | `web/src/pages/logs.ts` | 31 |
| `web/src/api.ts` | 35 | `web/src/pages/nodes.ts` | 39 |
| `web/src/auth.ts` | 31 | `web/src/pages/proxy.ts` | 133 |
| `web/src/globals.d.ts` | 18 | `web/src/pages/retranslate.ts` | 98 |
|  |  | `web/src/pages/review.ts` | 140 |
|  |  | `web/src/pages/tasks.ts` | 153 |

Total web/src: **1,038 lines** under `@ts-nocheck` (984 excluding
`globals.d.ts`). One more tracked `@ts-nocheck`: `tests/unit/web/runtime-smoke.test.ts`
(167 lines, DOM-stub harness, 16 `as any`).

Why removal is not a sed job — `web/src/globals.d.ts` is itself
`@ts-nocheck` and declares 14 browser globals as `any`
(`document, window, location, localStorage, fetch, FileReader, WebSocket,
confirm, alert, URL, setTimeout, clearTimeout, setInterval, clearInterval`;
15 `any` tokens incl. the comment). Web sources reference DOM APIs 184 times
(`document.`/`window.`/`localStorage`/`addEventListener` …) and would fail
en masse with the current lib set even after deleting the comments.

### 1.2 `tsconfig.web.json` strict flags — state

Current `tsconfig.web.json`: `strict:false`, `noImplicitAny:false`,
`noImplicitThis:false`, `strictNullChecks:false`, `lib:["ES2022"]` (no DOM),
`moduleResolution:"bundler"`, `noEmit:true`, `skipLibCheck:true`,
include = `web/src/**/*.ts` + `web/vite.config.ts`.

Contrast `tsconfig.json` (daemon): `strict:true`,
`noUncheckedIndexedAccess:true`, `exactOptionalPropertyTypes:true`,
`lib:["ES2022"]`. So the web project differs in three stacked ways:
(1) strict family off, (2) indexed-access/optional exactness off,
(3) **no DOM lib at all** — replaced by the `any` stubs in `globals.d.ts`.

### 1.3 Recommended removal sequence (for Round 4 execution)

1. Add `"DOM", "DOM.Iterable"` to `lib` in `tsconfig.web.json`; delete
   `globals.d.ts` (or shrink it to only genuinely missing declarations).
   Keep `strict:false` for this step — expect a first error wave concentrated
   in `main.ts` (759 lines) and `pages/tasks.ts`.
2. Remove `@ts-nocheck` file-by-file, smallest first: `pages/audit.ts` (8),
   `state.ts` (22), `auth.ts`/`logs.ts` (31), `api.ts` (35), `pages/nodes.ts`
   (39), `ui.ts` (49), `pages/artifacts.ts` (52), `pages/retranslate.ts` (98),
   `utils.ts` (118), `pages/proxy.ts` (133), `pages/glossary.ts` (137),
   `pages/review.ts` (140), `pages/tasks.ts` (153), `main.ts` (759) last.
   Gate each step with `tsc -p tsconfig.web.json`.
3. Then tighten in order: `strictNullChecks:true` → `noImplicitAny:true` →
   `strict:true` → `noUncheckedIndexedAccess:true` (last; indexed DOM lookups
   are the long tail). `exactOptionalPropertyTypes` only if cheap.
4. Fix `tests/unit/web/runtime-smoke.test.ts` last (its stub `any`s are
   deliberate; typing it is optional and lowest value).

Risk: `main.ts` holds most inline `onclick`/`location` logic (see
`web/index.html:269` module entry); expect several hours of null-guard edits
there. Do not flip `strict:true` in the same commit as the first nocheck
removals — keep steps bisectable.

## 2. EOL / lone-LF census (recomputed)

Authoritative source: `git ls-files --eol` on the working tree (blob LF is
*normal* here: `.gitattributes` `*.ts/*.js/*.mjs/*.json/*.md eol=crlf`
normalizes blobs to LF and checks out CRLF — do not "renormalize" blobs).

HEAD totals (182 tracked): `i/lf w/crlf` 131 · `i/crlf w/crlf` 34 ·
`i/lf w/lf` **16** · `i/mixed w/mixed` **1**.

### 2.1 Working-tree pure-LF files (16) — grouped by enforcement gap

| Group | Files |
|---|---|
| Named in task (code) | `scripts/verify-nodes.ts` (18 LF), `vitest.config.ts` (10 LF) |
| Named in task (docs, still LF) | `docs/architecture/20-performance.md` (29), `docs/architecture/21-duckdb.md` (16), `docs/design/23-translation-failure-proxy-subscription.md` (396), `docs/implementation/13-test-cases.md` (68), `docs/product/09-multi-task-isolation.md` (14) |
| Mixed (1) | `docs/design/18-proxy-pool.md` (121 CRLF + 4 lone LF) |
| Other `eol=crlf`-attributed but LF in tree | `config/profiles/default.json` (7), `tsconfig.test.json` (7) |
| No attribute, LF (recommend explicit `eol=lf` or leave) | `.dockerignore`, `.gitignore`, `.github/workflows/ci.yml`, `docker-compose.yml`, `ecosystem.config.cjs`, `pnpm-lock.yaml` (3014), `pnpm-workspace.yaml` |

Note on the "31 docs" premise: at `16829bb` there were 54 files under
`docs/`; `e279358` deleted 23 and rewrote the survivors (CRLF on rewrite).
Of the **31 docs files remaining at HEAD**, only the 5 above are pure-LF and
1 is mixed — the other 25 are already `w/crlf`. The Round 4 docs job is
therefore 6 files, not 31.

### 2.2 Web files named in task

| File | `--eol` | Attribute | ESLint `linebreak-style` |
|---|---|---|---|
| `web/src/**/*.ts` (16) | `i/lf w/crlf` | `*.ts eol=crlf` | covered (`web/src/**/*.ts`) |
| `web/vite.config.ts` | `i/lf w/crlf` | `*.ts eol=crlf` | **not covered** (outside `web/src/**`) |
| `web/index.html` | `i/crlf w/crlf` | **none** | not covered (not linted) |
| `web/styles/styles.css` | `i/crlf w/crlf` | **none** | not covered (not linted) |

Current CRLF in `index.html`/`styles.css` is committed-state luck
(`i/crlf`), not policy: nothing prevents an LF rewrite. Also stale comment
in `eslint.config.mjs` (~line 65) still says web is "intentionally excluded
until t7" although the block already includes `web/src/**/*.ts`.

### 2.3 Enforcement gaps & fix options

- ESLint `linebreak-style:["error","windows"]` covers only
  `src/**`, `tests/**`, `web/src/**`. `scripts/**` is in ESLint `ignores`
  entirely; `vitest.config.ts` (root) and `web/vite.config.ts` fall outside
  every `files` glob. All three are `*.ts eol=crlf` in `.gitattributes`, so
  a fresh checkout converts them — the LF state is local drift, invisible
  to `git status` (index LF = tree LF after normalization).
- Fix (one small commit): convert the 6 docs + `scripts/verify-nodes.ts` +
  `vitest.config.ts` + `tsconfig.test.json` + `config/profiles/default.json`
  to CRLF in the tree; extend the `linebreak-style` block to
  `web/vite.config.ts`, `vitest.config.ts`, `scripts/**/*.ts` (remove
  `scripts/**` from ignores or add a dedicated block); add
  `*.html text eol=crlf` and `*.css text eol=crlf` to `.gitattributes`.
  Leave lockfile/CI/Docker LF files alone (explicit `eol=lf` if desired);
  forcing CRLF there buys nothing and churns diffs.

## 3. `classify.ts` / domain leftovers

`src/domain/` has 7 files. Importer census (src + tests):

| File | Lines | Src importers | Test importers | Verdict |
|---|---|---|---|---|
| `term/cluster.ts` | 376 | `application/term/term-normalizer.ts` | 2 | live |
| `term/normalize.ts` | 163 | `term-normalizer.ts` | 1 | live |
| `text/special.ts` | 97 | `presentation/http/routes.ts`, `application/queue/queue-service.ts` | 2 (incl. classify test) | live |
| `translation/api-schemas.ts` | 258 | 13 files (nodes, storage, proxy, run-translation, task-import) | — | live (but misplaced: DB-row + upstream-response Zod schemas in `domain/`) |
| `translation/node-port.ts` | 17 | 14 files (factory, registry, all nodes, verifier, run-translation) | — | live |
| `translation/classify.ts` | 25 | **0** | 1 (`tests/unit/translation/classify.test.ts`) | **test-only dead** |
| `translation/entry.ts` | 53 | 0 direct (only `classify.ts` imports its `EntryKind` type) | 0 | **quasi-dead** |

Detail on the two dead files:

- `classify.ts` exports only `classifyEntry(text): EntryKind`. Its sole
  importer is its own unit test. Production no-translation handling already
  goes through `domain/text/special.ts:isNoTranslationText` (used by
  `queue-service.ts`/`routes.ts`), which `classifyEntry`'s "number" branch
  merely wraps. (Unrelated namesakes are live and must not be confused:
  `application/translation/failure-classifier.ts:classifyTranslationFailure`,
  used by `run-translation.ts`; `candidate-extractor.ts:classifyKind`.)
- `entry.ts` defines `EntryKind` (9 variants:
  `normal|placeholder|code|short|long|adult|abnormal|term|number`) plus
  `Entry`, `TranslationResult`, `GlossaryTerm` — the last three have zero
  importers anywhere. A *different, incompatible* `EntryKind`
  (`plain|adult|code|keep`) is defined in `application/scheduler/types.ts:12`
  and is the one the scheduler actually uses.

Recommendation (Round 4): delete `classify.ts` + `classify.test.ts` +
`entry.ts` in one commit (or, if the team wants the classification, wire
`classifyEntry` into the import pipeline first and keep the test — do not
keep the test-only state). Optional, separate: move `api-schemas.ts` to
`infrastructure/storage/schemas.ts` (it is persistence/upstream contract,
not domain) — 13 importer updates, pure churn, defer unless touching anyway.
No other dead domain files remain (the 5 Round-2 dead files are already gone).

## 4. Schema / cast / SQL census refresh

### 4.1 Fastify route schemas — 66 routes, 50 schemed, 16 intentionally schemaless

Route registrations (`app.get/post/…`) under `src/presentation/http/`:
**66 total**; `schema:` present on the registration line for **50**.
`schema:` occurrences by file: proxy-routes 11, tasks-routes 11, ops-routes 9,
glossary-routes 8, ledger-routes 5, task-import-routes 3, nodes-routes 2,
auth 1 = 50.

The 16 schemaless routes all take **no** body/query/params input and are
intentionally schemaless, not gaps:

- No-input GETs: `GET /nodes`, `GET /audit`, `GET /audit/export`,
  `GET /settings/artifacts`, `GET /settings/entry-concurrency`,
  `GET /settings/logs`, `GET /proxy`, `GET /proxy/settings`,
  `GET /health` (server-app.ts:56)
- No-input POSTs (action-only): `POST /logs/refresh`, `POST /proxy/health`,
  `POST /proxy/pick`
- Static/WS: `GET /ui`, `GET /app`, `GET /web/*` (static-web.ts:11-13),
  `GET /ws` (routes.ts:110, websocket upgrade)

`GET /web/*` reads `req.params['*']` — the one schemaless route with a
param; it sanitizes `..` and confines to `dist-web/` manually (§5).
Optional hardening: add a params schema there; low value.

Zod boundary parsing (`*.parse(`/`.safeParse(`) in `src/`: **46 sites in
23 files** — run-translation.ts 16, proxy-fetch/task-import-service 3 each,
migrations/ledger/checkpoint/bing-node 2 each, 15 files × 1. Schemas live in
`domain/translation/api-schemas.ts` (row + upstream response shapes).

### 4.2 Type-escape casts

- `as unknown as` — **2 real sites**, both documented choke points:
  `src/infrastructure/storage/statement-cache.ts:29` (`.all() as unknown as T[]`)
  and `:33` (`.get() as unknown as T | undefined`). (A 3rd textual hit at
  :27 is the explanatory comment; `eslint.config.mjs` mentions are rule
  messages.) This matches the Rule B design: escapes confined to storage.
  Note `cachedAll/cachedGet/cachedPrepare` are used from 17 src files
  (132 call-site lines incl. repositories) — the *generic* escapes
  concentrate correctly, but callers still choose row shapes by hand.
- `as any` in `src/`: **1 site** — `presentation/http/routes/auth.ts:47`
  `(app as any).__tokenCleanup = tokenCleanup`.
- `: any` annotations are densest in tests and in three server files
  (`server-app.ts` 7, `static-web.ts` 5, `auth.ts` 5; run-translation 5) —
  mostly Fastify `req:any/reply:any` handler params. `app.use`-style
  official-typed casts (`as Env`, `as Record<string,unknown>`, response
  schema casts in node adapters) are the remaining `as` population
  (~100 ` as ` lines in src, dominated by import aliases and `as const`).

### 4.3 `prepare` / `SELECT *` (daemon src vs tests)

`.prepare(` — **src 89** (run-translation.ts 46, task-import-service.ts 14,
migrations.ts 8, node-service.ts 5, queue.ts 5, proxy-fetch.ts 3,
storage/ledger.ts 3, checkpoint.ts 2, statement-cache.ts 1,
audit-service.ts 1, cli/run.ts 1); tests 82 (task-import.test.ts 70,
storage.test.ts 12); web/scripts 0.

`SELECT *` — regex hits in src = 10, of which **real SQLite sites = 7**:
`storage/ledger.ts:50,64`, `proxy/proxy-fetch.ts:76`,
`application/node/node-service.ts:60,65`, `application/audit/audit-service.ts:44,45`.
The other 3 hits are not SQLite: header comments in
`repositories/nodes.ts:2`/`tasks.ts:2` ("explicit column list, replaces
SELECT *") and a DuckDB view string in `audit/duckdb-export.ts:25`.
Tests add 2 (`storage.test.ts` proxy tables). The 7 real sites are all
small/stable tables read through Zod row schemas — acceptable, but
`ledger.ts` (hot path) is the one worth listing columns for.

### 4.4 ESLint warnings — 0, with caveats

`eslint .` reports **0 errors / 0 warnings** across 132 files. That is
partly by construction: for `src/**`+`web/src/**` and `tests/**`, the config
turns **off** `@typescript-eslint/no-explicit-any`, `no-unused-vars`,
`ban-ts-comment`, `no-empty`, `no-control-regex`, `no-useless-escape`,
`no-undef`, `no-useless-assignment`, `prefer-const`. Rule A/B architecture
guards (layering + `as unknown` confinement) are the enforced subset.
Round 4 option: re-enable `no-unused-vars` and `no-explicit-any` as
*warnings* for `src/**` only, and count the fallout before promoting.

## 5. G1 — frontend build smoke gap: options

Current coverage of the built frontend:

- `pnpm build` (CI + Dockerfile) runs `vite build` — so a *build failure*
  is caught in CI. `dist-web/index.html` + `dist-web/assets/index-*.js`
  (66.44 kB) + `styles.css` (publicDir copy) are produced.
- `tests/unit/web/runtime-smoke.test.ts` loads the **source** modules
  (`web/src/state`, `web/src/main`) under a hand-rolled DOM stub — it never
  touches `dist-web/`. It is also `@ts-nocheck`.
- `src/presentation/http/static-web.ts` serves `dist-web/index.html` at
  `/ui` & `/app` and assets under `/web/*` with plain `readFile`; **no test
  references `dist-web` at all** (only static-web.ts, vite.config, Dockerfile,
  eslint ignores mention it).

Gap: nothing asserts the built bundle exists, is referenced by the served
HTML, or boots. A broken `base:'/web/'`, `publicDir`, or entry path (e.g.
`web/index.html:269` `<script type="module" src="/src/main.ts">`,
`:7` `/web/styles.css`) would pass lint+tests and fail only in a browser.
The vite warning "/web/styles.css doesn't exist at build time" shows the
styles link is resolved only at runtime — exactly the class of thing a
smoke test should pin.

Options:

| # | Option | Cost | Catches |
|---|---|---|---|
| A (recommended) | Vitest integration test: run `vite build` to a temp `outDir` (or reuse `pnpm build` output in CI), then Fastify `inject` `GET /ui`, the hashed asset path parsed from the built HTML, and `GET /web/styles.css`; assert 200 + content-type + asset filename present in HTML | ~1 test file, no new deps, +~1 s build in one test (mark slow/serial) | missing bundle, wrong base/publicDir, static-web regressions |
| B | Post-build node script (`scripts/smoke-web.mjs`) asserting `dist-web/index.html` exists, references an existing `assets/*.js`, and `styles.css` was copied; wire into `package.json` `build` or CI after `pnpm build` | smallest; not a test — CI-only signal unless run locally | packaging mistakes only, not serving |
| C | Playwright/headless browser against the daemon + built UI | new devDep + browser download in CI; heaviest | real boot/DOM errors; also the only option that exercises `main.ts` rendering |

Recommendation: **A now, B as its cheap pre-check inside A, C deferred**
until web typing is strict (§1) — a browser smoke over `any`-typed code
has poor signal-to-maintenance ratio today. Note A must not depend on a
pre-existing `dist-web/` from a previous local build (stale-artifact false
passes); build into `os.tmpdir()` via `--outDir` override or assert mtime.

## 6. Prioritized Round 4 execution order + risks

| P | Item | Size | Risk |
|---|---|---|---|
| P0 | §2 EOL: convert 6 docs + `scripts/verify-nodes.ts` + `vitest.config.ts` + `tsconfig.test.json` + `config/profiles/default.json`; extend `linebreak-style` to `web/vite.config.ts`/`vitest.config.ts`/`scripts/**`; add `*.html`/`*.css` to `.gitattributes`; fix stale eslint comment | small, mechanical | Low — tree-only normalization; verify `git status` clean after (index unchanged) |
| P0 | §3 delete dead `classify.ts`+`entry.ts`+`classify.test.ts` (or wire `classifyEntry` into import — pick one, no test-only state) | small | Low — confirm no importer beyond test (census above); update `docs/architecture/module-map.md:46` / traceability F8 wording |
| P1 | §5 G1 smoke option A (+B assertions) | small-medium | Low-medium — temp-outDir build inside vitest; keep out of the fast unit path |
| P1 | §1 web typing step 1–2: DOM lib, drop `globals.d.ts`, remove `@ts-nocheck` smallest→largest (`main.ts` last), `tsc -p tsconfig.web.json` per file | **largest item** | Medium-high — 1,038 lines unchecked; `main.ts` long tail; keep commits per-file-group, no strict flip in same commit |
| P2 | §1 step 3 strict tightening (`strictNullChecks`→`noImplicitAny`→`strict`→`noUncheckedIndexedAccess`); §4.4 re-enable `no-unused-vars`/`no-explicit-any` as src warnings; §4.3 explicit columns in `storage/ledger.ts` SELECTs; optional `GET /web/*` params schema; optional `api-schemas.ts` relocation | medium | Medium — each is independently revertible; do after P1 typing lands |

Cross-cutting risks: (1) CRLF churn — batch EOL conversions into their own
commit so code diffs stay reviewable, and re-run `git ls-files --eol` as the
acceptance check rather than eyeballing diffs; (2) the `e279358` docs
consolidation means Round 3 audit references (`docs/audits/architecture-audit-round3.md`)
now live inside `docs/audits/architecture-audit-archive.md` — update links
when touching docs; (3) `tsconfig.web.json` and `globals.d.ts` changes
interact with `runtime-smoke.test.ts`'s DOM stub — if DOM lib lands first,
the smoke harness's `(globalThis as any)` stubs still compile under
`tsconfig.test.json` (which has no DOM lib either), so sequence §1.3 step 1
with a smoke-test run.

## Appendix — reproduction commands

```bash
git rev-parse HEAD                     # e279358…; code-identical to 16829bb
git diff --name-only 16829bb HEAD -- ':!docs' ':!README.md'   # (empty)
npx tsc -p tsconfig.json --noEmit      # 0
npx tsc -p tsconfig.test.json --noEmit # 0
npx tsc -p tsconfig.web.json --noEmit  # 0 ( nocheck-vacuous for web/src )
npx eslint .                           # 0 errors / 0 warnings (132 files)
npx vitest run                         # 26 files / 214 tests passed
npx vite build --config web/vite.config.ts   # 0, dist-web/assets/index-*.js 66.44 kB
git ls-files --eol                     # 131 i/lf w/crlf · 34 i/crlf w/crlf · 16 w/lf · 1 mixed
grep -rn '@ts-nocheck' web tests --include='*.ts'   # 16 web/src + 1 test
grep -rn 'schema:' src/presentation/http/routes/*.ts src/presentation/http/routes.ts src/presentation/http/server-app.ts src/presentation/http/static-web.ts  # 50
grep -rn 'as unknown as' src --include='*.ts'       # statement-cache.ts:29,33 (+comment :27)
grep -rn 'SELECT \*' src --include='*.ts'           # 7 real SQLite sites (§4.3)
```

---

<a id="round-5"></a>
# Architecture audit — Round 5 (fresh census vs feb61df)

> 归档：原文取自 HEAD e621eca；状态见上方目录。

- Base commit: `feb61dfaecceb092ee14b27d03223109cd1cb807` (`refactor(round4): tighten web strictness, WS tickets, runtime baseline, EOL and any closure`), verified as current `HEAD` with a clean working tree before this audit.
- Scope of this document: audit only. This file is the sole change; no production code, config, or dependency was modified.
- Method: recomputed every Round 4 leftover from scratch (word-level census of `web/src`, grep of WS/token paths in `web/src` + `src`, config reads for CI/Docker/ESLint/Vitest, import-vs-`package.json` dependency comparison, and a full baseline gate run). Numbers below are fresh counts on `feb61df`, not carried-over Round 4 estimates.

## Baseline gates on feb61df

| Gate | Command | Result |
| --- | --- | --- |
| Lint (ESLint + 3× `tsc --noEmit` incl. web/test) | `pnpm lint` | exit 0 |
| Build (server `tsc` + Vite web) | `pnpm build` | exit 0 (`dist-web` bundle 62.64 kB, gzip 17.20 kB) |
| Tests | `pnpm test` | exit 0 — 26 test files, 222 tests passed (~6 s) |
| Coverage probe | `npx vitest run --coverage` | exit 1 — `MISSING DEPENDENCY Cannot find dependency '@vitest/coverage-v8'` (see §5) |
| Docker daemon | `docker info` | client 29.8.1 present, daemon unreachable (see §4) |

Round 5 implementation work must keep all three green gates green; any census reduction that breaks `tsc -p tsconfig.web.json` or the CRLF `linebreak-style` rule is a regression, not progress.

## 1. `web/src` explicit-`any` census (recomputed)

Word-level census (`\bany\b`) over `web/src/**/*.ts`: **151 lines in 16 files, 172 `any` tokens**. One of the 151 lines is a comment (`web/src/globals.d.ts:3`, "declared as any"), so code sites = **150** — matching the Round 4 gate's “~151” claim exactly; no drift since Round 4. Kind split (per line, categories overlap): `: any` 144 lines, `as any` 7 lines (`web/src/main.ts` none; in `pages/review.ts:75`, `pages/tasks.ts:147`, `state.ts:19`, `utils.ts:44,56,109` + 1 `<any`-family line). `catch (e: any)` / `catch (_: any)` alone accounts for 26 lines.

| Lines (tokens) | File |
| --- | --- |
| 43 (50) | `web/src/main.ts` (766 lines total — import flow, event handlers, catch clauses, `ctx: any`) |
| 20 (21) | `web/src/pages/proxy.ts` |
| 16 (16) | `web/src/globals.d.ts` — 15 `declare var …: any` stubs + 1 comment line |
| 14 (15) | `web/src/utils.ts` |
| 10 (12) | `web/src/pages/review.ts` |
| 9 (10) | `web/src/pages/glossary.ts` |
| 8 (10) | `web/src/pages/retranslate.ts` |
| 8 (9) | `web/src/pages/tasks.ts` |
| 6 (6) | `web/src/pages/artifacts.ts` |
| 4 (10) | `web/src/ui.ts` |
| 3 (3) | `web/src/auth.ts` (all `catch (_: any)`) |
| 3 (3) | `web/src/pages/nodes.ts` |
| 3 (3) | `web/src/state.ts` (`export const state: any`, `pageSizeFor(key: any)`, 1 cast) |
| 2 (2) | `web/src/pages/logs.ts` |
| 1 (1) | `web/src/api.ts` (`opts?: any`) |
| 1 (1) | `web/src/pages/audit.ts` |

Root cause is structural, not 150 independent lapses:

1. **No DOM lib.** `tsconfig.web.json` sets `"lib": ["ES2022"]` (no `DOM`), so `web/src/globals.d.ts` hand-declares 15 browser globals (`document`, `window`, `location`, `localStorage`, `fetch`, `FileReader`, `WebSocket`, `confirm`, `prompt`, `alert`, `URL`, `setTimeout`, `clearTimeout`, `setInterval`, `clearInterval`) as `any`. Every DOM callback annotation (`(btn: any)`, `(e: any)`) is downstream of this.
2. **Untyped shared state/context.** `web/src/state.ts:2` exports `state: any`; each of the 9 page loaders takes `ctx: any` (`loadArtifacts`, `loadAudit(_ctx)`, `loadGlossary`, `loadLogs`, `loadNodes`, `loadProxy`, `loadRetranslate(ctx, taskId)`, `loadReview(ctx, taskId)`, `loadTasks(ctx, force)`), and `web/src/main.ts:39` mirrors it with `let ctx: any`.
3. **Untyped boundaries.** `web/src/api.ts:20` `opts?: any` (mutated with `o.headers.Authorization`), catch clauses everywhere accessing `e.message` directly, and the import-flow functions in `main.ts` (`readFileAsText(file: any, …): Promise<any>`, `parseFileToEntries(file: any)`, `submitImportPayload(payload: any)`, `waitForImportCompletion(taskId: any, opts: any)`).

### Eradication sequence (for the implementation task)

1. Add `"DOM"` (and if needed `"DOM.Iterable"`) to `tsconfig.web.json` `lib` and delete the `globals.d.ts` stubs **in the same change** — keeping both redeclares every global and fails `tsc`. Expect a one-time error surge (implicit-`any` params that were silently `any`-typed via the stubs); that surge is the work list, not a blocker.
2. Type `state` in `web/src/state.ts` (`interface WebState` + `pageSizes: Record<string, number>` kills `state.ts:19` cast) and define one shared `PageCtx` interface (in `state.ts` or a new `types.ts`) replacing all 9 `ctx: any` page signatures and `main.ts`'s `ctx`.
3. Small files next: `auth.ts` (drop `_: any` catch annotations), `api.ts` (`opts?: RequestInit`-shaped param with a mutable-headers local type), `ui.ts` (`showToast(msg: string, type: 'error'|'ok')`, `pager` params typed; note `t._timer` needs a declared field or a `WeakMap`/cast through a typed container — do not reintroduce `as any`), `utils.ts` (param types + `Record<string,string>` maps replacing the 3 casts).
4. Pages: replace `(btn: any)`/`(e: any)` with generics (`querySelectorAll<HTMLButtonElement>(…)`, `HTMLInputElement`/`HTMLSelectElement` for `nodes.ts`), typed API row interfaces instead of `(x: any)` row callbacks — row shapes already exist server-side (`src/domain/translation/api-schemas.ts` zod schemas are the reference; mirroring them as web interfaces is preferable to inventing new shapes).
5. `main.ts` last (largest, import flow): `File` for file params, `unknown` + narrowing for parsed JSON (`normalizeImportedEntries(raw: unknown)`), a shared `errMsg(e: unknown): string` helper in `utils.ts` replacing `e.message` catch access (preserving the existing user-facing Chinese strings verbatim), and `path?: string` for `loadReview/loadRetranslate(taskId?: any)` wrappers.
6. Flip ESLint (see §2) only when the census reaches 0; verify with both the census grep and `pnpm lint`.

## 2. ESLint `no-explicit-any` state

`eslint.config.mjs` currently has one combined block for `src/**/*.ts` **and** `web/src/**/*.ts` with `"@typescript-eslint/no-explicit-any": "off"`, followed later by a `src/**/*.ts`-only block setting it to `"error"` (Round 4 comment: “web/src keeps ‘off’ … tighten separately if desired”). Verified live with `--print-config`: `web/src/main.ts` → severity 0 (off), `src/presentation/http/routes/auth.ts` → severity 2 (error).

Round 5 fix (same change that lands the §1 eradication): add a web-specific block **after** the combined block (flat config: later block wins per rule for matching files):

```js
{ files: ["web/src/**/*.ts"], rules: { "@typescript-eslint/no-explicit-any": "error" } }
```

Do not flip it before the census hits 0 — `pnpm lint` (and therefore CI) would go red on 150 sites. An interim `"warn"` ratchet is possible but pointless churn; the census is small enough to finish in one pass. Note the naive grep count (151) includes the `globals.d.ts` comment line; ESLint counts code sites only, so “grep = 0” and “ESLint error = clean” must both hold after deleting `globals.d.ts`.

## 3. Legacy WS `?token=` acceptance — frontend already migrated

**Frontend is ticket-only already.** `web/src/main.ts:626-639`: `fetchWsTicket()` POSTs `/auth/ws-ticket` with the Bearer login token, then opens `new WebSocket(… '/ws' + '?ticket=' + encodeURIComponent(ticket))`. A grep for `?token=` / `token=` URL construction over `web/src` finds **zero** hits; `Bearer` occurrences in `web/src` are only the REST calls in `web/src/api.ts:8,24,29` and the ticket request itself (`main.ts:629`) — none on the WS URL. (Browser `WebSocket` cannot set headers, which is exactly why the ticket-in-query design exists.)

**Server legacy branch remains** in `src/presentation/http/routes/auth.ts` `preHandler` (lines 82–85): if no `Authorization` header, it synthesises `Bearer ${qToken}` from `req.query.token`. Two facts widen the blast radius beyond `/ws`: this `preHandler` is global, so `?token=` is currently accepted on **every** authenticated route, not just the WS handshake; and the ticket branch (lines 76–80) is likewise global — any route carrying `?ticket=` consumes a ticket. Removal spec for Round 5:

1. Delete the `qToken` synthesis (lines 83–84); keep the `Authorization: Bearer` header path untouched (REST clients in `web/src/api.ts` depend on it) and keep the ticket branch.
2. Rewrite the stale header comment (lines 8–11) which still claims “现有 Web 客户端仍以 `?token=` 连接 /ws” — false on `feb61df` per the grep above.
3. Flip `tests/integration/http/ws-handshake.test.ts:43-47` (“accepts /ws?token=valid”) to assert 401 rejection; the existing “rejects /ws?token=invalid” (line 80) and the ticket single-use/expiry tests (lines 54–100) already cover the replacement behaviour. `validToken` stays needed for the ticket-issuance tests.
4. Optional hardening decision (flag, don't silently bundle): scope the `?ticket=` branch to `/ws` only, since a ticket presented to any other route is currently consumed-and-accepted. Decide explicitly in the implementation task; it is separable from the `?token=` removal.
5. `src/presentation/http/server-app.ts:20` URL redaction already masks both `token` and `ticket` params — keep the `token` alternative as defence-in-depth even after removal.

Risk is low: the only in-repo `?token=` producer left is the test being flipped. Residual risk is unseen external WS clients using `?token=` — none exist in-repo; if any deployment imports the web UI from this repo, it gets the ticket-only client automatically.

## 4. Docker / CI state

`Dockerfile` (multi-stage, already fixed in Round 4): build stage `node:22.21.1-alpine` + `corepack pnpm@12.11.2`, `pnpm install --frozen-lockfile`, `COPY . .`, `pnpm build`; runtime stage reinstalls `--prod`, copies `dist`, `dist-web`, `config`, creates `data/` chowned to `node`, `USER node`, `EXPOSE 3000`, `HEALTHCHECK … wget -qO- http://127.0.0.1:3000/readyz`, `CMD ["node", "dist/runtime/daemon/server.js"]`. `.dockerignore` excludes `node_modules`, `dist`, `dist-web`, `.git`, `data`, `*.sqlite`, `*.log`. `docker-compose.yml` maps `3000:3000`, mounts `./data:/app/data`, `PROXY_ENABLED=false`, `restart: unless-stopped`.

`.github/workflows/ci.yml` (push + PR, `ubuntu-latest`): checkout → `pnpm/action-setup@v4` (12.11.2) → `setup-node` with `.nvmrc` + pnpm cache → `pnpm install --frozen-lockfile` → `pnpm lint` → `pnpm build` → `pnpm test`. **There is no Docker build job and no coverage step.**

Local verification is currently impossible in this environment: `docker --version` reports 29.8.1, but `docker info` fails with `failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine … The system cannot find the file specified` — Docker Desktop's Linux engine is not running. Round 5 options, in preference order:

1. **CI docker-build gate (durable, recommended):** add a `docker` job to `ci.yml` (`docker build .` plus a short run + `GET /readyz` smoke, or `docker/build-push-action` with `push: false`). This verifies the Dockerfile on every push/PR regardless of local daemon state — the exact failure mode (wrong Node base for `node:sqlite`) that Round 4 fixed would otherwise only be caught manually.
2. **Local build/run** if/when Docker Desktop is started: `docker build -t translate:r5 .`, `docker run --rm -p 3000:3000 translate:r5`, then `curl localhost:3000/health` and `/readyz`, plus a WS ticket handshake smoke. Record output in the implementation PR.

Either way, “Docker verified” must mean an actual image build + `/readyz` response, not a Dockerfile read-through.

## 5. Coverage — absent, and not cheaply measurable today

Absence is total: `vitest.config.ts` has no `coverage` block; `package.json` has no `@vitest/coverage-*` dependency; `ci.yml` has no coverage step or artifact. The probe `npx vitest run --coverage` fails immediately with `MISSING DEPENDENCY Cannot find dependency '@vitest/coverage-v8'` (exit 1), so **no baseline percentage exists and none can be produced without adding the provider package** — which is implementation work, out of scope for this audit (sole-change constraint). Cheap proxies on `feb61df`: 26 test files / 222 tests against 7,806 lines of `src/**/*.ts` and 2,557 lines of `tests/**/*.ts` (test:src line ratio ≈ 0.33).

Round 5 execution: add `@vitest/coverage-v8` matched to the installed Vitest 3.x line, run once to measure, **then** set thresholds (a blind-set threshold will either fail CI immediately or be set so low it means nothing). Recommended ratchet: first PR lands the provider + `coverage: { provider: 'v8', include: ['src/**'] }` with thresholds at measured-value-minus-margin (or report-only for one PR), wires `pnpm test -- --coverage` into CI; tighten thresholds in a follow-up once the baseline is visible. Exclude `tests/**`, `src/runtime/daemon/server.ts` bootstrap glue, and generated dist from coverage scope explicitly if the first report shows them dominating.

## 6. Unused-dependency candidates (deps vs imports)

Complete manual cross-check of all 17 declared dependencies (8 runtime, 9 dev) against imports in `src/`, `web/src/`, `tests/`, `scripts/`, and root configs:

| Dependency | Verdict |
| --- | --- |
| `pino-pretty` (runtime) | **Sole strong removal candidate.** Zero imports and zero string references (`transport: { target: 'pino-pretty' }` pattern) anywhere in `src/`, `scripts/`, `ecosystem.config.cjs`, or CI. `src/infrastructure/logging/logger.ts` writes via `pino.multistream` to stdout + file destination; pretty-printing is never activated. Remove it. |
| `@types/node`, `eslint`, `tsx`, `typescript` (dev) | Appear import-less but are tooling: types are consumed implicitly by `tsc`; `eslint`/`tsx` are binaries in `lint`/`dev`/`cli`/`merge` scripts; `typescript` provides `tsc`. Keep — a naive depcheck run needs `ignore-matches` for these to avoid false positives. |
| All other 12 | Imported: `@fastify/websocket`, `fastify`, `https-proxy-agent`, `socks-proxy-agent`, `pino`, `yaml`, `zod` (runtime); `@eslint/js`, `globals`, `typescript-eslint` (eslint config), `vite` (`web/vite.config.ts` + build script), `vitest` (28 files). Keep. |

`depcheck` is not installed; the table above is the manual equivalent. The implementation PR should remove `pino-pretty` and re-run `pnpm lint && pnpm build && pnpm test` (any hidden runtime `require('pino-pretty')` would surface in tests or boot); optionally add `depcheck` as a one-off CI check with binary/type ignores so this backlog doesn't regrow silently. Note the coverage provider addition (§5) will add `@vitest/coverage-v8` to devDependencies in the same period — land the removal and the addition as separate commits so the lockfile diff stays reviewable.

## 7. Prioritized Round 5 execution order + risks

| Order | Work | Size / risk | Why here |
| --- | --- | --- | --- |
| P1 | Legacy `?token=` removal (§3): `auth.ts` branch + stale comment, flip one test | Small / low | Frontend already ticket-only; pure server-side subtraction with existing ticket tests as the safety net. Closes the long-lived-token-in-URL exposure first. |
| P2 | Docker verification (§4): CI `docker build` + `/readyz` smoke gate; local run too if daemon available | Small / low | Independent of P1/P3; converts a Round 4 manual fix into a permanent gate. Do early because CI changes are review-cheap while P3 is in flight. |
| P3 | Web `any` eradication (§1) + ESLint web block flip (§2) | Large / medium | The bulk of the round; touches conditional user-facing strings and the import flow. Sequence inside: DOM lib + stub deletion → `state`/`PageCtx` types → small files (`auth`, `api`, `ui`, `utils`) → pages → `main.ts` → flip `no-explicit-any: error` for `web/src/**` in the same final change. Gate every step with `pnpm lint` (includes `tsconfig.web`). |
| P4 | Coverage (§5): add `@vitest/coverage-v8`, measure, set ratcheted thresholds, CI step | Medium / low-medium | Depends on nothing, but threshold-setting depends on the first measured run — a two-step (measure → tighten) shape that shouldn't block P3. |
| P5 | `pino-pretty` removal (+ optional depcheck CI) (§6) | Trivial / low | Bundle last or with P4's dependency change (separate commits). Verify boot/tests after removal. |

Cross-cutting risks:

- **DOM-lib flip surge (P3):** adding `"DOM"` while `globals.d.ts` still exists produces duplicate-declaration errors; deleting stubs first produces hundreds of implicit-`any`/missing-name errors. Either way the intermediate state is red — land it as one commit on a branch where only the final state must be green, and keep the diff free of behaviour changes so the error list is purely mechanical.
- **`ctx` circularity (P3):** page modules receive callbacks from `main.ts`; typing `PageCtx` by importing from `main.ts` would create a cycle. Define the context interface in `state.ts` (already imported by pages) or a leaf `types.ts`.
- **Catch-clause string drift (P3):** many `e.message` sites feed Chinese toast text; the `errMsg(unknown)` helper must reproduce exact strings (including current `e && e.message ? … : e` fallback shapes) or UI text changes silently.
- **Ticket-scope creep (P1):** scoping `?ticket=` to `/ws` only is a behaviour change beyond `?token=` removal; decide explicitly, don't smuggle it in.
- **Docker daemon unavailability (§4):** if Docker Desktop stays down locally, the CI gate is not a fallback — it is the verification. Don't mark Docker “verified” from a config read.
- **CRLF gate (all web work):** `linebreak-style: windows` is error-level for `web/src/**`; edits must preserve CRLF or `pnpm lint` fails for reasons unrelated to typing.
- **Threshold theatre (P4):** setting coverage thresholds before measuring guarantees either red CI or meaningless numbers. Measure first, ratchet second.

## Appendix — reproduction commands

```bash
git rev-parse HEAD                                   # feb61dfaecceb092ee14b27d03223109cd1cb807
grep -rn '\bany\b' web/src --include='*.ts'          # 151 lines / 16 files (150 code + 1 comment)
grep -rn '?token=\|?ticket=' web/src src tests --include='*.ts'
npx eslint --print-config web/src/main.ts | grep -A2 no-explicit-any   # severity 0 (off)
npx eslint --print-config src/presentation/http/routes/auth.ts | grep -A2 no-explicit-any  # severity 2 (error)
docker info                                          # daemon unreachable in this environment
npx vitest run --coverage                            # MISSING DEPENDENCY '@vitest/coverage-v8'
pnpm lint && pnpm build && pnpm test                 # baseline: all exit 0, 222 tests passed
```
