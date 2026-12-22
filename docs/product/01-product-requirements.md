# 01 · 产品需求清单（PRD）

> 现状基线：2026-12-22（HEAD e621eca）。状态按当前代码核对；术语对照见 [英文术语表](../glossary.md)，接口细节见 [12-api.md](../design/12-api.md)，状态语义见 [34 号文档](../design/34-entry-state-management.md)。

## 功能需求

| ID | 需求 | 优先级 |
|---|---|---|
| F1 | 创建/编辑/删除翻译任务 | P0 |
| F2 | 多源文件合并为单任务 | P0 |
| F3 | 断点续跑（中断恢复） | P0 |
| F4 | 增量翻译（仅翻译新增/变更） | P0 |
| F5 | 多翻译节点接入（本地/付费/免费） | P0 |
| F6 | 翻译节点注册/启停/健康检查（UI 可管理） | P0 |
| F7 | 翻译节点限流/批量/并发配置（UI 可调） | P0 |
| F8 | 特殊文本处理（占位符/代码/成人/异常字符） | P1 |
| F9 | 术语管理（keep/fixed/candidate） | P1 |
| F10 | 自动术语抽取 | P1 |
| F11 | 跨任务术语提升 | P2 |
| F12 | 多任务并行与隔离 | P0 |
| F13 | QA 质量闸门与自动修复 | P1 |
| F14 | Web 管理界面 | P1 |
| F15 | 实时进度推送 | P2 |
| F16 | 日志查询与审计追溯 | P1 |
| F17 | 导出最终输出文件 | P0 |
| F18 | 守护进程/后台服务 | P1 |
| F19 | 任务三种创建场景（全新/基于已有/新+已翻译） | P0 |
| F20 | 任务完成清理过程文件（强制导出） | P1 |
| F21 | 简单认证（低优先级，单用户） | P2 |

## 实现状态（与代码对齐）

| ID | 状态 | 说明 |
|---|---|---|
| F1 | ⚠️ 部分 | 创建（`POST /tasks`、`POST /tasks/import-zip`）、列表（`GET /tasks`）、删除（`DELETE /tasks/:id`）已实现；任务名在导入时确定，未见独立的任务改名/编辑端点。 |
| F2 | ✅ | `src/application/format/zip.ts`：一个 zip 即一个任务，遍历包内多文件逐个自动判定格式并合并条目；单文件走 `POST /tasks`。 |
| F3 | ✅ | `checkpoint` 记录阶段进度；启动时崩溃恢复把 `running` 置回 `pending` 并把残留 `claimed` 队列行回滚 `pending`，`POST /tasks/:id/run` 可重跑；恢复粒度是任务/批次边界，不恢复中途批次。 |
| F4 | ✅ | 基于已有任务（`baseTaskId`）导入时按 source hash 复用译文，复用行继承基任务状态/版本并跳过导入自动校验（增量范围）；fuzzy/ID 匹配与 `incremental/preview` 未实现。 |
| F5 | ⚠️ 部分 | 仅免费 8 个节点（`src/infrastructure/nodes/free/`：google-free、google-internal、bing、bilibili、alibaba、lara、lingvanex、mymemory）加 `local/llama-node.ts`（local-llama，默认关闭）；`google-internal` 适配器默认关闭。**付费适配器 `paid/` 已删除**（提交 73350ae，2026-12-16），`paid-api` 仅可能残留 `nodes` 种子行（`enabled=0`，无适配器）。 |
| F6 | ⚠️ 部分 | 只有 `GET /nodes`、`POST /nodes/:id`、`POST /nodes/:id/enabled`（后两者仅接受 `enabled`/`priority`，`src/domain/nodes/node-update.ts`）；无节点新增/删除 CRUD、无 `/nodes` 健康检查接口。节点配置读写 `nodes` 表，适配器注册表（`src/infrastructure/nodes/registry.ts`）是内存列表。 |
| F7 | ⚠️ 部分 | 全局条目并发可经 `GET/POST /settings/entry-concurrency` 调整（整数 1–200）；代理出口并发可经 `/proxy/max-parallel` 等调整。`nodes` 表有 `max_concurrent`、`batch`、`max_chars`、`adult` 等字段，但 `/nodes` 写接口不接受这些字段，节点级限流/批量/并发参数不能通过现有 API/UI 修改。 |
| F8 | ✅ | 文本分流规则（`domain/text/rules.ts`：代码/纯数字/标识/命令等跳过形态，`filterCodeSnippets` 开关控制是否放行 `code` 类）；结构检查含占位符、长度比、特殊字符串、标签序列、含下划线词等；翻译/QA 路径有占位符保护（`send-text.ts`、`qa-gate.ts`）。成人内容仅有节点 `adult` 字段，具体策略未逐节点验证。 |
| F9 | ✅ | 术语库支持 `keep` 保留原文 / `fixed` 固定译文（存量 `candidate` 按 `keep` 处理），提供增删改查、批量删除、单条/批量翻译、冲突检测、频次预览等路由（`glossary-routes.ts`）。 |
| F10 | ✅ | 导入期自动抽取（`task-import-service.ts` 的 `runTermExtraction`，候选抽取 + 派生入库）；可经 `skipTermAnalysis`/`forceReanalyzeTerms` 控制，也可 `POST /tasks/:id/terms/extract` 手动触发。抽取质量未量化评估。 |
| F11 | ❌ | 跨任务术语自动提升未实现。全局术语表（`task_id=''`）与导入期继承基任务术语、复用/派生全局术语已实现（`task-import-service.ts`、`infrastructure/storage/glossary.ts`），但没有自动提升或自动共享候选流程。 |
| F12 | ✅ | 每个任务各自启动独立的异步运行循环（`runTask`，源码注释称 worker，非独立线程/进程），台账/队列/断点/术语按 `task_id` 隔离；多任务可并行，受全局条目并发与节点/代理限流约束。 |
| F13 | ⚠️ 部分 | QA 门禁已实现（`src/application/quality/qa-gate.ts` 语义检查；配合结构检查、术语门禁、文本分流，统一由 `validate-all.ts` 在导入自动校验与手动校验中调用）。**自动修复未实现**：未过门禁的词条转为 `needs_retranslate` 或 `retranslated`（待选择），由重译、人工选版/应用译文或保留原文等人工路径处置，详见 30/34。 |
| F14 | ✅ | Web 管理界面为 TypeScript + Vite（`web/src/` 构建到 `dist-web/`），覆盖任务、术语、重译、节点、代理、产物、日志/审计、设置等页面；未做逐页浏览器实测。 |
| F15 | ⚠️ 部分 | 实时推送是 WebSocket `/ws`（不是 SSE）：握手先取一次性 ws-ticket（`POST /auth/ws-ticket`），`startWsPush` 每 3000ms 广播进度快照。前端 `connectWs` 已定义且含断线重连，但当前没有首次调用，实际靠任务页 4s 兜底轮询；无断点续传/事件回放。 |
| F16 | ✅ | 日志查询/刷新/级别设置（`/logs`、`/logs/refresh`、`/settings/log-level`）与审计查询/导出（`GET /audit`、`GET /audit/export`）；审计保留期默认 30 天（`logRetentionDays`）。 |
| F17 | ✅ | `GET /tasks/:id/export` 导出最终输出（格式按任务类型与 `format` 参数，详见 12-api）；另有产物登记/下载/删除（`/artifacts`、`/artifacts/:id/download`），默认保留 7 天（`artifactRetentionDays`）。 |
| F18 | ✅ | 守护进程入口 `dist/runtime/daemon/server.js`，支持 PM2（`ecosystem.config.cjs`，进程名 `transledger-daemon`）与 Docker；启动执行 `runCleanup` 并每 5 分钟重复；`pending_delete` 任务到期物理删除。 |
| F19 | ✅ | 三种创建场景均可用：全新文本；基于已有任务（`baseTaskId`/`base_task_id`）；新文本 + 自带译文（`entries` 含 `target`）。详见 [07-incremental-tasks.md](07-incremental-tasks.md)。 |
| F20 | ⚠️ 部分 | 没有独立的「任务完成后清理过程文件」接口；现行流程是删除任务时先尽力生成最终产物并登记到产物管理页，不强制用户导出/下载；已登记最终产物归产物保留期（默认 7 天）管理，`runCleanup` 到期清理登记与文件。 |
| F21 | ✅ | `AUTH_ENABLED` 默认开启（未设或非 `'false'` 即开启，仅显式字符串 `'false'` 关闭）；单用户口令，`ADMIN_USER`/`ADMIN_PASS` 默认 `admin`/`admin`，启动时若仍为默认值会告警，部署必须修改。Web 控制台提供登录页、启动时会话探测（`GET /auth/session`）、401 回登录页与退出登录（`POST /auth/logout`），不再自动登录或硬编码凭据；WS 用一次性票据。无内置 TLS、多用户或角色权限，HTTPS 由反向代理终止（见 11 号、12 号）。 |

