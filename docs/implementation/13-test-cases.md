# 13 · 测试用例设计

> 现行结构（2026-12-13）：全量 37 个测试文件、386 条用例（`pnpm test`，含覆盖率门槛）。目录：`tests/unit/`（domain 纯逻辑：text 规则、resolve-entry-state、send-text 等）、`tests/integration/http/`（Fastify 路由集成：task-import、zip-import、ledger-validate、smoke-routes 等）、`tests/integration/storage/`（迁移/backfill）、`tests/integration/translation/`（结构耗尽等翻译结算）。`pnpm lint` 含 eslint + 三套 tsc（main/test/web）。下文为早期测试设计稿，类名（PipelineOrchestrator 等）为规划态，以现行代码与测试目录为准。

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

- 完整任务：source → queue → translate → QA → merge → output，断点恢复一次。
- 增量：二次运行仅翻译新增。
- 大规模：10⁵ 条目内存与 IO 指标。


## 限制与约束
- 无独立 E2E 测试目录；API/集成测试在 `tests/integration/`（见文首现行结构）；翻译节点验证为手工报告（`tests/results/verification-*.md`）。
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
│   └── text/ (special)
├── integration/
│   ├── checkpoint/ (recovery)
│   ├── storage/
│   └── task/
└── perf/ (basic, bench)
```

> 旧文档中的 `unit/domain`、`integration/application`、`nodes/`、`api/`、`e2e/` 目录不存在；翻译节点验证报告在 `tests/results/verification-*.md`。
