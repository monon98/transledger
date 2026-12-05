# 03 · 技术栈与路线

## 技术栈

| 层 | 技术 |
|---|---|
| 语言 | TypeScript (Node.js 20+) |
| Web 框架 | Fastify (API) + React/Vite (SPA) |
| 存储 | better-sqlite3 (WAL) + FS |
| 队列 | SQLite-backed queue |
| 事件 | EventEmitter (in-proc) / 可插 Redis |
| 日志 | pino (JSON) |
| 测试 | vitest + supertest |
| 部署 | PM2 / systemd / Docker |
| 进程守护 | watchdog (Node) |

## 实施路线

| 阶段 | 内容 | 交付 |
|---|---|---|
| M1 | Domain + Storage + Checkpoint + 单节点 CLI 闭环 | 可跑单任务 |
| M2 | 多节点 + 调度/限流 + 术语闸门 + 特殊文本 | 节点管理 |
| M3 | 增量匹配 + 多任务隔离 + QA | 增量与隔离 |
| M4 | Daemon + Web UI + 实时推送 | 可视化 |
| M5 | 审计/日志追溯 + 部署打包 + 性能优化 | 生产就绪 |

## 确认记录（已确认）

1. ✅ TypeScript + Fastify + React
2. ✅ SQLite (WAL) 主存储，保留 JSONL 导出
3. ✅ 本地模型默认关闭
4. ✅ 付费节点优先级放低（免费节点跑通后再开始）
5. ✅ 成人内容分类仅关键词（低成本，可配置关键词列表）
6. ✅ Web UI 简单认证（低优先级，单用户）
7. ✅ 节点管理配置 UI 可管理（非仅代码）
8. ✅ 任务三种创建场景 + 完成清理/强制导出

详见 [15-decisions.md](15-decisions.md)。
