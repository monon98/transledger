# 架构决策记录（ADR）

现状基线：2026-12-22（HEAD e621eca）

> 本文件实际收录 **6 条 ADR（ADR-0001 ~ ADR-0006）** 以及合并自 `15-decisions.md` 的 **9 条已确认事项**（历史确认记录）。全历史没有 ADR-0007 ~ ADR-0009；不要把 9 条确认事项误当作 9 条 ADR。以下原文保留为历史；已被后续代码取代的决定在原文后加「现状注记（2026-12-22，HEAD e621eca）」。

每条 ADR 记录一个已落地的决策：背景、决策、后果与证据代码路径。
原始决策素材源：15-decisions.md（已合并至本文件，确认记录）。

## ADR-0001 · 保留 domain 纯逻辑层但收缩（删死代码）

- 背景：`src/domain/` 共 11 文件、864 行、零外部 import；其中 5 个文件在 src+tests 中零引用。
- 决策：保留有真实消费者的纯逻辑内核——`translation/node-port.ts`（翻译节点端口契约）、
  `term/{normalize,cluster}`、`text/special`、`translation/{entry,classify}`、
  `translation/api-schemas.ts`；删除零引用文件 `glossary/glossary.ts`、
  `translation/mask.ts`、`translation/validate.ts`、`quality/gate.ts`（已被
  `src/application/quality/` 替代）、`ratelimit/policy.ts`。不新建第二套 domain 层。
- 后果：`infrastructure/nodes/*` 实现 domain 端口、application 消费端口，
  依赖方向不反转（ESLint Rule A 守护）。证据：[audits/architecture-audit-archive.md](../../audits/architecture-audit-archive.md)（t13）。

**现状注记（2026-12-22，HEAD e621eca）**：决定中列举的 domain 文件清单与“保留 entry/classify”的具体处置已被后续代码取代。当前 `src/domain/` 仍为 11 个文件，但已不存在 `translation/entry.ts`、`translation/classify.ts`，也不存在 `glossary/glossary.ts`、`translation/mask.ts`、`translation/validate.ts`、`quality/gate.ts`、`ratelimit/policy.ts`；现存 11 文件为 `nodes/node-update.ts`、`proxy/proxy-settings.ts`、`term/{cluster,normalize,term-conflicts,term-matcher}.ts`、`text/{rules,special}.ts`、`translation/{api-schemas,manual-entry,node-port}.ts`。文本分类现由 `src/domain/text/rules.ts` 的规则注册表 `classifyEntryText` 承担。保留 domain 纯逻辑层、不新建第二套 domain 层、依赖方向不反转的原则仍成立。证据归档（历史）：[architecture-audit-archive.md](../../audits/architecture-audit-archive.md)（t13）。

## ADR-0002 · Web 前端 TS+Vite，单一产物 dist-web（根目录）

- 背景：前端原为 `web/` 下原生 JS 就地服务（`web/app.js`、`web/js/*`），无类型、无构建。
- 决策：源码迁至 `web/src/` TypeScript（`web/index.html` 为 Vite 入口，`web/vite.config.ts`
  root=`web`、base=`/web/`），单一输出到仓库根 `dist-web/`（outDir=`../dist-web`）；
  daemon 经 `src/presentation/http/static-web.ts` 从 `dist-web/` 服务，
  Dockerfile `COPY --from=build /app/dist-web ./dist-web`。
- 偏离说明：t13 建议输出为 `web/dist/`（D1），实际落地为根 `dist-web/`；
  代码与 Docker 两处一致，文档以代码为准。不采用 Vite dev-server（66 条路由挂根路径、无 `/api` 前缀），
  开发循环用 `vite build --watch`（`build:web` 脚本）。
- 后果：`web/**` 旧 JS 已删除，冒烟测试改引 `web/src`（`tests/unit/web/runtime-smoke.test.ts`）。

**现状注记（2026-12-22，HEAD e621eca）**：**仍有效**。`web/vite.config.ts` 仍为 root `web`、base `/web/`、publicDir `styles`、outDir `../dist-web`（`emptyOutDir: true`）；`web/src/` 为 TypeScript，`tsconfig.web.json` 开启 `strict` 与 `ES2022/DOM/DOM.Iterable` lib，`web/src` 无 `@ts-nocheck`；旧 `web/app.js`、`web/js/*` 不存在；`src/presentation/http/static-web.ts` 仍从 `dist-web` 提供静态资源；Dockerfile 仍 `COPY --from=build /app/dist-web ./dist-web`。

