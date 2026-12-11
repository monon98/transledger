# 翻译文本程序 · 文档中心

本目录按职责分层组织（Round 3 t14 重组，文件名保持不变，仅归入分层目录）：

| 层 | 目录 | 内容 |
|---|---|---|
| 产品 | [product/](product/README.md) | PRD、产品需求、功能场景、路线与现状快照 |
| 架构 | [architecture/](architecture/README.md) | 系统架构、模块地图、ADR、技术路线、追溯矩阵 |
| 设计 | [design/](design/README.md) | 按模块/专题的技术设计（节点、调度、术语、代理池、API、Web UI 等） |
| 实施 | [implementation/](implementation/README.md) | 测试用例、部署运维、历史任务规划 |
| 审计 | [audits/](audits/README.md) | 历次架构审计报告与分析（历史记录，其中的路径为成文时状态） |

阅读顺序建议：先 [architecture/system.md](architecture/system.md)（当前系统全貌，
与代码现状对齐），再按需求进入 product/ 或 design/；追溯关系见
[architecture/traceability.md](architecture/traceability.md)，模块与代码路径对应见
[architecture/module-map.md](architecture/module-map.md)。

## 分层清单

### product/
- [00-overview.md](product/00-overview.md) — 概述、目标、非目标、术语
- [01-product-requirements.md](product/01-product-requirements.md) — 产品需求清单（PRD）
- [07-incremental-tasks.md](product/07-incremental-tasks.md) — 增量翻译 + 任务场景
- [09-multi-task-isolation.md](product/09-multi-task-isolation.md) — 多任务隔离
- [19-future-optimizations.md](product/19-future-optimizations.md) — 未来优化
- [26-v4-feedback.md](product/26-v4-feedback.md) — v4 反馈项处理需求
- [27-session-summary-2026-12-09.md](product/27-session-summary-2026-12-09.md) — 会话总结：大文件导入异步化、术语门禁、代理池一次性下发、全局条数批派发、增量继承定版

### architecture/
- [system.md](architecture/system.md) — 系统架构（当前代码现实：post-t12/t7）
- [module-map.md](architecture/module-map.md) — 模块地图（模块 → 代码路径）
- [traceability.md](architecture/traceability.md) — 追溯矩阵（产品功能 → 设计 → 代码）
- [adr/](architecture/adr/README.md) — 架构决策记录（ADR）
- [02-architecture.md](architecture/02-architecture.md) — 架构分层 + 图（原始设计稿）
- [03-technology-stack.md](architecture/03-technology-stack.md) — 技术栈 + 路线 + 确认记录
- [06-storage-scale.md](architecture/06-storage-scale.md) — 存储策略（高规模）
- [15-decisions.md](architecture/15-decisions.md) — 决策与确认记录（ADR 素材源）
- [17-lessons-from-old.md](architecture/17-lessons-from-old.md) — 旧版代码审视：经验与避坑点
- [20-performance.md](architecture/20-performance.md) — 性能与压测
- [21-duckdb.md](architecture/21-duckdb.md) — DuckDB/Parquet 离线分析（可选）
- [design.md](architecture/design.md) — 历史设计文档索引（路径已同步至分层目录）

### design/
- [04-node-management.md](design/04-node-management.md) — 节点管理（UI 可管理 + 测试流程）
- [05-special-text.md](design/05-special-text.md) — 特殊文本处理
- [08-glossary.md](design/08-glossary.md) — 术语管理
- [10-logging-audit.md](design/10-logging-audit.md) — 日志与审计追溯
- [11-web-ui.md](design/11-web-ui.md) — Web UI + 认证
- [12-api.md](design/12-api.md) — API 契约
- [16-scheduler.md](design/16-scheduler.md) — 调度器核心逻辑
- [18-proxy-pool.md](design/18-proxy-pool.md) — 代理池与多 IP 调用
- [22-term-extraction.md](design/22-term-extraction.md) — 术语抽取流程与逻辑架构
- [23-translation-failure-proxy-subscription.md](design/23-translation-failure-proxy-subscription.md) — 翻译失败处理与代理池/订阅链接增强设计
- [24-ui-proxy-artifacts-v2.md](design/24-ui-proxy-artifacts-v2.md) — UI/代理/产物 v2 反馈处理
- [25-ui-placement-status-v3.md](design/25-ui-placement-status-v3.md) — UI 放置调整与全局状态统一 v3
- 模块明细见 [design/modules/](design/README.md#模块明细)

### implementation/
- [13-test-cases.md](implementation/13-test-cases.md) — 测试用例设计
- [14-deployment.md](implementation/14-deployment.md) — 部署与守护进程
- [19-deployment.md](implementation/19-deployment.md) — 部署与运维（与 14 号文档主题重复，见分层索引注记）
- [plan.md](implementation/plan.md) — 总体任务规划（历史，已标注 superseded）

### audits/
- [architecture-audit-backlog.md](audits/architecture-audit-backlog.md) — 架构审计 Backlog
- [architecture-audit-round2.md](audits/architecture-audit-round2.md) — Round 2 审计（对 HEAD `a04e8b6` 复验）
- [architecture-audit-round3.md](audits/architecture-audit-round3.md) — Round 3 审计（对 HEAD `a159ba2` 复验，含目录结构审计与目标树）
- [domain-layer-and-web-separation-analysis.md](audits/domain-layer-and-web-separation-analysis.md) — domain 层必要性与 web src/output 分离程度分析（t13）
