# 03 · 技术栈与路线

## 技术栈

| 层 | 技术 | 说明/限制 |
|---|---|---|
| 语言 | TypeScript (Node.js) | 运行时要求 **Node >=22.5.0**（使用 `node:sqlite`，`DatabaseSync`）；基线已锁定：`package.json` `engines.node` 为 `>=22.5.0`，`.nvmrc` 与 Dockerfile 固定 `22.21.1`，CI 经 `node-version-file: .nvmrc` 读取同一值 |
| Web 框架 | Fastify (API) | HTTP/WebSocket；无 `/api` 前缀（路由直接 `/tasks` 等） |
| Web 前端 | 原生 HTML/JS + TypeScript（`web/index.html`, `web/src/main.ts`） | Vite 构建链；输出 `dist-web/`；静态资源由 `/web/*` 提供 |
| 存储 | `node:sqlite` (WAL) + 文件系统 | 非 better-sqlite3；数据库默认路径 `data/translate.sqlite` |
| 队列 | SQLite-backed queue (`queue` 表) |  |
| 事件 | EventEmitter (in-proc) / WebSocket 广播 | 无 Redis 适配 |
| 日志 | pino (JSON) | `logger.ts` 使用 `pino.destination({ sync: true })`，同步写入；可能阻塞事件循环（技术债） |
| 测试 | vitest | 无 supertest 依赖；测试目录 `tests/unit/*` |
| 部署 | PM2 / systemd / Docker / watchdog (Node) |  |
| 进程守护 | watchdog (Node) |  |

### 限制与约束
- 运行时必须 Node >=22.5（`node:sqlite`）；低于该版本无法启动。
- Web 为原生 HTML/JS + TypeScript（`web/src/`），由 Vite 构建到 `dist-web/`；不要假设存在 `src/frontend` 或 SPA 构建。
- 存储引擎为 `node:sqlite`，不是 better-sqlite3；迁移/工具链需按 `DatabaseSync` API。
- 日志为同步写入（`sync: true`，见 `src/infrastructure/logging/logger.ts:17`），高并发下可能阻塞事件循环。

## 实施路线

| 阶段 | 内容 | 交付 |
|---|---|---|
| M1 | Domain + Storage + Checkpoint + 单翻译节点 CLI 闭环 | 可跑单任务 |
| M2 | 多翻译节点 + 调度/限流 + 术语闸门 + 特殊文本 | 翻译节点管理 |
| M3 | 增量匹配 + 多任务隔离 + QA | 增量与隔离 |
| M4 | Daemon + Web UI + 实时推送 | 可视化 |
| M5 | 审计/日志追溯 + 部署打包 + 性能优化 | 生产就绪 |

## 确认记录（已确认）

1. ✅ TypeScript + Fastify + 原生 HTML/JS Web UI（Vite 构建链）
2. ✅ SQLite (WAL) 主存储，保留 JSONL 导出
3. ✅ 本地模型默认关闭
4. ✅ 付费翻译节点优先级放低（免费翻译节点跑通后再开始）
5. ✅ 成人内容分类仅关键词（低成本，可配置关键词列表）
6. ✅ Web UI 简单认证（低优先级，单用户）
7. ✅ 翻译节点管理配置 UI 可管理（非仅代码）
8. ✅ 任务三种创建场景 + 完成清理/强制导出

详见 [architecture/adr/README.md](adr/README.md)。
