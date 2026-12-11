# 架构审计 Round 2（t1 · architect）— 对 HEAD `a04e8b6` 复验 backlog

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

## 规模快照（HEAD）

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

## 1. P0-2 整文件读日志 — **CONFIRMED**（两处都在，且第三处同病）

1. **WS 定时推送** `src/runtime/daemon/server.ts:251-264`：每 3 秒 `readFile(env.LOG_PATH,'utf8')`
   整文件读入后 `content.split('\\n').slice(-20)` 只取尾 20 行广播。日志越大、每 3 秒的分配/延迟越高；
   10MB 轮转（`server.ts:226-239`，仅在每 5 分钟的清理任务里）只能兜底到 ~10MB 量级，轮转失败/间隔内仍全量读。
2. **GET /logs** `src/runtime/daemon/ops-routes.ts:198-246`：先 `readFile(env.LOG_PATH,'utf8')`（:206）
   整文件 `split`，再在内存里做 date 过滤(:208-221)、`q` 搜索(:222-223)、level 过滤(:224-235)、
   offset/limit 与 tail 切片(:236-241)；无参时也先全读再 `slice(-100)`(:238-240)。
3. **POST /logs/refresh**（同文件 :189-196，backlog 未单列）：同样整文件 `readFile` 只为数 `lines.length`。

改法（不变）：`fs/promises` open + 按字节区间读尾部 / 按日期定位区间的 tail-read 共享 helper，
三处共用；过滤型查询（date/q/level）至少先按尾部字节窗口或分块流式扫，避免整文件进内存。

## 2. P0-3 WS 未鉴权 — **CONFIRMED（已坐实，不是存疑）**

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

## 3. P0-1 / P0-4 — **PARTIAL（Round 1 已做主体，两条 t10 非阻塞 memo 均成立）**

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

## 4. routes.ts 剩余拆分 — **CONFIRMED（glossary 一项 DONE，其余全在原地）**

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

## 5. 存储层旁路 — **CONFIRMED（计数已更新；仓储层与版本化迁移均未落地）**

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

## 6. 同步 I/O、类型逃逸与入参校验 — **CONFIRMED（三块均未收口；仅 proxy-fetch 一处已修，见 §3）**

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

## 7. server.ts 职责与前端单体 — **server CONFIRMED；前端 PARTIAL**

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

## 8. 工程化与测试 — **CONFIRMED（lint 规则零落地；测试盲区需按新证据订正）**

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

## 9. Round 2 执行顺序（建议；每步沿用既有验证标准）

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

## 附：判定汇总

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