## 非功能需求

| ID | 需求 | 目标 | 现状（2026-12-22） |
|---|---|---|---|
| N1 | 模块解耦 | 每模块可独立测试/替换 | ⚠️ 部分：按 presentation/application/domain/infrastructure/runtime 分目录，应用层存在直接调用基础设施仓储的情况，非严格端口隔离，无自动化分层约束。 |
| N2 | 可扩展 | 新翻译节点/存储/匹配器可插拔 | ✅ 翻译节点适配器、导入格式、文本分流规则可扩展；存储/匹配器替换需改代码，无插件机制。 |
| N3 | 性能 | 10⁶ 条目可处理 | ⚠️ 未验证：全量校验已分页扫描（`listLedgerEntriesByTaskPage`）、导出有流式写盘（`writeSourceSortedExportJson`）与分片让步，但未做 10⁶ 条目压测，不能宣称达标。 |
| N4 | 可靠性 | 崩溃恢复不丢数据 | ⚠️ 部分：SQLite WAL + checkpoint + 崩溃恢复（`running→pending`、`claimed→pending`）已实现；中途批次不恢复，未做断电/崩溃故障注入实测。 |
| N5 | 可观测 | 日志/指标/审计齐全 | ⚠️ 部分：结构化日志（单文件上限 10MB 同步轮转）、审计日志、资源压力/事件循环停滞监控已实现；无独立指标（metrics）端点。 |
| N6 | 安全 | 凭证不落日志；SQL 注入防护 | ⚠️ 部分：SQL 使用预编译参数化语句；HTTP 请求日志对 URL 中 `token`/`ticket` 脱敏（`server-app.ts` 的 `redactUrl`）；认证默认开启（仅 `'false'` 关闭），但默认口令 `admin/admin` 必须修改，无内置 TLS；未做全量渗透/日志泄露审计。 |
| N7 | 可管理 | 翻译节点配置可通过 UI 管理（非仅代码） | ⚠️ 部分：节点启停/优先级、全局并发、代理、术语、产物、日志级别可经 API/UI 管理；节点增删、健康检查与节点级限流/批量参数不可管理。 |