## ADR-0003 · 行尾策略：CRLF 统一（.gitattributes）

- 背景：Round 3 起始时仓库 LF/CRLF 混杂（123 LF / 77 CRLF / 3 mixed），无 `.gitattributes`。
- 决策：新增 `.gitattributes`，`*.ts/*.js/*.mjs/*.json/*.md` 统一 `text eol=crlf`；
  ESLint `linebreak-style`（windows）守护 src/tests/web-src。
- 后果：新增/修改文件必须 CRLF（loneLF=0）；`*.mjs` 等豁免行尾规则者仍按属性归一。
  历史审计文档内容不回写（仅路径引用在新文档层换算）。

**现状注记（2026-12-22，HEAD e621eca）**：**仍有效**。`.gitattributes` 当前将 `*.ts/*.js/*.mjs/*.cjs/*.json/*.md/*.html/*.css/*.yml/*.yaml` 统一为 `text eol=crlf`；例外为 LF：`pnpm-lock.yaml`、`.dockerignore`、`.gitignore`、`.nvmrc`、`eslint.config.mjs`。`eslint.config.mjs` 的 `linebreak-style` 规则配置为 `windows`（约 :96、:214）。本页及本次回写文档均为 CRLF。

## ADR-0004 · 构建产物：declaration 关闭、sourceMap 保留

- 背景：`tsconfig.json` 原 `declaration: true`，但全仓零 `.d.ts` 消费者
  （`package.json` 无 `types`/`exports`，无 dist 间引用），仅白生 86 个声明文件。
- 决策：`declaration: false` 并加注记；`sourceMap: true` 保留（调试/日志定位需要 `*.js.map`）。
- 后果：干净重建产物 0 个 `.d.ts`、86 个 `.js.map`；若未来对外发布类型再行加回。

**现状注记（2026-12-22，HEAD e621eca）**：**仍有效**。`tsconfig.json` 当前 `declaration: false`、`sourceMap: true`、`strict: true`、`noUncheckedIndexedAccess: true`、`lib: ["ES2022"]`。`package.json` 仍无 `types`/`exports` 字段。

## ADR-0005 · 翻译节点创建收口到 factory（Rule C）

- 背景：glossary/ledger 路由各维护一份动态 import 具体翻译节点类的映射（27 处 Rule C 违规），
  与 `NodeRegistry` 并行。
- 决策：新增 `src/infrastructure/nodes/factory.ts`
  （`createNodeById`/`listNodeIds`/`createNodeRegistry`/`buildNodeAdapterMap`），
  路由层经 `buildNodeAdapterMap()` 按规范顺序取适配器（google-free 优先），
  ledger 取显式 8 翻译节点子集；每次请求新建实例。
- 后果：ESLint Rule C 在该两文件的违规清零；新增翻译节点只需在 factory/注册表登记一处。

**现状注记（2026-12-23，HEAD c6f8040 + A1–A4 及代理/账本路由续拆工作树）**：**仍有效**。`src/infrastructure/nodes/factory.ts` 仍导出 `createNodeById`、`listNodeIds`、`createNodeRegistry`、`buildNodeAdapterMap`；`src/presentation/http/routes/glossary/glossary-term-translator.ts:9/39` 经 factory 取适配器；`src/presentation/http/routes/ledger-routes.ts:8/22` 仍以 factory 的 `buildNodeAdapterMap` 作为默认注入传给 `registerLedgerRoutes`（单条操作子路由在 `routes/ledger/ledger-entry-routes.ts:16/26` 接收注入的适配器工厂）；ledger 显式 8 节点子集为 `['google-free','google-internal','mymemory','bing','alibaba','lara','lingvanex','bilibili']`。翻译运行路径 `run-translation.ts` 仍有直接 `import` 节点类并 `nodeRegistry.add(new MyMemoryNode())` 的代码（factory 收口范围是路由层，未覆盖全部运行路径）。

## ADR-0006 · HTTP 层归位 presentation/http，daemon 仅保留引导

- 背景：HTTP 路由与静态服务原位于 `src/runtime/daemon/`，与 CLI 的 `src/presentation/cli/`
  分属两套入口命名（t1 审计 D-1）。
