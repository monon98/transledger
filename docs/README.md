# TransLedger · 文档中心

单一索引：先看 [architecture/system.md](architecture/system.md) 了解系统全貌与代码地图，再按需下钻；**每个主题只有一份现行权威文档**，历史设计稿与审计报告只保留在归档中。

- 现行基线：HEAD `e621eca`（2026-12-22），测试、路由、表数量等统计口径见 [system.md](architecture/system.md) 与 [13 · 测试用例](implementation/13-test-cases.md)。
- 全局术语对照（英文标识 ↔ 中文名称）只维护一份：[glossary.md](glossary.md)。

## 分层清单

### 架构层（`architecture/`）—— 系统全貌

- [系统架构、模块地图、功能追溯与多任务隔离（唯一维护）](architecture/system.md) —— 进程入口、分层、路由与模块地图、数据表、功能追溯矩阵、多任务隔离与共享资源
- [03 · 技术栈与路线](architecture/03-technology-stack.md)
- [06 · 存储策略（高规模）](architecture/06-storage-scale.md)
- [17 · 旧版代码审视：经验与避坑点](architecture/17-lessons-from-old.md)
- [20 · 性能与压测](architecture/20-performance.md)
- [21 · DuckDB/Parquet 离线分析（可选）](architecture/21-duckdb.md)
- [架构决策记录（ADR）](architecture/adr/README.md)

### 产品层（`product/`）—— 需求与场景

- [00 · 概述](product/00-overview.md)
- [01 · 产品需求清单（PRD）](product/01-product-requirements.md)
- [07 · 增量翻译与任务场景](product/07-incremental-tasks.md)
- [19 · 未来优化点与待办清单](product/19-future-optimizations.md) —— 用户待办、文档已记录但未实现的功能、未验证项的唯一清单

### 设计层（`design/`）—— 按主题的技术契约

- [05 · 特殊文本处理](design/05-special-text.md) —— content-shield 检测与特殊字符归一化
- [10 · 日志与审计追溯](design/10-logging-audit.md) —— 日志轮转、日志等级、审计查询与导出
- [11 · Web UI 与认证](design/11-web-ui.md) —— 页面结构、静态资源服务、认证与实时推送
- [12 · API 契约](design/12-api.md) —— API 行为说明（端点清单以 Swagger 为准）、鉴权、错误格式与任务/产物/删除/设置语义
- [28 · TXT 格式层](design/28-txt-format-layer.md) —— TXT 解析、导出结构与行处理
- [29 · ZIP 导入与往返导出](design/29-zip-import-export.md) —— ZIP 校验、跳过原因、manifest 与导出
- [30 · 翻译过滤与质量门禁（统一）](design/30-filtering-and-gates.md) —— 跳过规则、代码片段开关、结构与语义门禁、零候选降级
- [31 · 术语管理规则（统一）](design/31-glossary-rules.md) —— 抽取、作用域、继承、变更联动、术语占位符摘要
- [32 · 代理池（统一）](design/32-proxy-pool.md) —— 订阅刷新、健康阈值与休眠退避、候选策略、设置快照
- [33 · 翻译节点管理（统一）](design/33-node-management.md) —— 节点适配器、启停与优先级、失败分类与冷却/熔断、批量发送与术语占位符完整规则
- [34 · 词条状态管理（统一）](design/34-entry-state-management.md) —— 状态值域、转移表、版本留痕、人工操作面

### 实施层（`implementation/`）—— 测试与运维

- [13 · 测试用例设计](implementation/13-test-cases.md) —— 测试分层、统计口径、覆盖率
- [19 · 部署与运维](implementation/19-deployment.md) —— 环境变量、Docker/Compose/PM2、看门狗、备份与安全
- [35 · 导入任务完成流程与自动质量校验](implementation/35-task-import-completion-flow.md) —— 导入结算、增量校验范围、全量校验与重译分支

### 审计与归档层（`audits/`）—— 只读历史

历史文件中的路径、默认值、计数和状态均为成文或归档时的快照，**不作为现行依据**；其中的现行规则已分别落入上方的设计文档。

- [架构审计归档（合并版）](audits/architecture-audit-archive.md) —— Round 4 / Round 5 审计报告（锚点 `round-4`、`round-5`）
- [历史设计档案（合并版）](audits/design-history-archive.md) —— 7 份历史设计稿/探针/方案：初始架构、失败处理与代理设计、v2/v3 UI 方案、批分隔与 hash 转义探针、术语占位符探针、删除/导出卡顿修复方案（锚点 `design-02`、`design-23`、`design-24`、`design-25`、`design-27`、`design-28-term`、`design-36`）

## 主题 → 权威文档速查

| 想了解 | 看这份 |
| --- | --- |
| 进程入口、路由总数、代码模块位置、功能追溯、多任务隔离 | [architecture/system.md](architecture/system.md) |
| 导入/导出/任务/术语/代理/节点/设置/审计/日志/认证行为语义（端点见 Swagger） | [design/12-api.md](design/12-api.md) |
| 页面、登录、静态资源、WebSocket 推送 | [design/11-web-ui.md](design/11-web-ui.md) |
| 哪些文本跳过、代码片段开关、术语/结构/语义门禁、重译判定 | [design/30-filtering-and-gates.md](design/30-filtering-and-gates.md) |
| 术语抽取、全局/任务级作用域、继承、删除联动 | [design/31-glossary-rules.md](design/31-glossary-rules.md) |
| 代理默认值、健康阈值、休眠退避、候选策略与生效时机 | [design/32-proxy-pool.md](design/32-proxy-pool.md) |
| 节点类型、失败分类、重试/换节点、批发送、`⟦T{n}⟧` 占位符 | [design/33-node-management.md](design/33-node-management.md) |
| 词条状态、转移条件、版本、人工操作 | [design/34-entry-state-management.md](design/34-entry-state-management.md) |
| TXT / ZIP 格式细节、manifest、跳过原因 | [design/28-txt-format-layer.md](design/28-txt-format-layer.md)、[design/29-zip-import-export.md](design/29-zip-import-export.md) |
| 日志轮转、审计字段、导出 | [design/10-logging-audit.md](design/10-logging-audit.md) |
| 部署、环境变量与安全 | [implementation/19-deployment.md](implementation/19-deployment.md) |
| 测试文件、数量、覆盖率 | [implementation/13-test-cases.md](implementation/13-test-cases.md) |
| 导入结算、增量/全量校验、重译 | [implementation/35-task-import-completion-flow.md](implementation/35-task-import-completion-flow.md) |
| 待办事项、未实现/未接线功能、未验证项 | [product/19-future-optimizations.md](product/19-future-optimizations.md) |

## 文档维护约定

1. **事实只写一处**：现状规则/默认值只在其权威文档维护；其他文档用一句摘要 + 链接，不复制整张表或整段规则（例如状态定义在 34、门禁判据在 30、失败分类在 33、代理阈值在 32、API 端点只在 12）。
2. **写清基线与测量**：修改时在文首更新「现状基线：HEAD `<sha>`（日期）」；从代码核对的数字标注口径与日期，历史测量与目标必须标注为历史或目标。
3. **区分现行与历史**：已失效的方案、探针、单次审计报告移入 `audits/` 归档并保留原文（只改写链接），现行文档不再引用归档作为规则依据；不要删除历史证据。
4. **路径/符号优先于行号**：定位用「文件 + 符号」；必须写行号时注明是某次基线。
5. **术语统一**：中文名与代码标识以 [glossary.md](glossary.md) 为准，各文档不另起别名。
