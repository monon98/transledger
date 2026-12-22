# 未来优化点与待办清单（唯一待办清单）

> 现状基线：2026-12-22（HEAD `e621eca` + A1 目标翻译语言 / A2 Web 登录页 / A3 代码目录归纳工作树改动）
>
> 维护约定：全仓未完成事项、用户指定待办只维护本文一份。每条标注状态（未实现 / 部分实现（剩余项）/ 未接线 / 未验证 / 触发条件）；完成后把内容归档进对应权威文档（过滤门禁 30、术语 31、代理池 32、翻译节点 33、状态模型 34、Web UI 11、API 12、存储 06、日志 10、测试 13、部署 19）后，从本文移除，不在此留标注记录。权威文档入口：[30 过滤与门禁](../design/30-filtering-and-gates.md)、[31 术语规则](../design/31-glossary-rules.md)、[32 代理池](../design/32-proxy-pool.md)、[33 翻译节点](../design/33-node-management.md)、[34 状态模型](../design/34-entry-state-management.md)；系统架构见 [system.md](../architecture/system.md)。
> 已关闭记录：CI 门禁（已跑 lint+build+test:coverage+docker 冒烟）、覆盖率门禁（thresholds 已配置且 CI 执行）、Web 前端显式 any 债务（web/src 现行 : any/as any 为 0）；依赖卫生的 knip/depcheck 经确认无长期价值，已整体移除（2026-12-16）；重译版本号回滚经确认取消不做（选版删其他版本即采纳路径，见 34 号 §8）；Playwright 浏览器回归已扩展为 13 个 spec、34 条用例并纳入 CI（见 13 号）；Web 登录页（A2，2026-12-22：登录表单、会话探测、401 回登录页、退出登录、移除前端硬编码凭据，归档见 [11-web-ui.md](../design/11-web-ui.md)、[12-api.md](../design/12-api.md)）；目标翻译语言选择（A1，2026-12-22：19 种语言白名单、任务级语言持久化与导入继承/运行锁定、Web 工具栏选择与 localStorage 记忆、产物/审校候选/术语自动补译跟随任务语言，归档见 [11-web-ui.md](../design/11-web-ui.md)、[12-api.md](../design/12-api.md)、[31-glossary-rules.md](../design/31-glossary-rules.md)）；代码目录归纳（A3，2026-12-22：HTTP 路由注册合入 `presentation/http/routes/index.ts`、`application/nodes/verifier.ts` 归位、前端格式化/视图模块分入 `web/src/format` 与 `web/src/view`、对应单测归并到 `tests/unit/web/{format,view}` 与 `tests/unit/nodes`、删除 5 个空目录，行为不变，归档见 [system.md](../architecture/system.md)、[13-test-cases.md](../implementation/13-test-cases.md)）；任务耗时汇总日志已归档至 33 号 §7 与附录；node-service 的熔断状态已汇总至 Scheduler（见 33 号附录）。

分节：**A** 用户指定待办（2026-12-22 登记）；**B** 文档已记录但未实现 / 未接线的功能（按领域汇总）；**C** 未验证项与已知限制（不是缺失功能，是缺少实测证据或明确的当前限制）。

## A. 用户指定待办（2026-12-22 登记）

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
