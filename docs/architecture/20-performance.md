# 20. 性能与压测

现状基线：2026-12-22（HEAD e621eca）

> 本页区分三类信息：**代码已实现机制**（可回源）、**历史设计目标**（未验证）、**测试套件参考记录**（不是性能基准/压测结果）。当前未发现可复现的性能基准数据，禁止把目标数字当实测。

## 已实现机制（源码核对）

- **SQLite WAL 基线**：`src/infrastructure/storage/db.ts` `openDb` 使用 `new DatabaseSync(path)`，随后设置 `PRAGMA journal_mode = WAL`、`PRAGMA busy_timeout = 5000`、`PRAGMA foreign_keys = ON`、`PRAGMA synchronous = NORMAL`、`PRAGMA cache_size = -65536`（约 64MB 页缓存）、`PRAGMA temp_store = MEMORY`。`synchronous` 未见 `FULL`/额外 fsync 调优。
- **批量翻译 maxChars ~80%**：`src/application/translation/run-translation.ts:348-349` `TARGET_RATIO = 0.8`；`claimBatch`（约 :1029）以 `Math.floor(maxChars * TARGET_RATIO)` 为目标，预读 `LIMIT 200` pending 行后合并至阈值；`src/application/scheduler/scheduler.ts:204-215` `assembleBatch(node, items)` 也用 `Math.floor(node.maxChars * this.config.maxCharsTargetRatio)`，`DEFAULT_SCHEDULER_CONFIG.maxCharsTargetRatio = 0.8`（`scheduler/types.ts`）。单测 `tests/unit/scheduler/scheduler.test.ts`（`assembleBatch reaches ~80% maxChars`）。
- **QBS 初始值**：`src/application/scheduler/types.ts` `SchedulerConfig.qbs: number // 1`，`DEFAULT_SCHEDULER_CONFIG.qbs = 1`。这是调度器配置初值，不是实测吞吐。
- **并发调节**：运行时按 AIMD 调整并发并受 `src/application/translation/global-budget.ts` 全局预算约束（见 `run-translation.ts`）；节点侧并发上限来自 `nodes.max_concurrent`。未做性能基准。
- **WAL checkpoint**：`run-translation.ts:1152` 在 `await Promise.all(workers)` 之后调用 `checkpointWal(storage.db)` → `PRAGMA wal_checkpoint(PASSIVE)`；`storage.ts` `close()` 先 `wal_checkpoint(TRUNCATE)`、再 `PRAGMA optimize`、再 `db.close()`。**没有**每 1000 条周期 checkpoint 的实现。
- **批量事务**：结算事务用 `BEGIN IMMEDIATE`（`run-translation.ts`），`validate-all.ts` 100 行分块事务，`queue.ts` `enqueueMany` 单事务，导入 `runInTransaction`；避免逐行 autocommit（实现事实，未测加速比）。
- **缓存**：无通用 LRU。仅日志读取缓存 `logsCache` 上限 32、FIFO（`ops-routes.ts:576-623`）；`validate-all.ts:117` 的 `classifyCache` 超过 10000 条整体清空；术语快照 5s TTL（`run-translation.ts:324-347`）；`siblingReuseCache` 为无上限 `Map`（详见 [06-storage-scale.md](06-storage-scale.md)）。

## 压测场景与目标（历史设计目标，未验证）

> 以下数字来自旧文档/设计目标，**没有对应的压测脚本或实测报告**；本次未做任何基准测试，均标注为**未验证**。

| 场景 | 历史目标 | 现状 |
|---|---|---|
| 10⁴ 条目 | 内存预算 < 256MB，单免费翻译节点完成 < 5min | 目标，**未验证**；无压测数据与脚本 |
| 10⁵ 条目 | 分批 claim，内存稳定 | 目标，**未验证**；分批 claim 机制存在（`claimBatch` `LIMIT 200`），但内存稳定性无实测 |
| 10⁶ 条目 | 需流式读取 + LRU 缓存 | 目标，**未实现且未验证**；条目 JSON 流式解析与通用 LRU/内存预算均未见实现 |

