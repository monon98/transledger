# 00 · 概述

> 现状基线：2026-12-22（HEAD e621eca）
>
> 产品现名：**TransLedger（译账台）**，作者 monon98。仓库根目录 README 为对外入口；过滤与门禁见 [30 号文档](../design/30-filtering-and-gates.md)，词条状态见 [34 号文档](../design/34-entry-state-management.md)，术语对照统一见 [英文术语表](../glossary.md)。

## 设计目标

设计一款翻译文本程序，满足：

1. 模块解耦
2. 断点进度保存
3. 本地模型（预留，效果差）/ 付费（预留）/ 免费翻译节点接入
4. 翻译节点管理（UI 可管理）
5. 特殊文本限制与翻译节点个性化（限流、批量翻译等）
6. 增量翻译（仅翻译新增/变更）
7. 专有术语/人名/地名过滤与公用术语生成
8. 多任务进度互不影响
9. 可视化管理界面 + 长期后台服务
10. 过程日志可记录追溯

## 非目标

- 不规定具体翻译质量算法（由翻译节点与术语策略层扩展）。
- 不强制特定前端框架；给出契约与推荐实现。

## 关键术语

| 术语 | 定义 |
|---|---|
| Entry | 一条待翻译文本记录（id + source text + context） |
| Task | 一个翻译任务，绑定一组源文件、目标语言、术语策略、翻译节点策略 |
| Node | 一个翻译节点（provider），实现 `TranslationNode` 端口 |
| Ledger | 逐词条记录原文、译文、状态与来源的主表（唯一真相源，不是只追加日志） |
| Queue | 待翻译队列 |
| Profile | 任务配置描述 |
| Checkpoint | 任务/条目级进度快照 |
| Glossary | 术语表（keep 保留原文 / fixed 固定译文） |

> 上表为产品概念层面的简述；字段、状态值与代码标识的权威对照以 [英文术语表](../glossary.md) 为准。

## 设计原则（按现行代码归纳）

- 代码按 `src/presentation`（HTTP 路由/WS 推送）、`src/application`（用例：导入、校验、翻译运行、术语、代理）、`src/domain`（纯类型/算法：文本规则、术语聚类、节点校验）、`src/infrastructure`（SQLite 仓储、翻译节点适配器、日志）、`src/runtime`（守护进程/清理任务）分目录组织；分层是目录约定而非严格单向依赖——应用层会直接调用基础设施层的仓储函数（如 `task-import-service.ts` 使用 `infrastructure/storage` 仓储），详见 [系统架构](../architecture/system.md)。
- Domain 层以纯类型与算法为主（如 `domain/text/rules.ts`、`domain/term/cluster.ts`、`domain/nodes/node-update.ts`），未做全仓自动化分层校验。
- 模块协作以显式依赖注入与回调为主（路由注册时注入 `storage`、`broadcast` 等），没有全局 EventBus；实时推送由 `server-app.ts` 注册的 `/ws` 与定时广播承担。
- 配置驱动：环境变量集中在 `src/config/env.ts`（19 项，见 [19-deployment.md](../implementation/19-deployment.md)），运行时设置存 `app_settings` 表。
- 扩展点：翻译节点适配器（`src/infrastructure/nodes/`）、格式注册表（`src/application/format/`）、文本分流规则注册表（`domain/text/rules.ts`）。

## 实现现状（与代码对齐）

- 翻译节点：**免费 8 个**（`src/infrastructure/nodes/free/`：google-free、google-internal、bing、bilibili、alibaba、lara、lingvanex、mymemory）加本地 `src/infrastructure/nodes/local/llama-node.ts`（local-llama，默认关闭）。`google-internal` 在适配器内默认 `enabled=false`，其余免费节点默认启用；实际启停以 `nodes` 表为准。**付费适配器 `paid/` 已删除**（提交 73350ae，2026-12-16），`nodes` 表中可能仍存在 `paid-api` 种子行（`enabled=0`），但没有对应适配器，不能据此认为仓内仍有付费节点实现。
- 前端：TypeScript + Vite（`web/index.html` + `web/src/main.ts` 等，`web/vite.config.ts`），`pnpm build` 构建到 `dist-web/`。
- 存储：`node:sqlite`（同步 API），数据库为 `data/translate.sqlite`（默认），仓储 13 个文件位于 `src/infrastructure/storage/repositories/`。
- 术语聚类/规范化：已实现（`term-normalizer.ts` 规范化 + `domain/term/cluster.ts` 聚类）；DBSCAN 噪声过滤为可选开关，`enableDbscan` 默认 `false`。
- 术语共享：全局术语库（`glossary` 表 `task_id=''`）已实现，导入期会继承基任务术语并复用/派生全局术语（`task-import-service.ts`、`infrastructure/storage/glossary.ts`）；**没有**跨任务的自动提升或自动共享候选流程（产品需求 F11 仍未实现）。
- 增量匹配：基于 source hash 的 matcher（`src/application/incremental/matcher.ts`），导入时经 `baseTaskId` 读取基任务台账复用；复用行不参与导入自动校验（增量范围），详见 [07-incremental-tasks.md](07-incremental-tasks.md) 与 [35-task-import-completion-flow.md](../implementation/35-task-import-completion-flow.md)。
- 重译与选版：已实现（`entry_versions` 版本行 + `entry_backups` 保留原文备份；`retranslated` 待选择、`needs_retranslate` 需重译；选版即采纳并清理其余版本）。
- 质量门禁：QA 门禁（`src/application/quality/qa-gate.ts`，语义检查）、结构检查、术语门禁与文本分流已实现；全量/增量校验（`validate-all.ts`）与导入自动校验已接入；**自动修复未实现**，未过门禁的词条转为需重译或待选择，由重译或人工选版处置。
- 实时推送：服务端 WebSocket `/ws`（`startWsPush` 每 3000ms 广播）；前端 `connectWs` 已定义并含重连逻辑，但当前没有首次调用，实际依赖任务页兜底轮询（见 [19-deployment.md](../implementation/19-deployment.md)）。
- 认证：默认开启（仅 `AUTH_ENABLED=false` 关闭），单用户口令默认 `admin/admin`，启动时若仍为默认值会打告警；Web 控制台有独立登录页、会话探测与退出登录，401 时回到登录页（见 [11-web-ui.md](../design/11-web-ui.md)）。
