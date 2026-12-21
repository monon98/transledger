# 03 · 技术栈与路线

现状基线：2026-12-22（HEAD e621eca）

## 技术栈（现状）

| 层 | 技术 | 说明/限制 |
|---|---|---|
| 语言/运行时 | TypeScript `^5.7.3`（ESM） + Node.js **>=22.5.0** | `package.json` `type: module`、`engines.node >=22.5.0`；使用 `node:sqlite` `DatabaseSync`。基线锁定：`.nvmrc` 与 Dockerfile 均为 `22.21.1`，CI 经 `node-version-file: .nvmrc` 读取同一值 |
| 包管理 | pnpm `12.11.2` | `packageManager: pnpm@12.11.2`；Dockerfile 显式安装 pnpm@12.11.2 |
| HTTP/WebSocket | Fastify `^5.2.1` + `@fastify/multipart ^10.1.9` + `@fastify/websocket ^11.0.2` | 路由直接挂根路径（`/tasks` 等），无 `/api` 前缀；服务端有 `/ws`、`/auth/ws-ticket` 与 `ws-push.ts`（3s 推送） |
| Web 前端 | TypeScript（`web/src/`） + Vite `^8.4.2` | 构建到仓库根 `dist-web/`；`web/vite.config.ts`：`root: 'web'`、`base: '/web/'`、`publicDir: 'styles'`、`outDir: '../dist-web'`。`tsconfig.web.json` 开启 `strict` 与 `ES2022/DOM/DOM.Iterable` lib；`web/src` 无 `@ts-nocheck` |
| 实时推送现状 | 服务端 WS 存在；前端未主动连接 | 静态核对 `web/src/main.ts`：`connectWs` 约 :637 定义，全文件无首次调用（仅 :799/:800/:804 在连接/重试回调内自引用）；`state.wsConnected` 保持 false。任务页靠 `tasksFallbackPoller`（:813-818，每 4s，任务页可见且有活跃任务时）兜底。**未做浏览器实测，不能写成实时推送已端到端联通** |
| 存储 | `node:sqlite` `DatabaseSync`（WAL） | 非 better-sqlite3；默认 DB 路径 `data/translate.sqlite`（`src/config/env.ts` `DB_PATH` 默认值）。表/索引/事务见 [06-storage-scale.md](06-storage-scale.md) |
| 队列 | SQLite `queue` 表 | 主键 `(task_id, idx)`；`enqueueMany` 单事务；`claimNext` 单行领取，运行期 `claimBatch` 以 `LIMIT 200` 预读 pending 后按批置 `claimed` |
| 日志 | pino `^9.6.0` + 自定义同步轮转流 | `src/infrastructure/logging/logger.ts`：`new FanoutStream([process.stdout, new RotatingFileStream(logPath, env.LOG_MAX_BYTES)])`。文件流 `writeSync` 同步写入；单文件默认上限 `10 * 1024 * 1024` 字节（`LOG_MAX_BYTES`，`src/config/env.ts:14`），超限时 rename 为 `<path>.YYYYMMDD-HHmmss`（重名追加 `.2` 等）后开新文件；写失败 fail-open。未实现纯异步文件写入。旧文 `pino.destination({ sync: true })` 已不适用。详见 [17-lessons-from-old.md](17-lessons-from-old.md) 日志条目 |
| 日志清理 | `src/runtime/daemon/cleanup-jobs.ts` | 已轮转关闭的旧日志：超过 1 小时未压缩文件 `pipeline(createReadStream → createGzip → createWriteStream)` 异步 gzip 后删原文件；超过 `logRetentionDays`（默认 30，可配置）删除；当前日志文件不在此处理 |
| 校验/专用库 | zod `^3.24.2`、content-shield `^0.8.0`、yaml `^2.7.0`、adm-zip `^0.6.1`、https-proxy-agent `^9.1.0`、socks-proxy-agent `^10.1.0` | content-shield 用于成人内容检测（en/zh/ja，categories `['sexual']`，`fuzzyMatching: false`）；adm-zip 用于 ZIP 导入；yaml 用于 profile/配置解析 |
| 测试 | Vitest `^3.0.5` + `@vitest/coverage-v8 ^3.2.7`；Playwright `^1.66.0` | 目录 `tests/unit`、`tests/integration`、`tests/e2e`、`tests/helpers`；无 supertest 依赖。`pnpm test` = `vitest run`；`pnpm test:e2e` = `playwright test` |
| Lint/类型检查 | ESLint `^10.16.0` + typescript-eslint `^8.75.0` + `@eslint/js ^10.1.0` | `pnpm lint` = `eslint .` + 三个 `tsc --noEmit`（`tsconfig.json`、`tsconfig.test.json`、`tsconfig.web.json`） |
| 构建 | `tsc -p tsconfig.json && vite build --config web/vite.config.ts` | 另有 `build:web`、`watch:web`（`vite build --watch`）；`start` 运行 `node dist/runtime/daemon/server.js` |
| 部署/守护 | PM2 + Docker + Node watchdog | `ecosystem.config.cjs`：PM2 单 fork 实例，`max_memory_restart: 2048M`，`NODE_OPTIONS=--max-old-space-size=1536`，`PORT=62163`。Dockerfile 两阶段（build: `node:22.21.1-alpine`；runtime 含 `dist`、`dist-web`、`config`，`USER node`，`EXPOSE 62163`，`HEALTHCHECK /readyz`）。`src/runtime/watchdog/watchdog.ts` 异步 `spawn(process.execPath, ['dist/runtime/daemon/server.js'], { stdio: 'inherit', env })` argv 数组，`MAX_RESTARTS=10`，退出码 0 结束，否则 2s 后重启。仓库内无 systemd unit 文件（`git ls-files` 未见 `.service`） |

