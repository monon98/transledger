# 19. 部署与运维

## 启动
- `pnpm install`（本地 store：`--store-dir .pnpm-store`）
- `pnpm build`（tsc）
- `pnpm start` → daemon 默认端口 3000（环境变量 `PORT`）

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
- 健康检查：`POST /proxy/health`；自动 ping 每 2 分钟（仅代理启用时）
- 端点连续失败 3 次被移除；备选池大小 maxActive（默认 10）

## 监控
- `GET /health` 健康检查
- `GET /audit` 审计日志
- `GET /logs` 最近 100 行日志

## 性能
- SQLite WAL + busy_timeout 5000ms
- 批量翻译：节点 maxChars ~80% 阈值拼接
- QBS 默认 1，防止单节点过载

## 备份
- 定期备份 `data/translate.sqlite`（WAL 模式下需 checkpoint 或复制时停止写入）
