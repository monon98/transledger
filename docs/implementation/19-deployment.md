# 19. 部署与运维

现状基线：2026-12-22（HEAD e621eca）

> 口径：本文结论均回读当前源码/配置文件核对（`src/config/env.ts`、`src/presentation/http/routes/auth.ts`、`src/application/proxy/proxy-pool.ts`、`src/domain/proxy/proxy-settings.ts`、`src/presentation/http/routes/proxy-routes.ts`、`src/runtime/daemon/server.ts`、`src/runtime/daemon/cleanup-jobs.ts`、`src/presentation/http/server-app.ts`、`Dockerfile`、`docker-compose.yml`、`ecosystem.config.cjs`、`package.json`、`.github/workflows/ci.yml`）。标注「未实测」的部署路径仅做了静态核对，未在本机实际拉起。

## 启动

- `pnpm install`（无需 `--store-dir`；仓库没有该配置，按本机 pnpm store 默认即可）。
- `pnpm build` = `tsc -p tsconfig.json && vite build --config web/vite.config.ts`（不是单纯 tsc）：后端产物 `dist/`（daemon 入口 `dist/runtime/daemon/server.js`），前端产物 `dist-web/`。
- `pnpm start` = `node dist/runtime/daemon/server.js`，默认端口 62163（env `PORT`）；开发态 `pnpm dev` = `tsx src/runtime/daemon/server.ts`。
- 运行时要求：Node.js `>=22.5.0`（`node:sqlite`），`.nvmrc` 锁定 `22.21.1`，Dockerfile 使用 `node:22.21.1-alpine`。
- 守护进程收到 SIGTERM/SIGINT 时优雅停机：`app.close()` 后退出（最多等待 10s 强制退出）。

## 数据目录

- `data/translate.sqlite`（SQLite，`PRAGMA journal_mode = WAL`、`busy_timeout = 5000`、`synchronous = NORMAL`；env `DB_PATH` 覆盖）。
- `data/daemon.log`（env `LOG_PATH` 覆盖）；超过 `LOG_MAX_BYTES`（默认 10MB）时在下一次写入前同步轮转重命名为 `<path>.YYYYMMDD-HHmmss`（重名追加 `.n`）；日志同级 `reports/` 存放事件循环停滞诊断报告（`stall-*.json`）。
- `data/work/<taskId>/`（运行期临时目录 `queue`/`checkpoint`/`intermediate`）、`data/tasks/<taskId>.json` 等（导入/待处理临时文件）、`data/output/<taskId>.json`（最终译文/导出文件，登记为产物后按产物保留期管理）。
- 任务运行完成时调用 `cleanupTaskFiles(id, true)`：清理 `data/work/<id>` 临时子目录与 `data/tasks/<id>.json`，保留导出文件。

## 环境变量（19 个，按 `src/config/env.ts` 逐项核对）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `NODE_ENV` | `development` | 仅允许 `development` / `production` / `test` |
| `PORT` | `62163` | daemon 监听端口（正整数） |
| `DB_PATH` | `data/translate.sqlite` | SQLite 文件路径 |
| `LOG_PATH` | `data/daemon.log` | 日志文件路径 |
| `LOG_LEVEL` | 可选；未设时 production=`info`，其余=`debug` | 日志级别 |
| `LOG_MAX_BYTES` | `10485760`（10MB） | 单文件日志上限，超限同步轮转 |
| `TRANSLATE_MEM_LIMIT_MB` | `2048` | 资源压力门的内存上限基准（MB）；建议 `NODE_OPTIONS=--max-old-space-size` 取约 75%（1536） |
| `TRANSLATE_LOOP_MEDIUM_MS` | `250` | 事件循环延迟 P95 中压阈值（ms） |
| `TRANSLATE_LOOP_HIGH_MS` | `1000` | 事件循环延迟 P95 高压阈值（ms） |
| `TRANSLATE_MEM_PRESSURE_PCT` | `80` | 内存压力进入高压的百分比（1–100） |
| `TRANSLATE_MEM_RELEASE_PCT` | `65` | 解除高压的回落百分比（1–100） |
| `TRANSLATE_MEM_HOLD_PCT` | `60` | 中压保持/爬坡不递增的百分比（1–100） |
| `AUTH_ENABLED` | **开启**（未设即开启；仅显式字符串 `false` 关闭） | 实现：`z.string().optional().transform(v => v !== 'false')` |
| `ADMIN_USER` | `admin` | 管理员用户名 |
| `ADMIN_PASS` | `admin` | 管理员口令；**默认口令必须修改** |
| `PROXY_ENABLED` | `false`（仅显式字符串 `true` 开启） | 代理池总开关**初值**；启动后若 DB `proxy_settings` 中已有 `enabled` 则以持久化值为准 |
| `TRUST_PROXY` | `false`（仅显式字符串 `true` 开启） | 传给 Fastify `trustProxy`；开启后登录限流按 `X-Forwarded-For` 首段识别客户端 IP，仅在可信反代后使用 |
| `PROXY_IP_RATE_PER_SEC` | `10` | 代理出口 IP 限流速率（每秒）；`0` 关闭该限流 |
| `PROXY_IP_BURST` | `20` | 代理出口 IP 突发容量（正整数，最小按 1 生效） |

