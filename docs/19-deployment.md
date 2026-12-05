# 19. 部署与运维

## 启动
- `pnpm install`（本地 store：`--store-dir .pnpm-store`）
- `pnpm build`（tsc）
- `pnpm start` → daemon 默认端口 3000（环境变量 `PORT`）

## 数据目录
- `data/translate.db`（SQLite WAL）
- `data/tasks/*.json`（进程临时，完成后清理）
- `data/output/*.json`（最终译文）
- `data/daemon.log`

## 环境变量
- `PORT` daemon 端口
- `PROXY_ENABLED=true` 启用代理池
- `LOG_PATH` 日志路径
- `DEBUG_MODE=true` 调试断点

## 代理池
- Clash 订阅导入：`POST /proxy/subscriptions` {url}
- 自动刷新：每 30min 重拉；连续 3 次失败移除订阅
- 端点健康检查：每 5min ping；失败计数 ≥3 标记 unhealthy

## 监控
- `GET /health` 健康检查
- `GET /audit` 审计日志
- `GET /logs` 最近 100 行日志

## 性能
- SQLite WAL + busy_timeout 5000ms
- 批量翻译：节点 maxChars ~80% 阈值拼接
- QBS 默认 1，防止单节点过载

## 备份
- 定期备份 `data/translate.db`（WAL 模式下需 checkpoint 或复制时停止写入）