- 决策：12 个 HTTP 文件迁至 `src/presentation/http/`（routes 按域拆分），
  `src/config/` 收口 env/profile-loader，`buildServer` 抽至
  `src/presentation/http/server-app.ts`；`src/runtime/daemon/server.ts` 仅引导并转出
  `buildServer`，产物路径 `dist/runtime/daemon/server.js` 保持不变（`package.json` `main`、
  PM2、Dockerfile 均依赖此路径）。
- 后果：入口层与进程层解耦；后续路由改动不触及启动路径。证据：
  [audits/architecture-audit-archive.md](../../audits/architecture-audit-archive.md) §8 与 t12 交付记录。

**现状注记（2026-12-23，HEAD c6f8040 + A1–A4 及代理/账本路由续拆工作树）**：**仍有效**。当前 `src/presentation/http/` 顶层有 `server-app.ts`、`static-web.ts`、`ws-push.ts`、`http-helpers.ts`、`audit-csv.ts`，路由注册根已合入 `routes/index.ts`（原顶层 `routes.ts`）；`routes/` 下另有 `auth.ts`、`glossary-routes.ts`、`ledger-routes.ts`、`nodes-routes.ts`、`ops-routes.ts`、`proxy-routes.ts`、`task-import-routes.ts`、`tasks-routes.ts`，并新增 `routes/proxy/` 与 `routes/ledger/` 子目录分别承载代理/账本路由实现（入口仍装配并注册）；`src/config/` 有 `env.ts` 与 `profile-loader`。`src/runtime/daemon/server.ts` 仅 import 并 re-export `buildServer`（`../../presentation/http/server-app.js`）；产物入口仍为 `dist/runtime/daemon/server.js`。

## 已确认事项（合并自 15-decisions.md）

## 15 · 决策与确认记录

### 已确认事项

1. ✅ 技术栈：TypeScript + Fastify + 原生 HTML/JS（前端 web/ 改为 TypeScript + Vite 构建）
2. ✅ 存储：SQLite (WAL) 主存储，保留 JSONL 导出；node:sqlite，Node ≥22.5
3. ✅ 本地模型翻译节点默认关闭
4. ✅ 付费翻译节点优先级放低（免费翻译节点跑通后再开始）
5. ✅ 成人内容分类仅关键词（低成本）；基础词表选用 `google-profanity-words`，不作为可配置项管理
6. ✅ 简单认证：AUTH_ENABLED env-gated，默认关闭，单用户口令；生产必须显式开启
7. ✅ 翻译节点管理：翻译节点 CRUD 通过 API；NodeRegistry 为内存列表（无健康检查）
8. ✅ 任务三种创建场景 + 完成清理/强制导出

### 已确认事项（追加）

9. ✅ DuckDB/Parquet 离线分析：可以使用，作为 M5 可选能力（离线报表/术语聚合/质量趋势）。

### 逐条现状注记（2026-12-22，HEAD e621eca）

> 以下为对上述历史确认记录的现行核对；原文保留不改。