### 依赖清单（package.json 实测）

- 运行时依赖（10 个）：`@fastify/multipart ^10.1.9`、`@fastify/websocket ^11.0.2`、`adm-zip ^0.6.1`、`content-shield ^0.8.0`、`fastify ^5.2.1`、`https-proxy-agent ^9.1.0`、`pino ^9.6.0`、`socks-proxy-agent ^10.1.0`、`yaml ^2.7.0`、`zod ^3.24.2`。
- 开发依赖（12 个）：`@eslint/js ^10.1.0`、`@playwright/test ^1.66.0`、`@types/adm-zip ^0.6.0`、`@types/node ^22.13.4`、`@vitest/coverage-v8 ^3.2.7`、`eslint ^10.16.0`、`globals ^17.15.0`、`tsx ^4.19.3`、`typescript ^5.7.3`、`typescript-eslint ^8.75.0`、`vite ^8.4.2`、`vitest ^3.0.5`。
- 无 Redis、无 DuckDB/Parquet 客户端库、无 `google-profanity-words`、无 better-sqlite3、无 supertest。

### CI 现状（`.github/workflows/ci.yml` 实测）

3 个 job，无矩阵：

| job | 运行内容 |
|---|---|
| `test` | ubuntu-latest，timeout 20 分钟；pnpm 12.11.2 + `node-version-file: .nvmrc`；`pnpm install --frozen-lockfile` → `pnpm lint` → `pnpm build` → `pnpm test:coverage` |
| `e2e` | ubuntu-latest，timeout 25 分钟；`playwright install --with-deps chromium` → `pnpm test:e2e` → 上传 `playwright-diagnostics` artifact（保留 7 天） |
| `docker` | ubuntu-latest，timeout 20 分钟；`docker build -t transledger:ci .`；运行 `-p 62163:62163`；轮询 `/readyz`、curl `/health`、检查 `GET /ui` 为 200；收集 `docker logs`；清理容器 |

### 限制与约束

- 运行时必须 Node >=22.5（`node:sqlite`）；低于该版本无法启动。
- Web 前端当前就是 TypeScript + Vite（`web/src/` → 根 `dist-web/`，由 `src/presentation/http/static-web.ts` 服务）；不存在旧式 `web/app.js`、`web/js/*` 或 `src/frontend` 目录，也不应再按“原生 JS 无构建”描述。
- Web 前端 TS 配置开启 `strict` 与 DOM lib；`web/src` 无 `@ts-nocheck`（`grep` 为空）。
- 日志仍是同步文件写入（`writeSync`），高并发下可能阻塞事件循环；轮转与旧日志压缩/清理已实现，但纯异步写入未实现。
- 实时推送服务端组件存在，但前端当前无首次 `connectWs` 调用（静态核对）；任务页依赖轮询兜底，实时推送不应当作已端到端可用。
- 仓库内没有 systemd 单元；部署守护实际由 PM2、Docker、watchdog 提供。

