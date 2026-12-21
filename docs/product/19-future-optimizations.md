# 未来优化点与待办清单（唯一待办清单）

> 现状基线：2026-12-22（HEAD `46e8c5b`）
>
> 维护约定：全仓未完成事项、用户指定待办只维护本文一份。每条标注状态（未实现 / 部分实现（剩余项）/ 未接线 / 未验证 / 触发条件）；完成后把内容归档进对应权威文档（过滤门禁 30、术语 31、代理池 32、翻译节点 33、状态模型 34、Web UI 11、API 12、存储 06、日志 10、测试 13、部署 19）后，从本文移除，不在此留标注记录。权威文档入口：[30 过滤与门禁](../design/30-filtering-and-gates.md)、[31 术语规则](../design/31-glossary-rules.md)、[32 代理池](../design/32-proxy-pool.md)、[33 翻译节点](../design/33-node-management.md)、[34 状态模型](../design/34-entry-state-management.md)；系统架构见 [system.md](../architecture/system.md)。
> 已关闭记录：CI 门禁（已跑 lint+build+test:coverage+docker 冒烟）、覆盖率门禁（thresholds 已配置且 CI 执行）、Web 前端显式 any 债务（web/src 现行 : any/as any 为 0）；依赖卫生的 knip/depcheck 经确认无长期价值，已整体移除（2026-12-16）；重译版本号回滚经确认取消不做（选版删其他版本即采纳路径，见 34 号 §8）；Playwright 浏览器回归已扩展为 11 个 spec、29 条用例并纳入 CI（见 13 号）；任务耗时汇总日志已归档至 33 号 §7 与附录；node-service 的熔断状态已汇总至 Scheduler（见 33 号附录）。

分节：**A** 用户指定待办（2026-12-22 登记）；**B** 文档已记录但未实现 / 未接线的功能（按领域汇总）；**C** 未验证项与已知限制（不是缺失功能，是缺少实测证据或明确的当前限制）。

## A. 用户指定待办（2026-12-22 登记）

### A1. 支持选择目标翻译语言

- **状态**：未实现（后端有透传入口，Web 实际固定 `zh-CN`）。
- **现状**：`POST /tasks/:id/run` 的 schema 允许可选 `{targetLang?: string}`（`src/presentation/http/routes/task-import-routes.ts:182-185`），`runTask(rawId, targetLangInput?)` 在 `src/application/translation/run-translation.ts:238-240` 将空值回落为 `'zh-CN'` 并贯穿节点调用与产物记录；后端**没有**语言代码白名单校验。Web 所有启动入口硬编码 `targetLang: 'zh-CN'`（`web/src/main.ts:473`、`web/src/pages/tasks.ts:282`、`web/src/pages/ledger-shared.ts:35`），页面无语言选择控件；单条译文翻译（`src/presentation/http/routes/ledger-routes.ts:372`）与术语单条翻译（`src/presentation/http/routes/glossary-routes.ts:187`）也写死 `zh-CN`。CLI 走 `src/config/profile-loader.ts:28` 的 `profile.targetLang`（默认 `'zh-CN'`），`src/presentation/cli/run.ts:28` 的内置默认 profile 同为 `'zh-CN'`。产物登记在多处把 `target_lang` 写成 `'zh'`（`src/presentation/http/routes/tasks-routes.ts:180,218,249,281,586`），不是任务真实目标语言。
- **待办范围**：① 任务创建/启动界面的目标语言选择（默认值来源、"记住上次"等交互待定）；② 后端语言代码校验/支持列表与不支持语言的明确报错；③ 各翻译节点适配器的语言代码映射核对（如 `bing-node.ts` 的 `mapLang` 只覆盖有限语言）；④ 术语单条翻译、单条重译是否跟随任务/全局设置；⑤ 产物 `target_lang` 改为真实任务目标语言；⑥ 排查导出、校验与测试断言中写死的中文口径（如 E2E `tests/e2e/tasks.spec.ts:243-244`、`tests/e2e/retranslate.spec.ts:218` 断言 `{ targetLang: 'zh-CN' }`）。API 现有透传语义见 [12-api.md](../design/12-api.md) 的 `POST /tasks/:id/run`。
- **来源**：用户待办（2026-12-22）。

### A2. 支持 Web 登录页面