- 说明：`config/default.json` 与 `config/profiles/default.json` 仍在仓库中（Dockerfile 会复制 `config/`），但 `src/` 内没有读取它们的代码，运行时配置以环境变量为准；不要以 `config/default.json` 里的旧字段（如 `port: 3000`、`authEnabled: false`）为准。

## 认证（默认开启）

- `AUTH_ENABLED` 未设置时**默认开启**，只有显式设置为字符串 `false` 才关闭。
- 单管理员账号口令来自 `ADMIN_USER`/`ADMIN_PASS`（默认 `admin`/`admin`）。`registerAuth` 在认证开启且仍为默认凭据时启动日志会打印警告：`AUTH_ENABLED with default admin credentials; set ADMIN_USER/ADMIN_PASS in production`。**部署前务必改掉默认口令，并在前面启用 HTTPS 反向代理**；反代终止 TLS 时按需设置 `TRUST_PROXY=true`，不要把明文 62163 直接暴露公网。
- 登录：`POST /auth/login`，请求体 `{"username":"...","password":"..."}`，成功返回 `{ token, expiresAt }`（内存令牌 TTL 24h，重启失效）。同一 IP 连续失败 10 次后锁定 15 分钟，锁定期间返回 `429 {"error":"too many attempts"}`；失败返回 `401 {"error":"invalid credentials"}`。
- 会话探测：`GET /auth/session`（无需令牌）返回 `{ authEnabled, authenticated }`；`authEnabled=false` 时 `authenticated=true`，认证开启时无有效 Bearer 为 `false`。退出登录：`POST /auth/logout` 无需令牌、幂等返回 `{ ok: true }`，带有效 Bearer 时同时删除该令牌。
- Web 控制台：未登录只显示独立登录页（`#loginScreen`），页面启动先探测会话，已认证才加载主界面；登录失败显示错误提示（锁定显示剩余等待提示）；REST 请求遇到 401 清空本地令牌并回到登录页并提示「登录已过期或服务已重启，请重新登录」；顶部导航右侧提供退出登录按钮（`AUTH_ENABLED=false` 时隐藏）。前端不再自动登录或硬编码 `admin/admin`，浏览器端须在登录页输入配置的 `ADMIN_USER`/`ADMIN_PASS`。
- 调用受保护 REST API 时带 `Authorization: Bearer <token>`。未带/过期返回 `401 {"error":"unauthorized"}`。
- 免鉴权路径：`/`、`/health`、`/readyz`、`/ui`、`/app`、`/web/*`、`/auth/login`、`/auth/session`。
- WebSocket：先 `POST /auth/ws-ticket`（需 Bearer，返回 `{ ticket, expiresIn: 60 }`），再连接 `/ws?ticket=<ticket>`；票据 60s 一次性，复用/过期/伪造返回 401，`ticket=` 在访问日志中脱敏。`/ws` 升级路径仅接受 `?ticket=`（旧的 `?token=` 与 Bearer header 已移除）。
- curl 示例：

```bash
TOKEN=$(curl -s -X POST http://127.0.0.1:62163/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"admin"}' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).token))")
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:62163/tasks
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:62163/audit
curl -s http://127.0.0.1:62163/auth/session
curl -s -X POST -H "Authorization: Bearer $TOKEN" http://127.0.0.1:62163/auth/logout
```

- 接口清单与请求/响应字段见 [12 · API 设计](../design/12-api.md)。关闭认证（仅限可信内网/本机调试）才设置 `AUTH_ENABLED=false`。

## 代理池

- 开关与初值：`createProxyPool(env.PROXY_ENABLED)`；启动时从 DB `proxy_settings` 恢复持久化的 `enabled`、`max_parallel`、`max_active`、`pick_strategy`、`refresh_interval_ms`、`auto_refresh`、`ping_interval_ms`、`max_proxy_retries` 及各阈值（存在即覆盖初值）。
- 默认参数（`proxy-pool.ts` 与 `proxy-settings.ts` 核对）：

