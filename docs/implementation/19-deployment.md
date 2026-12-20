# 19. 部署与运维

## 启动
- `pnpm install`（本地 store：`--store-dir .pnpm-store`）
- `pnpm build`（tsc）
- `pnpm start` → daemon 默认端口 62163（环境变量 `PORT`）

## 数据目录
- `data/translate.sqlite`（SQLite WAL；env `DB_PATH`）
- `data/tasks/*.json`（进程临时，完成后清理）
- `data/output/*.json`（最终译文）
- `data/daemon.log`

## 环境变量
- `PORT` daemon 端口
- `PROXY_ENABLED=true` 启用代理池
- `LOG_PATH` 日志路径
- `AUTH_ENABLED=false` 关闭认证（默认开启，未设置 `AUTH_ENABLED` 即开启）
- `ADMIN_USER` / `ADMIN_PASS`（默认 admin/admin）
- `DB_PATH` 数据库路径

## 代理池
- Clash 订阅导入：`POST /proxy/import-url` {url}；批量刷新：`POST /proxy/refresh`
- 手动添加端点：`POST /proxy/add-endpoint` {host, port, protocol, username?, password?}（新端点默认未激活，可在代理页全池中启用）
- 健康检查：`POST /proxy/health`；自动 ping 每 2 分钟（仅代理启用时）
- 端点连续失败 3 次被移除；备选池大小 maxActive（默认 10）

## 监控
- `GET /health` 存活探针（liveness）：仅表示进程已启动，不做任何依赖检查
- `GET /readyz` 就绪探针（readiness）：执行 `SELECT 1` 验证 SQLite 可达；可达返回 200 `{ok:true,db:'reachable'}`，不可达返回 503 `{ok:false,db:'unreachable'}`。两端点均免鉴权，供 Docker HEALTHCHECK / 编排探针使用
- `GET /audit` 审计日志（分页/筛选）；`GET /audit/export` 按筛选条件导出 CSV
- `GET /logs` 最近 100 行日志

## 性能
- SQLite WAL + busy_timeout 5000ms
- 批量翻译：翻译节点 maxChars ~80% 阈值拼接
- QBS 默认 1，防止单翻译节点过载

## 备份
- 定期备份 `data/translate.sqlite`（WAL 模式下需 checkpoint 或复制时停止写入）

## 附录：14-deployment 原文（合并自 `docs/implementation/14-deployment.md` · Round4 文档整合）

## 14 · 部署与守护进程

### 运行时要求
- Node.js >=22.5.0（使用 `node:sqlite`）；基线锁定见 `.nvmrc`（22.21.1）、`package.json` engines 与 Dockerfile（`node:22.21.1-alpine`），CI 通过 `node-version-file` 复用 `.nvmrc`。Docker 运行时以非 root 用户 `node` 运行，数据目录为容器内 `/app/data`（挂卷时卷根目录需对 uid 1000 可写）。
- 数据库默认路径 `data/translate.sqlite`（env `DB_PATH` 覆盖）。
- 日志文件默认 `data/daemon.log`（env `LOG_PATH` 覆盖）。

### Daemon
- 进程：`transledger-daemon`，长期运行；入口 `src/runtime/daemon/server.ts`。
- 提供 HTTP API + WebSocket（实时进度，每 3s 广播）。
- 端口默认 62163（env `PORT`）。
- 进程守护：watchdog；优雅停机保存 checkpoint（SIGTERM/SIGINT → app.close() → exit）。
- 部署：systemd (Linux) / Windows Service / PM2 / Docker。

### 启动恢复（runCleanup）
启动时执行：
- 将状态为 `running` 的任务重置为 `pending`（崩溃恢复）。
- 清理孤儿文件：`data/tasks/`、`data/output/` 中无对应 DB 记录的 `.json`。
- 延迟删除：`pending_delete` 且 `delete_after <= now` 的任务物理删除（DB + 文件）。
- 定时每 5 分钟重复执行。

### 认证
- 默认关闭（`AUTH_ENABLED` 未设/非 `true`）。
- 启用：`AUTH_ENABLED=true`，可选 `ADMIN_USER`（默认 admin）、`ADMIN_PASS`（默认 admin）。
- 生产环境必须启用并设置强密码。
- WS 票据：`POST /auth/ws-ticket`（需 Bearer 登录令牌）签发 60s 一次性票据，握手时以 `?ticket=` 消费；复用/过期/伪造返回 401，`ticket=` 在访问日志中脱敏。Legacy `?token=` 与 Bearer header 在 `/ws` 升级路径已移除，仅接受 `?ticket=`。

### 配置
- `config/default.json`：端口、worker 数、存储路径、日志级别。
- 环境变量覆盖：`PORT`、`DB_PATH`、`LOG_PATH`、`AUTH_ENABLED`、`ADMIN_USER`、`ADMIN_PASS`、`PROXY_ENABLED`。

## Docker 静态验证（Round 5）

- 本地环境 Docker 客户端 29.8.1 可用，但 daemon 不可达（npipe 缺失），无法实际 build/run；已将 `docker build` + 容器冒烟（`/health`、`/readyz`、`/ui`）纳入 `.github/workflows/ci.yml` 的 `docker` job 作为持久门禁。
- 静态检查：Dockerfile 多阶段 node:22.21.1-alpine，`pnpm install --frozen-lockfile`，build，runtime 非 root `node` 用户，HEALTHCHECK `/readyz`；`.dockerignore` 排除 data/。
