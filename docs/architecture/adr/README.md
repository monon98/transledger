# 架构决策记录（ADR）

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

## ADR-0003 · 行尾策略：CRLF 统一（.gitattributes）

- 背景：Round 3 起始时仓库 LF/CRLF 混杂（123 LF / 77 CRLF / 3 mixed），无 `.gitattributes`。
- 决策：新增 `.gitattributes`，`*.ts/*.js/*.mjs/*.json/*.md` 统一 `text eol=crlf`；
  ESLint `linebreak-style`（windows）守护 src/tests/web-src。
- 后果：新增/修改文件必须 CRLF（loneLF=0）；`*.mjs` 等豁免行尾规则者仍按属性归一。
  历史审计文档内容不回写（仅路径引用在新文档层换算）。

## ADR-0004 · 构建产物：declaration 关闭、sourceMap 保留

- 背景：`tsconfig.json` 原 `declaration: true`，但全仓零 `.d.ts` 消费者
  （`package.json` 无 `types`/`exports`，无 dist 间引用），仅白生 86 个声明文件。
- 决策：`declaration: false` 并加注记；`sourceMap: true` 保留（调试/日志定位需要 `*.js.map`）。
- 后果：干净重建产物 0 个 `.d.ts`、86 个 `.js.map`；若未来对外发布类型再行加回。

## ADR-0005 · 翻译节点创建收口到 factory（Rule C）

- 背景：glossary/ledger 路由各维护一份动态 import 具体翻译节点类的映射（27 处 Rule C 违规），
  与 `NodeRegistry` 并行。
- 决策：新增 `src/infrastructure/nodes/factory.ts`
  （`createNodeById`/`listNodeIds`/`createNodeRegistry`/`buildNodeAdapterMap`），
  路由层经 `buildNodeAdapterMap()` 按规范顺序取适配器（google-free 优先），
  ledger 取显式 8 翻译节点子集；每次请求新建实例。
- 后果：ESLint Rule C 在该两文件的违规清零；新增翻译节点只需在 factory/注册表登记一处。

## ADR-0006 · HTTP 层归位 presentation/http，daemon 仅保留引导

- 背景：HTTP 路由与静态服务原位于 `src/runtime/daemon/`，与 CLI 的 `src/presentation/cli/`
  分属两套入口命名（t1 审计 D-1）。
- 决策：12 个 HTTP 文件迁至 `src/presentation/http/`（routes 按域拆分），
  `src/config/` 收口 env/profile-loader，`buildServer` 抽至
  `src/presentation/http/server-app.ts`；`src/runtime/daemon/server.ts` 仅引导并转出
  `buildServer`，产物路径 `dist/runtime/daemon/server.js` 保持不变（package.json `main`、
  PM2、Dockerfile 均依赖此路径）。
- 后果：入口层与进程层解耦；后续路由改动不触及启动路径。证据：
  [audits/architecture-audit-archive.md](../../audits/architecture-audit-archive.md) §8 与 t12 交付记录。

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

### 开放问题

- （无）所有 M1–M5 所需方案已确认。

### 变更记录

- 2026-12-05：初版设计；按职责拆分文档。
- 2026-12-11：Web 前端迁移到 TypeScript（web/src/）+ Vite 构建（输出 dist-web/），daemon 静态根指向 dist-web；旧 web JS（app.js/utils.js/js/**/apm.js）删除。
- 2026-12-05：确认成人词表选用 google-profanity-words；认证方式用户名密码。
