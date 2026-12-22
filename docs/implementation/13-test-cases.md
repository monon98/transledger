# 13 · 测试用例设计

现状基线：2026-12-22（HEAD e621eca + A1 目标翻译语言 / A2 Web 登录页 / A3 目录归纳工作树改动）

> 实测口径（2026-12-22 本机，Windows）：`pnpm test`（即 `vitest run`）全量 **109 个测试文件、1230 条用例全部通过**（约 22s，A3 导入调整后复跑）。受限沙箱里可能因 config 加载报 EPERM，这是环境限制，不是测试失败；沙箱内用 `--configLoader native` 绕开即可。Playwright：**13 个 spec、34 条用例**；A1 收尾时全量通过，A3 只移动源码/测试文件且不改用例内容，最终以收尾复跑为准。`pnpm lint` 为 `eslint .` 加三套 `tsc --noEmit`（`tsconfig.json`、`tsconfig.test.json`、`tsconfig.web.json`）。下文提到的早期设计稿类名（如 `PipelineOrchestrator`、`TaskService`、`NodeRegistry`）属于历史规划命名，现行实现与测试以本节及「测试目录（实际）」为准。

## 实测规模（2026-12-22）

| 项 | 实测值 | 口径 |
|---|---|---|
| Vitest 测试文件 | 109 | `pnpm exec vitest run` 全量通过 |
| Vitest 用例 | 1230 | 同上，全部通过，约 22s |
| Playwright spec | 13 | `pnpm exec playwright test --list` |
| Playwright 用例 | 34 | 同上，运行全部通过 |
| `src/**/*.ts` | 97 个文件、约 14849 行 | `Get-ChildItem src -Recurse -Include *.ts \| Get-Content \| Measure-Object -Line` |
| `web/src/**/*.ts` | 31 个实现 `.ts`（另有 2 个 `.d.ts`）、约 8809 行 | 同上口径，仅 `web/src`，行数不含 `.d.ts` |
| `src/infrastructure/storage/repositories` | 13 个文件 | 目录文件清单 |
| `tests/perf/` | 不存在 | `Test-Path tests/perf` 为 False；`vitest.config.ts` 的 `exclude: ['tests/perf/**']` 只是预留排除 |

## 单元测试（实际分布）

`tests/unit/` 共 61 个测试文件，按子目录：

- `text/`（3）：`rules`、`special`、`code-snippet-filter`——文本分类规则、特殊文本与过滤代码片段判定。
- `term/`（8）：`term-normalize`、`candidate-extractor`、`cluster-enhanced`、`term-matcher`、`term-gate`、`term-gate-index`、`term-conflicts`、`term-consensus`——术语规范化、候选抽取、聚类、匹配、门禁与冲突/共识。
- `translation/`（8）：`send-text`、`term-placeholders`、`resolve-entry-state`、`failure-classifier`、`adult-text`、`global-budget`、`resource-pressure`、`target-lang`——发送文本组装、术语占位符、条目状态结算、失败分类、成人文本、全局预算、资源压力与目标语言白名单/Bing 语言映射。
- `scheduler/`（4）：`scheduler`、`circuit`、`content-routing`、`load-aware`——派发、熔断、内容路由、负载感知。
- `quality/`（1）：`qa-gate`——结构/语义门禁判定。
- `proxy/`（3）：`proxy-pool`、`proxy-fetch`、`proxy-settings`——代理池健康检查/休眠退避、代理抓取、待应用设置校验。
- `nodes/`（5）：`verifier`、`verification-report`、`node-factory`、`adapter-contracts`、`node-update`——节点验证、工厂注册契约、适配器契约与更新规则（原 `tests/unit/node/` 已并入）。
- `incremental/`（2）：`matcher`、`scenario`——增量 hash 匹配（reused/changed/toTranslate/removed）。
- `storage/`（4）：`wal-checkpoint`、`ledger-progress`、`ledger-versions`、`entry-version-attempt`。
- `logging/`（2）：`logger-rotation`、`cleanup-jobs`；`audit/`（1）：`duckdb`；`scenario/`（1）；`format/`（2）：`txt`、`export-json-stream`；`task/`（1）：`task-name`。
- `web/`（16）：根目录 7 个（`runtime-smoke`、`api-error`、`auth`、`async-lifecycle`、`check-labels`、`diff-tokens`、`target-lang`）+ `format/` 4 个（`proxy-format`、`node-format`、`audit-format`、`log-format`）+ `view/` 5 个（`task-view`、`retranslate-state`、`review-state`、`glossary-state`、`artifact-view`）——前端页面状态、错误归一化、登录态判定、格式与异步生命周期、目标语言选择的读写与 UI 恢复（前端为 TypeScript + Vite，不是原生 HTML/JS）。
- 术语提升 `promoteTerm`/跨任务自动提升未实现，无对应测试；全局术语表（`task_id=''`）与导入期复用/派生有集成测试覆盖（见下）。