## 实施路线（历史阶段划分，非全部交付证明）

> 以下 M1–M5 为项目设计初期的阶段划分（历史路线）。当前交付状态以各专项文档为准，未逐项验证；不得把路线条目直接当现状。

| 阶段 | 历史内容 | 现状核对 |
|---|---|---|
| M1 | Domain + Storage + Checkpoint + 单翻译节点 CLI 闭环 | 各层与 CLI 入口存在（`src/presentation/cli/run.ts`）；M1 全量验收本次未复核 |
| M2 | 多翻译节点 + 调度/限流 + 术语闸门 + 特殊文本 | 节点/调度/术语表/特殊文本规则均有实现（见 [06-storage-scale.md](06-storage-scale.md)、[17-lessons-from-old.md](17-lessons-from-old.md)） |
| M3 | 增量匹配 + 多任务隔离 + QA | 目录 `src/application/incremental`、`src/application/quality` 存在；覆盖率未验证 |
| M4 | Daemon + Web UI + 实时推送 | Daemon/Web UI 存在；实时推送前端未接线（见上，静态核对，未浏览器实测） |
| M5 | 审计/日志追溯 + 部署打包 + 性能优化 | 审计表/日志轮转/PM2/Docker/CI 存在；性能实测与 DuckDB 接线未完成（见 [20-performance.md](20-performance.md)、[21-duckdb.md](21-duckdb.md)） |

## 确认记录（历史决策；现状注记见 ADR）

> 以下 8 条来自 2026-12-05 的确认记录，保留为历史；被后续代码取代的条目已在 [adr/README.md](adr/README.md) 中逐条加“现状注记（2026-12-22，HEAD e621eca）”。

1. ✅ TypeScript + Fastify + 原生 HTML/JS Web UI（Vite 构建链）——现在前端为 TypeScript + Vite（无原生 JS 页面脚本），该描述已被取代。
2. ✅ SQLite (WAL) 主存储，保留 JSONL 导出——SQLite WAL 仍是主存储；JSONL 目前仅由离线 `exportLedgerForDuckDb` 生成（未接 HTTP/CLI，见 [21-duckdb.md](21-duckdb.md)）。
3. ✅ 本地模型默认关闭——`seeds.ts` 中 `local-llama` `enabled: 0`，仍成立。
4. ✅ 付费翻译节点优先级放低（免费翻译节点跑通后再开始）——`seeds.ts` 中 `paid-api` `enabled: 0`、`priority: 1`，仍成立。
5. ✅ 成人内容分类仅关键词（低成本，可配置关键词列表）——已被取代：现行用 content-shield 检测（en/zh/ja，categories `['sexual']`，`fuzzyMatching: false`），非关键词词表、非可配置关键词列表。
6. ✅ Web UI 简单认证（低优先级，单用户）——单用户口令认证仍在（`/auth/login`）；但 `AUTH_ENABLED` 未设置时当前按启用处理（`v !== 'false'`），仅显式 `AUTH_ENABLED=false` 关闭；“默认关闭”已不成立。
7. ✅ 翻译节点管理配置 UI 可管理（非仅代码）——当前节点配置持久化在 SQLite `nodes` 表，HTTP API 有 `GET /nodes`、`POST /nodes/:id`、`POST /nodes/:id/enabled`（更新 enabled/priority）；`verifyNode()` 仅离线函数/单测引用，未接 HTTP；UI 管理能力本次未做浏览器实测。
8. ✅ 任务三种创建场景 + 完成清理/强制导出——保留为历史确认；本次未逐项复核（未验证），现行任务/清理/导出接口见 [system.md](system.md) 与设计文档。

> 更早的完整决策原文及逐条现状注记见 [architecture/adr/README.md](adr/README.md)（6 条 ADR + 9 条已确认事项）。