- **状态**：未实现（后端认证与 `POST /auth/login` 已有，前端无登录页、无退出入口）。
- **现状**：认证默认开启（见 [11-web-ui.md](../design/11-web-ui.md) 认证节）。前端 `web/src/auth.ts:13-29` 的 `ensureAuth()` 在没有 token 时直接用硬编码 `{username:'admin', password:'admin'}` 调 `/auth/login` 并保存 token；`web/src/api.ts:58-65` 在请求 401 时清 token 再调用 `ensureAuth()` 自动重试一次。`web/index.html` 与 `web/src/` 没有用户名/密码输入框、登录页、错误提示或退出登录入口。后果：把 `ADMIN_PASS` 从默认值改掉后浏览器自动登录失败且没有输入口令的界面，只能手工写入 `localStorage('authToken')`；无法主动退出；token 重启失效后同样静默失败。
- **待办范围**：① 独立登录页/登录表单（用户名、密码、提交态、401 错误提示、429 锁定提示）；② 启动时从 `localStorage('authToken')` 恢复会话，401/过期时跳转登录页；③ 退出登录（清 token 并回登录页）；④ 移除前端硬编码默认凭据；⑤ 登录页与主界面路由/静态资源白名单核对；⑥ 补充 E2E。多用户/角色权限不在本项范围（单管理员现状见 11 号、12 号）。
- **来源**：用户待办（2026-12-22）。

### A3. 代码文件目录归纳整理

- **状态**：未实现（仅登记；本次未移动任何文件）。
- **现状**（2026-12-22 盘点，`git ls-files` 与 `(Get-Content <file> | Measure-Object -Line).Lines`）：`src/` 96 个跟踪文件，按 `application/`（29）、`domain/`（11）、`infrastructure/`（34）、`presentation/`（16）、`runtime/`（4）、`config/`（2）分层；`web/src/` 30 个文件（根目录 18 个模块 + `pages/` 12 个文件）；`tests/` 116 个跟踪文件；根目录 18 个跟踪配置文件。可归纳点：① 磁盘上残留空目录 `src/infrastructure/logger/`、`src/infrastructure/queue/`（git 不跟踪空目录，无跟踪文件）；② 命名与职责分散：`infrastructure/logging/`（日志实现）旁有空 `logger/`；节点相关分散在 `domain/nodes/`（类型）、`application/node/`（`verifier.ts`）、`infrastructure/nodes/`（适配器与注册表）；③ HTTP 层由 `presentation/http/routes.ts`（171 行）+ `routes/` 下 8 个文件 + `server-app.ts` + `static-web.ts` 组成，路由注册与业务处理器混在 `*-routes.ts`；④ `web/src` 根目录平铺 18 个模块（`audit-format.ts` 441 行、`proxy-format.ts` 236 行、`log-format.ts` 209 行等格式化逻辑与 `api.ts`、`ui.ts` 等基础模块同级）；⑤ `src/application/audit/duckdb-export.ts` 是离线导出函数，放在在线应用层。
- **待办范围**：先定目标目录方案（保留按层 vs 按业务模块聚合，与 A4 一起设计）、产出"旧路径→新路径"映射并同步所有 import、tsconfig/vitest/eslint/package scripts 与文档路径；清理空目录；建议一次性小而独立提交，避免与功能改动交叉。行为应保持不变；`tmp/`、`.agent-teams/` 等是本地产物（已在 `.gitignore`），不在整理范围。
- **来源**：用户待办（2026-12-22）。

### A4. 大文件拆分（原第 27 项）

- **状态**：未实现。2026-12-22 实测：`src/application/translation/run-translation.ts` 1,233 行（认领/结算/版本记录可拆三）、`web/src/main.ts` 796 行（handler 下沉 pages）、`src/presentation/http/routes/tasks-routes.ts` 611 行（按资源拆）。行数口径为 `(Get-Content <file> | Measure-Object -Line).Lines`（不计空行；含空行原始行数分别为 1,247 / 821 / 631）。其他超过 500 行的候选（同口径，供 A3/A4 规划参考）：`web/src/pages/review.ts` 1,030、`src/presentation/http/routes/glossary-routes.ts` 942、`src/application/proxy/proxy-pool.ts` 709、`web/src/pages/glossary.ts` 698、`src/presentation/http/routes/ops-routes.ts` 668、`src/domain/text/special.ts` 644、`web/src/pages/logs.ts` 641、`web/src/pages/audit.ts` 611、`web/src/pages/proxy.ts` 586、`src/infrastructure/storage/migrations.ts` 543、`src/application/format/zip.ts` 525、`src/presentation/http/routes/proxy-routes.ts` 504。纯结构收益，放最后择时做；先靠现有测试保护，按"抽函数/拆文件不改行为"分步提交。
- **优先级**：低。