## 集成测试（实际分布）

`tests/integration/` 共 48 个测试文件：

- `http/`（34）：Fastify 路由集成——`smoke-routes`、`schema-validation`、`auth-session`、`ws-handshake`、`tasks-ops`、`task-delete`、`task-import`、`task-import-http`、`task-import-inherit`、`task-import-glossary`、`zip-import`、`txt.integration`、`retranslate-management`、`ledger-validate`、`ledger-entry-backup`、`ledger-apply-translation`、`ledger-target-lang`、`target-lang`、`glossary-audit`、`glossary-consensus-pending`、`glossary-frequency`、`glossary-scope-jobs`、`audit`、`artifacts-management`、`logs-bound`、`logs-settings`、`log-level`、`code-snippet-filter`、`node-management-validation`、`proxy-manual-endpoint`、`proxy-refresh`、`proxy-settings`、`proxy-settings-validation`、`web-build-smoke`。
- 目标语言集成测试：`target-lang.test.ts`（5 条）覆盖创建任务拒绝不支持语言、默认中文/显式语言落库、基于任务继承语言与不一致拒绝、任务已有译文后改语言被锁定（含旧任务默认中文）、全局默认目标语言的保存校验及仅影响新任务/导入；`ledger-target-lang.test.ts`（2 条）覆盖审校候选翻译透传任务语言、未知存量语言回落默认中文。
- `translation/`（10）：`task-lifecycle-stop`、`retranslate-pending`、`gate-fail-collection`、`term-placeholder-run`、`keep-placeholder-run`、`batch-separator-stats`、`load-aware-observations`、`same-batch-dedup`、`sibling-reuse`、`structure-exhaustion`——翻译运行与结算。
- `storage/`（2）：`storage`、`backfill-state`——迁移/回填与存储；`checkpoint/`（1）：`recovery`；`task/`（1）：`task`。
- `tests/helpers/test-app.ts` 为路由集成测试的应用装配辅助。

## 浏览器 E2E（Playwright）

- `pnpm test:e2e` 先构建，再由 `scripts/run-e2e-server.mjs` 清理测试库后启动真实守护进程。13 个 spec：`smoke`、`tasks`、`tasks-real-flow`、`target-lang`、`auth`、`glossary`、`review`、`retranslate`、`audit`、`logs`、`nodes`、`proxy`、`artifacts`，共 34 条用例；2026-12-22 A3 收尾复跑 **34 passed（约 26s）**。
- 覆盖健康检查、导航冒烟及各管理页页面交互；`tasks-real-flow.spec.ts` 走真实后端链路：登录后经 API 导入带译文的 JSON 任务并等待完成，在任务列表筛选该任务并通过按钮下载，核对导出文件内容与产物登记，再到产物管理页通过按钮下载同一产物。
- `auth.spec.ts` 覆盖 Web 登录页真实链路：未登录访问直接显示登录页、错误口令提示与正确口令进入主界面、退出登录/会话失效后回到登录页（3 条用例）。
- `target-lang.spec.ts`（2 条用例）覆盖全局默认目标语言保存到服务端、任务列表与基任务选择不改写全局默认、新建任务不替后端指定语言、手动启动任务只提交空对象（不携带前端写死语言）。
- CI 的 `e2e` job 在 Ubuntu 上安装 Chromium 后执行同一命令，并保留 7 天 `playwright-report/` 与 `test-results/` 诊断产物；本地未设置 `PLAYWRIGHT_CHROMIUM_PATH` 时需先执行 `pnpm exec playwright install chromium`。
- 未自动化：真实外部翻译节点链路、断点恢复全链路、大规模内存/IO 压测。节点验证靠脚本/人工报告，不在本仓库测试目录内提交 `tests/results/`（该目录不存在）。