| 参数 | 默认 | 语义 |
|---|---|---|
| `pingIntervalMs` | `600000`（10 分钟） | 定时健康检查间隔；仅代理启用时执行；首次定时在启动后一个间隔触发 |
| `refreshIntervalMs` | `86400000`（24 小时） | 订阅定时刷新间隔 |
| `autoRefresh` | `false` | 定时刷新仅在 `enabled && autoRefresh` 时执行 |
| `pingDegraded` | `3` | 连续 ping 失败达到即 `active=false`，移出活跃候选池 |
| `pingUnhealthy` | `6` | 达到即 `healthy=false`（标不健康） |
| `pingRemove` | `9` | 达到后先做一次 `finalPing`，仍失败则 `markDormant`：置休眠、`active=false`、`healthy=false`，按 `probeAfter` 指数退避复测（首次 30 分钟，上限 24 小时）；**不物理删除端点**，复测成功恢复 healthy 并重置计数 |
| `subscriptionFailRemove` | `5` | 订阅刷新连续失败达到即自动移除该订阅记录（端点保留，`upstreamSubscription` 置空），并写审计 `subscription_auto_removed` |
| `maxProxyRetries` | `3` | 单次翻译经代理失败的最大重试次数 |
| `maxParallel` | `5` | 代理并发上限 |
| `maxActive` | `10` | 活跃池上限；启用/调小后按上限裁剪活跃池 |
| `pickStrategy` | `latency_rr` | 可选 `latency_rr` / `round_robin` / `fastest` |

- 手动接口：Clash 订阅导入 `POST /proxy/import-url` `{url}`；批量刷新 `POST /proxy/refresh`；手动添加端点 `POST /proxy/add-endpoint` `{host, port, protocol, username?, password?}`（新端点默认未激活，可在代理页全池中启用）；手动健康检查 `POST /proxy/health`；`GET /proxy/settings` 读取当前待应用/生效设置；`POST /proxy/settings` 校验整份快照。
- **待应用快照**：`POST /proxy/settings` 只写入内存中的待应用快照，不影响当前运行；下一次 `POST /tasks/:id/run` 开始翻译时调用 `applyProxySettingsSnapshot()` 才应用到代理池并持久化。`enabled` 开关（`POST /proxy/enabled`）立即作用于代理池。

## 监控

- `GET /health` 存活探针（liveness）：仅表示进程已启动，不做依赖检查，返回 `{ok:true}`。
- `GET /readyz` 就绪探针（readiness）：执行 `SELECT 1` 验证 SQLite 可达；可达返回 200 `{ok:true,db:'reachable'}`，不可达返回 503 `{ok:false,db:'unreachable'}`。两端点均免鉴权，供 Docker HEALTHCHECK / 编排探针使用。
- WebSocket 进度推送（服务端）：`startWsPush` 每 3000ms 广播一次 `progress`（任务与节点快照），`/ws` 握手消费一次性 `?ticket=`。**前端现状（2026-12-22 静态核对，未浏览器实测）**：`web/src/main.ts` 的 `connectWs` 已定义且含重连逻辑，但全文件没有首次调用（仅重连回调内自引用），因此 `state.wsConnected` 实际保持 `false`，任务页进度刷新依赖 `tasksFallbackPoller` 兜底轮询（每 4s，仅页面可见、当前为任务页且存在活跃任务时拉取）。部署/排障时不要把实时刷新当作已生效的前端行为。
- `GET /audit` 审计日志（分页/筛选）；`GET /audit/export` 按筛选条件导出 CSV；`GET /logs` 日志（最近尾窗/搜索）；均需认证（`/logs` 的访问本身不记常规日志行，避免搜索词回写污染）。

## 清理任务与崩溃恢复（`runCleanup`）

启动时执行一次，之后每 300000ms（5 分钟）重复。内容（`src/runtime/daemon/cleanup-jobs.ts`）：

- `pending_delete` 且 `delete_after <= now` 的任务物理删除：删 tasks/queue/ledger/checkpoint/entry_versions/entry_backups/任务级 glossary，删 `data/tasks/<id>.json`、`<id>.rvpacker.json`、`data/work/<id>`、`data/tasks/<id>/`；`data/output` 中已登记产物不在此删，交给产物保留期。
- 孤儿 `entry_backups` 清理；孤儿任务级术语清理（保留全局行 `task_id=''`）。
- 崩溃恢复：上次异常退出遗留的 `running` 任务重置为 `pending`，队列 `claimed` 行回滚 `pending`。
- 孤儿任务文件清理：`data/tasks/*.json` 中无对应任务记录的删除。
- 产物保留期清理：按 `artifactRetentionDays`（默认 7 天）删除过期/已删除产物记录与文件（文件删除失败则保留记录下轮重试）。
- 审计保留期清理：`logRetentionDays` 默认 30 天。
- 轮转日志清理：超过 `logRetentionDays`（默认 30 天）的旧日志删除；超过 1 小时的旧轮转文件异步 gzip 后删原文件；当前日志文件不在此处理。