1. **技术栈**：后端 TypeScript + Fastify 5 仍成立；**前端“原生 HTML/JS”已被取代**——当前 `web/src/` 为 TypeScript（`strict` + DOM lib，无 `@ts-nocheck`），由 Vite `^8.4.2` 构建到根 `dist-web/`（详见 ADR-0002 现状注记）。该前端部分已被后续代码取代。
2. **存储**：仍成立——`node:sqlite` `DatabaseSync`，WAL 主存储；Node `>=22.5.0`（`.nvmrc`/Docker 固定 22.21.1）。JSONL 目前仅由离线函数 `exportLedgerForDuckDb` 生成（未接 HTTP/CLI，仅单测引用），不是已接入的导出服务（见 [21-duckdb.md](../21-duckdb.md)）。
3. **本地模型默认关闭**：仍成立——`src/infrastructure/storage/seeds.ts` 中 `local-llama` `enabled: 0`。
4. **付费节点优先级放低**：默认配置仍如此——`seeds.ts` 中 `paid-api` `enabled: 0`、`priority: 1`（低于免费节点）；是否曾“跑通后再开始”属历史过程，现状默认不启用。
5. **成人内容分类仅关键词 / google-profanity-words**：**该决定已被取代**。现行 `run-translation.ts` 使用 `content-shield` 的 `ContentShieldDetector`（`languages: ['en','zh','ja']`、`categories: ['sexual']`、`fuzzyMatching: false`），按文本检测并瞬时使用，不落库；`package.json` 无 `google-profanity-words` 依赖，也不是可配置关键词列表。
6. **简单认证默认关闭**：**该决定中“默认关闭”部分已被取代**。现行 `src/config/env.ts` 定义 `AUTH_ENABLED: z.string().optional().transform((v) => v !== 'false')`：未设置时解析为 `true`（启用认证），仅显式 `AUTH_ENABLED=false` 关闭；`auth.ts` 在启用时对 REST 要求 Bearer token、对 `/ws` 要求一次性 `?ticket=`（`/auth/ws-ticket`，TTL 60s），对 `/auth/login` 按 IP 做失败限流；单用户 `ADMIN_USER`/`ADMIN_PASS` 仍为 env 配置。生产部署如需关闭认证必须显式设置 `AUTH_ENABLED=false`（不建议）。
7. **翻译节点管理 / NodeRegistry 内存列表无健康检查**：**已被部分取代**。当前节点配置持久化在 SQLite `nodes` 表（`seeds.ts` 10 个默认节点）；HTTP API 提供 `GET /nodes`、`POST /nodes/:id` 与 `POST /nodes/:id/enabled`（`src/presentation/http/routes/nodes-routes.ts`），按 `parseNodePatch` 更新 `enabled`/`priority` 并落库，不是纯内存列表、也不是完整 CRUD（未见创建/删除节点路由）；`NodeRegistry`（`src/infrastructure/nodes/registry.ts`）仍是运行时内存注册表（`run-translation.ts` 构建使用）。`verifyNode()` 校验函数存在于 `src/application/nodes/verifier.ts`（A3 前为 `src/application/node/verifier.ts`），但仅被单测引用，未接 HTTP 路由，也无定时健康检查接线（本次未浏览器实测 UI 管理页面）。
8. **任务三种创建场景 + 完成清理/强制导出**：保留为历史确认记录；本子任务**未逐项复核**“三种创建场景”与强制导出的当前完整行为（未验证）。已核对的相邻事实：`cleanup-jobs.ts` 做过期任务删除、崩溃恢复（`running→pending`、`claimed→pending`）、孤儿备份/术语清理、产物保留期清理；任务删除需先导出由 `src/application/task/cleanup.ts` `canDeleteTask(hasExported)` 表达；当前接口与语义以 [system.md](../system.md) 与设计文档为准。
9. **DuckDB/Parquet 离线分析（M5 可选）**：**当前未达到“Parquet 离线分析已可用”**。现状仅 `src/application/audit/duckdb-export.ts` 的离线函数 `exportLedgerForDuckDb`，由调用方传入 ledger 行并输出 JSONL + SQL（视图 + 3 条查询）；**不生成 Parquet、不连接 DuckDB、无 HTTP 路由、无 CLI 命令、无自动触发**，仅有单测引用。SQL 中第 2 条按 `node_id`/`duration_ms` 查询而 JSONL 键为 `nodeId`/`durationMs`，疑似列名不一致，待验证。详见 [21-duckdb.md](../21-duckdb.md)。

### 开放问题

- （无）所有 M1–M5 所需方案已确认。

**现状注记**：该“无开放问题”是 2026-12-05 历史记录；后续代码演进中已知存在未接线/未实现项（如实时推送前端未连接、DuckDB 离线函数未接入 HTTP/CLI、流式 JSON 解析与通用 LRU 未实现等），不代表当前所有能力均已实现。现状以各专项文档为准。

### 变更记录

- 2026-12-05：初版设计；按职责拆分文档。
- 2026-12-11：Web 前端迁移到 TypeScript（web/src/）+ Vite 构建（输出 dist-web/），daemon 静态根指向 dist-web；旧 web JS（app.js/utils.js/js/**/apm.js）删除。
- 2026-12-05：确认成人词表选用 google-profanity-words；认证方式用户名密码。
- 2026-12-22：按 HEAD e621eca 回写文档，新增现状基线行与逐条现状注记；原始决策/确认文本保留为历史。Total 6 条 ADR + 9 条确认记录。
