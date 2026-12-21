# 翻译文本程序 · 文档中心

单文件索引（Round4 文档整合后：分层 README 已并入本文件，重复功能文件已合并）。

## 全局参考

- [英文术语表（与代码标识对照）](glossary.md)：英文标识 ↔ 中文名称的全局唯一对照表，各文档统一引用、只维护这一份。

## 分层清单

阅读顺序建议：先 [architecture/system.md](architecture/system.md)（当前系统全貌，与代码现状对齐），再按需求进入 `product/` 或 `design/`；追溯关系见 [architecture/traceability.md](architecture/traceability.md)，模块与代码路径对应见 [architecture/module-map.md](architecture/module-map.md)。

### 产品层（`product/`）

产品定义层：需求、场景与路线。追溯关系见 [architecture/traceability.md](architecture/traceability.md)。

- [00 · 概述](product/00-overview.md)
- [01 · 产品需求清单（PRD）](product/01-product-requirements.md)
- [07 · 增量翻译与任务场景](product/07-incremental-tasks.md)
- [09 · 多任务隔离](product/09-multi-task-isolation.md)
- [未来优化点（Future Optimizations）](product/19-future-optimizations.md)

### 架构层（`architecture/`）

系统级架构：当前系统全貌、模块地图、追溯矩阵与 ADR。

- [02 · 架构](architecture/02-architecture.md)
- [03 · 技术栈与路线](architecture/03-technology-stack.md)
- [06 · 存储策略（高规模）](architecture/06-storage-scale.md)
- [17 · 旧版代码审视：经验与避坑点](architecture/17-lessons-from-old.md)
- [20. 性能与压测](architecture/20-performance.md)
- [21. DuckDB/Parquet 离线分析（可选）](architecture/21-duckdb.md)
- [架构决策记录（ADR）](architecture/adr/README.md)
- [模块地图（模块 → 职责 → 代码路径 → 设计文档）](architecture/module-map.md)
- [系统架构（当前代码现实 · post-t12/t7）](architecture/system.md)
- [追溯矩阵（产品功能 → 设计模块 → 代码模块）](architecture/traceability.md)

### 设计层（`design/`）

按模块/专题的技术设计。每篇设计应引用具体代码路径；当前代码对应见 [architecture/module-map.md](architecture/module-map.md)。注：专题设计成文较早，旧路径按 [architecture/traceability.md](architecture/traceability.md) 的换算表理解（`src/runtime/daemon/*-routes.ts` → `src/presentation/http/routes/*`；`web/app.js`、`web/js/*` → `web/src/*.ts`）。

- [05 · 特殊文本处理](design/05-special-text.md)
- [10 · 日志与审计追溯](design/10-logging-audit.md)
- [11 · Web UI 与认证](design/11-web-ui.md)
- [12 · API 契约](design/12-api.md)
- [23 · 翻译失败处理与代理池/订阅链接增强设计](design/23-translation-failure-proxy-subscription.md)
- [24 · TransLedger v2：翻译节点排序、产物管理、日志分批、代理池 UI 与自动需重译条件改进](design/24-ui-proxy-artifacts-v2.md)
- [25 UI placement status v3](design/25-ui-placement-status-v3.md)
- [27 · 批分隔符与 hash 转义](design/27-batch-separator-and-hash-escape.md)
- [28 · txt 格式层](design/28-txt-format-layer.md)
- [28 术语占位符存活探针（三家翻译实测）](design/28-term-placeholder-probe.md)
- [29 · zip 导入与往返导出](design/29-zip-import-export.md)
- [30 · 翻译过滤与质量门禁（统一）](design/30-filtering-and-gates.md)
- [31 · 术语管理规则（统一）](design/31-glossary-rules.md)
- [32 · 代理池（统一）](design/32-proxy-pool.md)
- [33 · 翻译节点管理（统一）](design/33-node-management.md)
- [34 · 词条状态管理（统一）](design/34-entry-state-management.md)
- [36 · 大任务删除/导出卡顿修复建议方案](design/36-delete-export-stall-fix.md)

### 实施层（`implementation/`）

实施与运维记录：测试、部署。现行部署事实以代码为准：PM2 `ecosystem.config.cjs`、Dockerfile 多阶段构建、入口产物 `dist/runtime/daemon/server.js`、前端产物 `dist-web/`（见 [architecture/system.md](architecture/system.md)）。

- [13 · 测试用例设计](implementation/13-test-cases.md)
- [19. 部署与运维](implementation/19-deployment.md)
- [35 · 导入任务完成流程与自动质量校验（自带译文导入 + 全量校验）](implementation/35-task-import-completion-flow.md)

### 审计层（`audits/`）

历次架构审计报告与分析（历史记录，其中的路径为成文时状态），现合并为 architecture-audit-archive.md 单文件。

- [架构审计与产品历史归档（合并版）](audits/architecture-audit-archive.md)
- [架构审计 Round 4 单篇报告（历史）](architecture-audit-round4.md)
- [架构审计 Round 5 单篇报告（历史）](architecture-audit-round5.md)
