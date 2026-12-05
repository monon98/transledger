# 14 · 部署与守护进程

## Daemon

- 进程：`translate-daemon`，长期运行。
- 提供 HTTP API + WebSocket（实时进度）。
- 进程守护：watchdog 自动重启；**使用 argv 数组传参**（避免按空白拆分导致路径含空格失败）；优雅停机保存 checkpoint。
- 编排器使用 **async spawn + 超时**，避免 `spawnSync` 阻塞。
- 部署：systemd (Linux) / Windows Service / PM2 / Docker。

## 优雅停机

收到 SIGTERM/SIGINT → 停止接收新任务 → 完成当前批次 → fsync → 保存 checkpoint → 退出。

## 配置

- `config/default.json`：端口、worker 数、存储路径、日志级别。
- 环境变量覆盖。