## B. 文档已记录但未实现 / 未接线的功能（2026-12-22 汇总）

> 以下条目来自现行文档中明确写"未实现 / 未接线 / 仅离线函数 / 未启用 / 没有 API"的表述；PRD（[01-product-requirements.md](01-product-requirements.md)）中标为 ❌ 或 ⚠️ 部分实现的需求也在此对照。完成一项后请从本表删除，并把现状写回对应权威文档。

| 领域 | 事项 | 状态与说明 | 详见 |
| --- | --- | --- | --- |
| 翻译与增量 | fuzzy、id-only 增量匹配 | 未实现/规划；增量范围目前只按 source hash 复用 | [07-incremental-tasks.md](07-incremental-tasks.md) |
| 翻译与增量 | 增量匹配预览与应用（`incremental/preview`、`incremental/apply`） | 无路由、无 UI | [07-incremental-tasks.md](07-incremental-tasks.md)、[12-api.md](../design/12-api.md) |
| 术语与质量 | 跨任务术语自动提升/自动共享候选（`promoteTerm`） | 未实现（PRD F11 ❌）；全局术语表与导入期继承/派生已实现 | [00-overview.md](00-overview.md)、[13-test-cases.md](../implementation/13-test-cases.md) |
| 术语与质量 | QA 自动修复（AutoRepair） | 未实现（F13 ⚠️ 部分）；未过门禁转 `needs_retranslate`/`retranslated` 走人工选版或重译 | [00-overview.md](00-overview.md)、[30-filtering-and-gates.md](../design/30-filtering-and-gates.md) |
| 术语与质量 | `no-untranslated-<marker>` 规则 | 规则存在但调用方传空列表，未启用 | [30-filtering-and-gates.md](../design/30-filtering-and-gates.md) |
| 术语与质量 | 短词条（<30 字符）多次翻译确认 | 未实现；术语单条翻译的 3 节点共识不适用于普通词条 | [05-special-text.md](../design/05-special-text.md) |
| Web / 实时 | Web 登录页 | 未实现，见上文 A2 | 本文 A2、[11-web-ui.md](../design/11-web-ui.md) |
| Web / 实时 | 前端 WebSocket 首次连接 | 未接线：`connectWs` 有定义无首次调用，任务页 4 秒轮询兜底（F15 ⚠️ 部分；静态核对，未浏览器实测） | [system.md](../architecture/system.md)、[03-technology-stack.md](../architecture/03-technology-stack.md) |
| Web / 实时 | 调试模式（debug 开关 + 每阶段人工卡点继续/跳过/终止） | 无 UI、无后端控制端点 | [11-web-ui.md](../design/11-web-ui.md) |
| Web / 实时 | SSE `/events`、事件回放、断点续传 | 不存在；只有 WebSocket 3 秒进度广播 | [11-web-ui.md](../design/11-web-ui.md)、[system.md](../architecture/system.md) |
| 节点 / 调度 | 付费节点 `paid/` 适配器 | 已删除（提交 73350ae）；`paid-api` 仅可能残留种子行（`enabled=0`，无适配器；F5 ⚠️ 部分） | [00-overview.md](00-overview.md)、[system.md](../architecture/system.md) |
| 节点 / 调度 | bilibili 节点 | 未实现桩：翻译直接返回 `not implemented`，默认 `enabled=0` | [17-lessons-from-old.md](../architecture/17-lessons-from-old.md) |
| 节点 / 调度 | `verifyNode()` 节点校验 | 仅离线函数/单测引用，未接 HTTP，无定时健康检查接线 | [03-technology-stack.md](../architecture/03-technology-stack.md)、[adr/README.md](../architecture/adr/README.md) |
| 节点 / 调度 | 节点新增/删除 CRUD；节点级 `max_concurrent`/`batch`/`max_chars`/`adult` 参数编辑 | 无 API/UI，仅 `enabled`/`priority` 可改（F6、F7、N7 ⚠️ 部分） | [01-product-requirements.md](01-product-requirements.md) |
| 节点 / 调度 | `maxProxyRetries` 代理重试 | 未消费：仅设置项与未使用声明变量；失败只换翻译节点、不换代理 | [32-proxy-pool.md](../design/32-proxy-pool.md)、[33-node-management.md](../design/33-node-management.md) |
| 节点 / 调度 | 配额感知（load-aware 动态调整 `priority`/`max_concurrent`/全局并发） | 未实现；load-aware 目前只作用于选择权重 | [33-node-management.md](../design/33-node-management.md) |
| 可观测 | 独立 metrics 端点 | 无（N5 ⚠️ 部分：结构化日志、审计、资源压力/事件循环停滞监控已有） | [01-product-requirements.md](01-product-requirements.md) |
| 存储 / 性能 | 条目 JSON 流式解析 | 未实现：导入用 `readFileAsync`+`JSON.parse` 或 ZIP buffer，CLI 用 `readFileSync`；仅日志读取是流式 | [06-storage-scale.md](../architecture/06-storage-scale.md)、[20-performance.md](../architecture/20-performance.md) |
| 存储 / 性能 | 通用 LRU / 内存预算 | 未实现；只有日志读取 `logsCache` FIFO(32) | [20-performance.md](../architecture/20-performance.md) |
| 存储 / 性能 | 内容寻址（hash→文件）、FS 分片、冷存储归档 | 未实现 | [06-storage-scale.md](../architecture/06-storage-scale.md) |
| 存储 / 性能 | keyset/游标分页 claim | 未实现；现行为 `claimBatch` 预读 `LIMIT 200` 窗口 | [06-storage-scale.md](../architecture/06-storage-scale.md) |
| 存储 / 性能 | fsync 调优、checkpoint 每 1000 条 | 仅历史设想，未实现 | [17-lessons-from-old.md](../architecture/17-lessons-from-old.md)、[20-performance.md](../architecture/20-performance.md) |
| 存储 / 性能 | 独立 CheckpointStore/Port、校验不一致回退上一有效、temp+rename 原子写入 | 未实现；加载不一致直接抛错 | [06-storage-scale.md](../architecture/06-storage-scale.md) |
| 存储 / 性能 | 10⁶ 条目性能基准 | 未验证：无 `tests/perf/`、无 bench 脚本（N3 ⚠️ 未验证） | [20-performance.md](../architecture/20-performance.md) |
| 日志 / 离线分析 | 异步日志文件写入 | 未实现：`logger.ts` 用 `writeSync` 同步轮转写文件（轮转/压缩/清理已实现） | [10-logging-audit.md](../design/10-logging-audit.md) |
| 日志 / 离线分析 | DuckDB/Parquet 离线分析接线 | 仅离线函数 `exportLedgerForDuckDb`（单测引用）；无 HTTP/CLI、无自动触发；不生成 Parquet、不连 DuckDB；旧文术语频次 JSONL 未实现；SQL 列名 `node_id`/`duration_ms` 与 JSONL 键 `nodeId`/`durationMs` 疑似不一致待验证 | [21-duckdb.md](../architecture/21-duckdb.md)、[adr/README.md](../architecture/adr/README.md) |
| 任务 / 架构预留 | 任务改名/编辑端点 | 未见（F1 ⚠️ 部分：任务名导入时确定） | [01-product-requirements.md](01-product-requirements.md) |
| 任务 / 架构预留 | 独立的"任务完成后清理过程文件"接口 | 没有接口；现行是删除任务时尽力导出并登记产物（F20 ⚠️ 部分） | [01-product-requirements.md](01-product-requirements.md) |
| 任务 / 架构预留 | per-task 工作目录（`task-context.ts`） | 仅测试接线，未接入主流程 | [system.md](../architecture/system.md) |
| 任务 / 架构预留 | per-task worker 进程/线程 | 无；`runTask` 是同一进程内的异步循环（F12 的实现方式） | [01-product-requirements.md](01-product-requirements.md)、[system.md](../architecture/system.md) |

## C. 未验证项与已知限制（不是缺失功能待办）

- **未验证**：10⁶ 条目规模未压测（无基准脚本）；Docker 本机未容器实跑（仅 CI `docker` job 构建与冒烟配置）；Web 端未逐页浏览器实测；崩溃/断电故障注入未做；全量渗透/日志泄露审计未做。见 [01-product-requirements.md](01-product-requirements.md) N3/N4/N6、[13-test-cases.md](../implementation/13-test-cases.md)、[19-deployment.md](../implementation/19-deployment.md)。
- **已知产品限制**：单管理员、无多用户/角色/权限模型；无内置 TLS（由反向代理终止）；默认 `admin/admin` 启动告警、部署必须覆盖；单进程调度，多任务共享全局条目并发与节点/代理限流。见 [11-web-ui.md](../design/11-web-ui.md)、[01-product-requirements.md](01-product-requirements.md)、[system.md](../architecture/system.md)。
