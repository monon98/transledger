# 翻译文本程序 · 设计文档（索引）

本项目设计文档已按职责拆分至 [`docs/`](../README.md) 目录。本文件为索引。

## 文档入口

- [docs/README.md](../README.md) — 文档中心与目录
- [docs/00-overview.md](../product/00-overview.md) — 概述、目标、术语
- [docs/01-product-requirements.md](../product/01-product-requirements.md) — 产品需求清单（PRD）
- [docs/02-architecture.md](02-architecture.md) — 架构分层与图
- [docs/03-technology-stack.md](03-technology-stack.md) — 技术栈与路线
- [docs/04-node-management.md](../design/04-node-management.md) — 节点管理（UI 可管理 + 测试流程）
- [docs/05-special-text.md](../design/05-special-text.md) — 特殊文本处理
- [docs/06-storage-scale.md](06-storage-scale.md) — 存储策略（高规模）
- [docs/07-incremental-tasks.md](../product/07-incremental-tasks.md) — 增量翻译与任务场景
- [docs/08-glossary.md](../design/08-glossary.md) — 术语管理
- [docs/09-multi-task-isolation.md](../product/09-multi-task-isolation.md) — 多任务隔离
- [docs/10-logging-audit.md](../design/10-logging-audit.md) — 日志与审计追溯
- [docs/11-web-ui.md](../design/11-web-ui.md) — Web UI 与认证
- [docs/12-api.md](../design/12-api.md) — API 契约
- [docs/13-test-cases.md](../implementation/13-test-cases.md) — 测试用例
- [docs/14-deployment.md](../implementation/14-deployment.md) — 部署与守护进程
- [docs/15-decisions.md](15-decisions.md) — 决策与确认记录
- [docs/16-scheduler.md](../design/16-scheduler.md) — 调度器核心逻辑
- [docs/17-lessons-from-old.md](17-lessons-from-old.md) — 旧版经验与避坑
- [docs/18-proxy-pool.md](../design/18-proxy-pool.md) — 代理池
- [docs/19-deployment.md](../implementation/19-deployment.md) — 部署与守护进程
- [docs/19-future-optimizations.md](../product/19-future-optimizations.md) — 未来优化
- [docs/20-performance.md](20-performance.md) — 性能与压测
- [docs/21-duckdb.md](21-duckdb.md) — DuckDB 离线分析
- [docs/22-term-extraction.md](../design/22-term-extraction.md) — 术语抽取流程
- [docs/23-translation-failure-proxy-subscription.md](../design/23-translation-failure-proxy-subscription.md) — 翻译失败处理与代理池/订阅增强

## 确认状态

所有 8 项确认事项已记录于 [docs/15-decisions.md](15-decisions.md)。待你确认开放问题后进入 M1 实现。