## 性能与备份

- SQLite WAL + `busy_timeout = 5000ms` + `synchronous = NORMAL`。
- 批量翻译按节点 `maxChars` 约 80% 阈值拼接（与节点能力相关，以适配器实现为准）。
- 备份：定期备份 `data/translate.sqlite`；WAL 模式下需先 checkpoint（如 `PRAGMA wal_checkpoint(TRUNCATE)`）或停写后复制（含 `-wal`/`-shm` 时用 SQLite 在线备份 API 更稳妥）。

## PM2 与 watchdog

- `ecosystem.config.cjs`：进程名 `transledger-daemon`，脚本 `dist/runtime/daemon/server.js`，`instances: 1`、`exec_mode: 'fork'`、`autorestart: true`、`max_memory_restart: '2048M'`；`env` 固定写入 `NODE_ENV=production`、`PORT=62163`、`NODE_OPTIONS=--max-old-space-size=1536`。需先 `pnpm build`。启动：`pnpm exec pm2 start ecosystem.config.cjs`（未实测）。
- PM2 环境变量覆盖：`env` 块中没有 `AUTH_ENABLED`/`ADMIN_USER`/`ADMIN_PASS`/`PROXY_ENABLED` 等键，需要覆盖时在 `ecosystem.config.cjs` 的 `env` 中追加（如 `ADMIN_USER: 'ops', ADMIN_PASS: '<强口令>'`、`AUTH_ENABLED: 'true'`）后重载；`--update-env` 行为未实测。进程内环境变量以 PM2 注入的 `env` 为准。
- `pnpm watchdog` = `node dist/runtime/watchdog/watchdog.js`（同样需先构建）：watchdog 以子进程方式再启动 `dist/runtime/daemon/server.js` 并透传 `process.env`；子进程非 0 退出后 2s 重启，最多重启 10 次后放弃并退出 1；退出码 0 则 watchdog 正常退出。PM2 与 watchdog 都是守护方式，按需二选一，不要叠加。

## Docker 与 compose

- `Dockerfile` 多阶段：`build` 阶段 `node:22.21.1-alpine`，`npm install -g pnpm@12.11.2`，复制 `package.json pnpm-lock.yaml pnpm-workspace.yaml`，`pnpm install --frozen-lockfile`、复制源码、`pnpm build`、`pnpm deploy --prod /out`；`runtime` 阶段仅复制 `/out/node_modules`、`package.json`、`dist`、`dist-web`、`config`，创建 `data/` 并 `chown node:node`，`USER node`，`EXPOSE 62163`，`ENV NODE_ENV=production PORT=62163`，`HEALTHCHECK` 每 30s 请求 `/readyz`，`CMD ["node","dist/runtime/daemon/server.js"]`。
- `docker-compose.yml`：服务名 `transledger`，`build: .`，端口 `62163:62163`，命名卷 `transledger-data:/app/data`（注释说明 SQLite WAL 在 Windows bind mount 上启动报磁盘 I/O 错误，故用 Linux 命名卷），`environment: PORT=62163、PROXY_ENABLED=false`，`restart: unless-stopped`。容器内默认 `AUTH_ENABLED` 开启，compose 未覆盖管理员口令，因此**默认是 admin/admin**；生产请在 compose 的 `environment` 追加 `ADMIN_USER`、`ADMIN_PASS`（以及按需 `AUTH_ENABLED=false`、`TRUST_PROXY=true`、`PROXY_ENABLED=true` 等）或使用 `env_file`。数据卷根目录需对容器内 uid 1000（`node`）可写。
- 本机未实际执行 `docker build`/`docker compose up`（未实测）；`.github/workflows/ci.yml` 的 `docker` job 在 ubuntu-latest 上做 `docker build -t transledger:ci .`、`docker run -d -p 62163:62163`、轮询 `/readyz`、检查 `/health` 与 `/ui` 返回 200 并打印日志，作为持久冒烟门禁。
- `docker run` 直接运行镜像、systemd 单元均未在本仓库提供实测脚本/单元文件，属**未实测**路径；需要覆盖环境变量时用 `docker run -e ADMIN_PASS=... -e AUTH_ENABLED=true ...`（与镜像 ENV 同名变量后者覆盖前者）。

## 历史记录：Round 5 部署静态核对

- 2026-12-22 复核：Dockerfile 多阶段、`node:22.21.1-alpine`、非 root `node`、`HEALTHCHECK /readyz`、`.dockerignore` 排除 `data/` 与构建产物，均与当时一致；本地 Docker daemon 不可达，未做本机容器实跑，只有 CI `docker` job 的构建与冒烟配置可作后续验证。
