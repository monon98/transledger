# 翻译文本程序 · 文档中心

本目录按职责拆分所有设计文档。单文件总览见 [DESIGN.md](../DESIGN.md)（索引）。

## 目录

| 文件 | 职责 |
|---|---|
| [00-overview.md](00-overview.md) | 概述、目标、非目标、术语 |
| [01-product-requirements.md](01-product-requirements.md) | 产品需求清单（PRD） |
| [02-architecture.md](02-architecture.md) | 架构分层 + 图 |
| [03-technology-stack.md](03-technology-stack.md) | 技术栈 + 路线 + 确认记录 |
| [04-node-management.md](04-node-management.md) | 节点管理（UI 可管理 + 测试流程） |
| [05-special-text.md](05-special-text.md) | 特殊文本处理 |
| [06-storage-scale.md](06-storage-scale.md) | 存储策略（高规模） |
| [07-incremental-tasks.md](07-incremental-tasks.md) | 增量翻译 + 任务场景 + 清理 |
| [08-glossary.md](08-glossary.md) | 术语管理 |
| [09-multi-task-isolation.md](09-multi-task-isolation.md) | 多任务隔离 |
| [10-logging-audit.md](10-logging-audit.md) | 日志与审计追溯 |
| [11-web-ui.md](11-web-ui.md) | Web UI + 认证 |
| [12-api.md](12-api.md) | API 契约 |
| [13-test-cases.md](13-test-cases.md) | 测试用例 |
| [14-deployment.md](14-deployment.md) | 部署与守护进程 |
| [15-decisions.md](15-decisions.md) | 决策与确认记录 |
| [16-scheduler.md](16-scheduler.md) | 调度器核心逻辑 |
| [17-lessons-from-old.md](17-lessons-from-old.md) | 旧版代码审视：经验与避坑点 |
| [18-proxy-pool.md](18-proxy-pool.md) | 代理池与多 IP 调用 |
| [19-deployment.md](19-deployment.md) | 部署与守护进程（副本） |
| [19-future-optimizations.md](19-future-optimizations.md) | 未来优化 |
| [20-performance.md](20-performance.md) | 性能与压测 |
| [21-duckdb.md](21-duckdb.md) | DuckDB/Parquet 离线分析 |
| [22-term-extraction.md](22-term-extraction.md) | 术语抽取流程与逻辑架构 |
| [23-translation-failure-proxy-subscription.md](23-translation-failure-proxy-subscription.md) | 翻译失败处理与代理池/订阅链接增强设计 |
| [24-ui-proxy-artifacts-v2.md](24-ui-proxy-artifacts-v2.md) | UI/代理/产物 v2 反馈处理 |
| [25-ui-placement-status-v3.md](25-ui-placement-status-v3.md) | UI 放置调整与全局状态统一 v3 |
| [26-v4-feedback.md](26-v4-feedback.md) | v4 反馈项处理需求 |
| [27-session-summary-2026-12-09.md](27-session-summary-2026-12-09.md) | 会话总结：大文件导入异步化、术语门禁、代理池一次性下发、全局条数批派发、增量继承定版 |

## 模块明细

- [translation-domain.md](04-modules/translation-domain.md)
- [glossary-domain.md](04-modules/glossary-domain.md)
- [node-adapter.md](04-modules/node-adapter.md)
- [scheduler.md](04-modules/scheduler.md)
- [incremental-matcher.md](04-modules/incremental-matcher.md)
- [storage.md](04-modules/storage.md)
- [task-lifecycle.md](04-modules/task-lifecycle.md)
- [checkpoint.md](04-modules/checkpoint.md)
- [logging-audit.md](04-modules/logging-audit.md)