## 覆盖率门槛（`vitest.config.ts`）

- 覆盖率默认关闭（`coverage.enabled: false`），日常 `pnpm test`（`vitest run`）不采集；`pnpm test:coverage` 为 `vitest run --coverage`，显式启用。
- provider 为 `v8`；reportsDirectory 固定仓库根 `coverage/`；reporter 为 `text-summary` 与 `json-summary`；`include` 仅统计 `src/**/*.ts` 与 `web/src/**/*.ts`，排除测试期间生成的运维脚本/构建副本。
- 阈值：语句 **66**、分支 **74**、函数 **74**、行 **66**（配置注释记录的 2026-12-20 基线：语句/行 66.22%、分支 74.86%、函数 74.98%）。

## 限制与约束

- 浏览器 E2E 依赖本地构建产物与 Chromium/Edge，不纳入默认 Vitest，但由 CI 的 `e2e` job 作为必需检查与覆盖率 job 并行执行；API/集成测试在 `tests/integration/`。
- 性能类条目（SQLite 写入吞吐与批大小/fsync、worker 池内存峰值、10⁴/10⁵/10⁶ 条目端到端耗时）目前**没有自动化测试**：`tests/perf/` 不存在，相关数字未验证，不在本文作为已测结论。
- `promoteTerm`/跨任务自动提升未实现，对应测试不适用。

## 测试目录（实际，2026-12-22 核对）

```
tests/
├── setup.ts
├── helpers/ (test-app.ts)
├── unit/                       # 61 个 *.test.ts
│   ├── audit/ (duckdb)
│   ├── format/ (export-json-stream, txt)
│   ├── incremental/ (matcher, scenario)
│   ├── logging/ (cleanup-jobs, logger-rotation)
│   ├── nodes/ (5 个：adapter-contracts、node-factory、node-update、verification-report、verifier)
│   ├── proxy/ (proxy-fetch, proxy-pool, proxy-settings)
│   ├── quality/ (qa-gate)
│   ├── scenario/ (scenario)
│   ├── scheduler/ (circuit, content-routing, load-aware, scheduler)
│   ├── storage/ (entry-version-attempt, ledger-progress, ledger-versions, wal-checkpoint)
│   ├── task/ (task-name)
│   ├── term/ (8 个：candidate-extractor、cluster-enhanced、term-conflicts、term-consensus、term-gate、term-gate-index、term-matcher、term-normalize)
│   ├── text/ (code-snippet-filter, rules, special)
│   ├── translation/ (8 个：adult-text、failure-classifier、global-budget、resolve-entry-state、resource-pressure、send-text、target-lang、term-placeholders)
│   └── web/ (16 个)
│       ├── format/ (4 个：audit-format、log-format、node-format、proxy-format)
│       ├── view/ (5 个：artifact-view、glossary-state、retranslate-state、review-state、task-view)
│       └── 根目录 (7 个：api-error、async-lifecycle、auth、check-labels、diff-tokens、runtime-smoke、target-lang)
├── integration/                # 48 个 *.test.ts
│   ├── checkpoint/ (recovery)
│   ├── http/ (34 个)
│   ├── storage/ (backfill-state, storage)
│   ├── task/ (task)
│   └── translation/ (10 个)
└── e2e/                        # 13 个 *.spec.ts，34 条用例（Playwright）
```

- `tests/perf/` 不存在（仅 `vitest.config.ts` 的 `exclude` 预留）。原规划空目录 `tests/unit/application`、`tests/unit/domain`、`tests/integration/pipeline`、`tests/unit/node`（合并后）以及 `src/infrastructure/{logger,queue}` 已在 A3 清理；当前 `src/`、`web/src/`、`tests/` 下无空目录。早期规划中放在这些位置的测试类（如 `PipelineOrchestrator` 断点恢复）没有按原名落地，现行覆盖以上表实际文件为准。
