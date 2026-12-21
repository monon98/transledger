# 13 · 测试用例设计

> 现行结构（2026-12-22）：Vitest 全量 103 个测试文件、1201 条用例（`pnpm test`）；覆盖率门槛由 `pnpm test:coverage` 显式启用。目录：`tests/unit/`（纯逻辑与 Web 页面状态、请求错误归一化与异步生命周期）、`tests/integration/http/`（Fastify 路由集成）、`tests/integration/storage/`（迁移/backfill）、`tests/integration/translation/`（翻译结算）以及 `tests/e2e/`（Playwright 浏览器回归，11 个 spec、29 条用例，`pnpm test:e2e`）。`pnpm lint` 含 eslint + 三套 tsc（main/test/web）。下文早期设计稿中的类名（PipelineOrchestrator 等）为规划态，以现行代码与测试目录为准。

## 单元测试（Domain）

- `classifyEntry`：短/长/代码/占位符/术语/数字分类正确。
- `maskTerms` / `unmaskTerms`：往返一致；占位符计数不变。
- `RateLimitPolicy`：令牌桶 acquire/release、超限拒绝、恢复。
- `GlossaryDomain.extractCandidates`：N-gram 频率、人名识别。
- `promoteTerm`：task_count≥2 → confirmed；frequency 阈值。
- `QualityGate`：结构/语义/术语一致性。

## 集成测试（Application）

- `TaskService`：创建→启动→暂停→恢复→完成状态机。
- `PipelineOrchestrator`：断点恢复（中断后继续，不重翻）。
- `IncrementalMatcher`：hash 匹配 reused/changed/toTranslate/removed。
- `NodeRegistry`：注册/启停/健康检查/熔断。
- 多任务隔离：并发两任务，数据不串。

## 翻译节点测试（Infrastructure）

- 每翻译节点：5 样本翻译、超时重试、限流、批量、字符上限分片。
- 成人内容：adult 标志正确性。
- 健康检查：失败计数→降级→恢复。

## API 测试

- REST 端点 CRUD + 权限。
- WebSocket 进度推送。
- 错误码与消息。

## E2E 测试

- `pnpm test:e2e` 先构建，再由 `scripts/run-e2e-server.mjs` 清理测试库后启动真实守护进程。现有用例覆盖健康检查、导航冒烟及各管理页的页面交互；任务页另有真实后端链路 `tasks-real-flow.spec.ts`：通过登录后的 API 导入带译文的 JSON 任务并等待完成，在任务列表筛选该任务并通过按钮下载，核对导出文件内容与产物登记，再到产物管理页通过按钮下载同一产物。CI 的 `e2e` job 在 Ubuntu 上安装 Chromium 后执行同一命令，并保留 7 天 `playwright-report/` 与 `test-results/` 诊断产物；本地未设置 `PLAYWRIGHT_CHROMIUM_PATH` 时需先执行 `pnpm exec playwright install chromium`。
- 早期规划中的真实外部翻译节点链路、断点恢复全链路、大规模内存/IO E2E 未自动化；节点验证仍需手工报告。


## 限制与约束
- 浏览器 E2E 依赖本地构建产物与 Chromium/Edge，不纳入默认 Vitest，但由 CI 的 `e2e` job 作为必需检查与覆盖率 job 并行执行；API/集成测试在 `tests/integration/`（见文首现行结构）；翻译节点验证为手工报告（`tests/results/verification-*.md`）。
- `promoteTerm`/跨任务提升未实现，对应测试不适用。

- SQLite 写入吞吐（批大小 vs fsync）。
- 内存峰值（worker 池）。
- 10⁴/10⁵/10⁶ 条目端到端耗时。

## 测试目录（实际）

```
tests/
├── unit/
│   ├── audit/ (duckdb)
│   ├── incremental/ (matcher, scenario)
│   ├── node/ (verification-report, verifier)
│   ├── proxy/ (proxy-pool)
│   ├── quality/ (qa-gate)
│   ├── scenario/
│   ├── scheduler/
│   ├── term/ (cluster-enhanced, term-gate, term-normalize)
│   ├── web/ (runtime-smoke, api-error, async-lifecycle, task-view, node-format 等)
│   └── text/ (special、code-snippet-filter)
├── integration/
│   ├── checkpoint/ (recovery)
│   ├── http/ (Fastify 路由、校验、导入与日志边界)
│   ├── storage/
│   ├── task/
│   └── translation/
├── e2e/ (Playwright 浏览器回归；含 tasks-real-flow)
└── perf/ (basic, bench)
```

> 旧文档中的部分规划目录并未实现；现行测试目录以仓库实际文件为准，根级 `tests/e2e/` 为 Playwright 用例；翻译节点验证报告在 `tests/results/verification-*.md`。
