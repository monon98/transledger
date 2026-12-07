# 14 · 部署与守护进程

## 运行时要求
- Node.js >=22.5（使用 `node:sqlite`）；`package.json` engines 声明 `>=20` 为不准确。
- 数据库默认路径 `data/translate.sqlite`（env `DB_PATH` 覆盖）。
- 日志文件默认 `data/daemon.log`（env `LOG_PATH` 覆盖）。

## Daemon
- 进程：`translate-daemon`，长期运行；入口 `src/runtime/daemon/server.ts`。
- 提供 HTTP API + WebSocket（实时进度，每 3s 广播）。
- 端口默认 3000（env `PORT`）。
- 进程守护：watchdog；优雅停机保存 checkpoint（SIGTERM/SIGINT → app.close() → exit）。
- 部署：systemd (Linux) / Windows Service / PM2 / Docker。

## 启动恢复（runCleanup）
启动时执行：
- 将状态为 `running` 的任务重置为 `pending`（崩溃恢复）。
- 清理孤儿文件：`data/tasks/`、`data/output/` 中无对应 DB 记录的 `.json`。
- 延迟删除：`pending_delete` 且 `delete_after <= now` 的任务物理删除（DB + 文件）。
- 定时每 5 分钟重复执行。

## 认证
- 默认关闭（`AUTH_ENABLED` 未设/非 `true`）。
- 启用：`AUTH_ENABLED=true`，可选 `ADMIN_USER`（默认 admin）、`ADMIN_PASS`（默认 admin）。
- 生产环境必须启用并设置强密码。

## 配置
- `config/default.json`：端口、worker 数、存储路径、日志级别。
- 环境变量覆盖：`PORT`、`DB_PATH`、`LOG_PATH`、`AUTH_ENABLED`、`ADMIN_USER`、`ADMIN_PASS`、`PROXY_ENABLED`。

## 限制与约束
- `spawnSync`/argv 数组传参等旧文档描述与代码可能不一致；以代码为准。
- 日志同步写入可能阻塞事件循环。