## 性能测试现状

- `tests/perf/` 目录**不存在**（`Test-Path` 为 False；`git ls-files tests/perf` 为空）；无 `tests/perf/basic.test.ts`、`bench.test.ts`；`package.json` **没有** `bench` 脚本。旧文“`tests/perf/` 目录预留，待添加 vitest bench / 两个测试文件存在”属于过时或规划，未实现。
- 仓库中未检出其他性能基准（bench）测试；现有测试为功能/集成/E2E 测试，不作为性能结论。

## 测试套件参考记录（不是性能基准）

- **Vitest 全量（主代理 2026-12-22 本地记录）**：103 个测试文件、1201 个用例通过，耗时 21.32s。该数字仅作测试套件时长参考，**不是性能基准**。本子任务在沙箱内两次执行 `pnpm test` 均在加载 `vitest.config.ts` 时因 esbuild `spawn EPERM` 失败，未能独立复跑该耗时/用例数（**未验证**）。测试文件数 103 已由 `tests/unit` + `tests/integration` 下 `*.test.ts` 静态计数核对。
- **Playwright 列表（实测）**：`pnpm exec playwright test --list` → `Total: 29 tests in 11 files`（`tests/e2e` 下 11 个 spec）。仅说明用例规模，不是性能数据。
- 除上述外，不引用未经验证的吞吐、延迟、内存、耗时数字。

## 状态标注

| 项目 | 状态 | 说明 |
|---|---|---|
| SQLite WAL + busy_timeout 5000ms | ✅ 已实现 | `db.ts`：WAL、busy_timeout=5000、synchronous=NORMAL 等 |
| 批量翻译 maxChars ~80% | ✅ 已实现 | `scheduler.assembleBatch`（`maxCharsTargetRatio: 0.8`）与 `run-translation.ts` `claimBatch`（`TARGET_RATIO = 0.8`） |
| QBS 初始值 1 | ✅ 配置默认 | `scheduler/types.ts` `DEFAULT_SCHEDULER_CONFIG.qbs = 1` |
| 批量写入 ledger（事务） | ✅ 已实现 | `run-translation.ts` 结算事务；`validate-all.ts` 100 行分块 |
| LRU 缓存术语表 | ❌ 未实现 | 无通用 LRU；仅日志读取 `logsCache` FIFO(32) |
| 条目 JSON 流式读取/解析 | ❌ 未实现 | 导入仍 `readFile`+`JSON.parse` 或 ZIP buffer；CLI 用 `readFileSync`；仅日志读取是流式 `readline` |
| fsync 调优 / checkpoint 间隔 1000 条 | ⚠️ 未见实现 | 现有的是 `synchronous=NORMAL`、每次 run 结束 PASSIVE checkpoint、close 时 TRUNCATE；无 1000 条周期逻辑 |
| 性能测试 `tests/perf/*` | ❌ 不存在 | `tests/perf/` 不存在，无 bench 脚本 |
| 通用内存预算/热点缓存 | ❌ 未见 | 无通用 LRU/预算机制代码 |

## 限制与约束

- `node:sqlite` 为同步 API，DB 操作在事件循环内执行；高并发下可能阻塞或遇到 `SQLITE_BUSY`（`busy_timeout=5000`）。这是架构约束，未定量测量。
- 无通用 LRU、无条目流式 JSON 解析、无内容寻址，10⁶ 条目场景可能遇到内存/IO 瓶颈；属**未验证目标**。
- 批量 ledger 写入事务、WAL checkpoint（run 结束 PASSIVE、close TRUNCATE）已实现；“fsync 调优/checkpoint 间隔 1000 条”仅历史设想，未实现。
- 没有性能基线/回归门禁；任何吞吐、延迟、内存结论需后续用可复现压测补充（当前均未验证）。
