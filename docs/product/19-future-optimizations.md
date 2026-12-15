# 未来优化点（唯一待办清单）

> 维护约定（2026-12-13 整合）：全仓未完成事项只维护本文一份。每条标注状态（未实现 / 部分实现（剩余项）/ 触发条件）；已完成或已具备的事项直接更新正文或删除，不留标注记录。各域权威文档中的「未实现清单」在此汇总索引，正文细节以对应权威文档为准（过滤门禁 30、术语 31、代理池 32、节点 33、状态模型 26）。
> 已核实并删除的旧条目：CI 门禁（`.github/workflows/ci.yml` 已跑 lint+build+test:coverage+docker 冒烟）、覆盖率门禁（vitest thresholds 已配置且 CI 执行）、Web 前端显式 any 债务（`web/src` 现行 `: any`/`as any` 为 0）。

## 一、体验与功能缺口

### 1. 重译 UI diff 视图、采纳与回滚

- **状态**：部分实现（2026-12-15 diff 对比视图已实现：重译管理每版本「对比」双栏高亮，`diffTokens` 词元 LCS；采纳即选版且删其他版本；版本号回滚未做）。
- **优先级**：中（体验优化）。

### 2. 术语跨任务自动提升

- **状态**：已实现（2026-12-15）。`promoteGlossaryTerm`（`repositories/glossary.ts`）：同一 term 任务级行 ≥2 且无全局行时提升为全局行，kind/target 取首个存在行、count 合并求和、任一行 source=manual 则提升行标 manual；钩子为 upsertGlossary、translate-single 回填、派生插入后。单测 `tests/unit/term/glossary-promotion.test.ts`。
- **优先级**：低。

### 3. 术语翻译自动补译增强

- **状态**：部分实现。`termAutoTranslate` 开关默认关（`config/default.json`）；开启时仅谷歌直连补译（≤50 候选），无代理/重试，开关读取方式脆弱。
- **优先级**：低（可选增强）。

## 二、代理池未实现项（权威文档 32 号附录）

### 4. 手动添加代理端点

- **状态**：未实现（现仅订阅导入与本地 YAML 导入）。
- **优先级**：低。

### 5. 端点用户名/密码凭据

- **状态**：未实现（现行端点模型无凭据字段）。
- **优先级**：低。

### 6. per-IP 令牌桶限流

- **状态**：未实现。
- **优先级**：低。

### 7. 轮换策略可配置

- **状态**：未实现（`pick()` 为固定规则：healthy+active 优先、延迟排序轮取）。
- **优先级**：低。

### 8. per-request 代理审计

- **状态**：未实现（仅订阅/端点移除写审计）。
- **优先级**：低。

### 9. 恢复探测 / 半开熔断

- **状态**：已实现（2026-12-15）。最终 ping 失败不再删除端点，改为休眠（`dormantSince` + 指数退避 `probeAfter` 30 分钟起、上限 24 小时）；healthCheck 每轮至多探测 3 个到期休眠端点，成功按 active 空位恢复并清休眠字段，refill 跳过未到期休眠项。单测 `proxy-pool.test.ts`。
- **优先级**：低。

## 三、节点与调度未实现项（权威文档 33 号附录）

### 10. Profile 三开关接线

- **状态**：已实现（2026-12-15）。`run-translation.ts` 按任务 `tasks.profile` 读 `config/profiles/<name>.json`（文件缺失全开保现行行为，字段缺省同 profile-loader：local/paid 关、batch 开）：关闭 local/paid 时过滤对应 type 节点，`batchEnabled=false` 时全部节点按单条送译。
- **优先级**：低。

### 11. 按 EntryKind / adult 内容路由

- **状态**：未实现（现行仅节点 adult 标记与调度过滤，不按条目内容分流）。
- **优先级**：低。

### 12. load-aware 调度 / 双层令牌桶

- **状态**：未实现。
- **优先级**：低。

### 13. 同批次内同 hash 去重

- **状态**：已实现（2026-12-15）。`claimBatch` 内按 `source_hash` 去重：同批第二条同 hash 不入候选、留队列 pending，下一批经运行复用缓存/兄弟行直接结算，不重复送节点。集成测试 `tests/integration/translation/same-batch-dedup.test.ts`。
- **优先级**：低。

## 四、状态与存储二期项（权威文档 34 号）

### 14. `channel` 列改名 `origin`

- **状态**：已实现（2026-12-15）。代码全仓改名 `origin`（迁移回填保留旧列名双兼容读取）；生产库经一次性脚本备份后 `RENAME COLUMN`，守护进程重启已验证健康。
- **优先级**：低。

### 15. `entry_versions` 按 `source_hash` 去重迁移

- **状态**：已实现（2026-12-15）。`entry_versions` 加 `source_hash` 列（insertEntryVersion 按台账行回填），一次性脚本回填存量并按 `(task_id, idx, source_hash, target)` 去重（待选择条目版本不参与去重；存量无重复组，删除 0 行）。
- **优先级**：低。

### 16. DROP 死列 v3 迁移

- **状态**：已实现（2026-12-15）。一次性脚本备份后 DROP 四死列（备份 `data/translate.sqlite.bak-storagewindow-20261215-232201`）；新建库规格本不含死列，回填函数旧列守卫在现代库自动跳过。
- **优先级**：低。

## 五、可观测与质量门禁

### 17. 任务耗时记录与汇总

- **状态**：已实现（2026-12-15）。`tasks` 加 `run_started_at`/`run_finished_at` 两列（ensureColumns 补列），翻译运行启停各写一次（多次运行取最近一次）；`GET /tasks` 透出 `runDurationMs`，前端列表「耗时」列显示（进行中显示已运行时长）。任务级汇总日志仍未做。
- **优先级**：低（可观测性增强）。

### 18. Playwright 浏览器冒烟

- **状态**：未实现。无 `@playwright/test` 依赖/脚本，本地 CI 无浏览器。
- **触发条件**：需要真实渲染/WS 实时刷新验证时再建单引入，与 `web-build-smoke` 互补。
- **优先级**：低。

### 19. 依赖卫生（knip/depcheck）

- **状态**：knip 部分已实现（2026-12-15）：knip 6.x 入 devDependencies + `knip.json` + `pnpm knip` 脚本，首跑清理死导出（TermService/createTermService、processTermsClusterOnly、buildClusterMap、仓储未用计数函数等）；7 个预留模块（analytics/report、checkpoint-service、node/budget、node-service、pipeline/orchestrator、paid-api-node、runtime/worker）列 ignore 待接入时移除。depcheck 未引入，未纳入 CI。
- **优先级**：低。

### 20. 跨运行全局并发预算（共享放行计数）

- **状态**：已实现（2026-12-14）。模块级共享门控 `GlobalBatchBudget`（`src/application/translation/global-budget.ts`）：全局在飞计数 + 跨运行 FIFO 等待队列，上限实时取条目并发设置与代理可用数较小者（设置变更即时生效）；放行顺序为先过本运行 AIMD 爬坡、再过全局预算、后认领批次，结算释放处同位置释放两道门；排队期间轮询任务停止标志，停止即放弃排队不消耗名额；运行统计含 `globalInFlight`/`globalCap`，排队入队打 debug 日志。此前现状是每运行各一份爬坡与上限，多任务并行时在飞可达 N×上限、内存总账无人管（512MB 硬杀史），现任意时刻全局在飞批次数 ≤ 上限。单测见 `tests/unit/translation/global-budget.test.ts`。后续可选项：按同时运行数均分公平名额（fair-share），待观察到多任务争抢再启动。补充（2026-12-14）：计数预算之上再加资源压力门（`resource-pressure.ts` 采样器以 RSS 占内存上限基准的百分比三级判定——80% 进入高压暂停新放行、65% 滞后解除、60% 中压时爬坡不递增；事件循环 p95 延迟 >100ms 同样判高压）——原爬坡只看批次成败会持续递增直至进程被内存上限杀掉。压力状态变化落 `resource pressure transition` 观测日志（warn 记高压进出，含 RSS/占比/p95/在飞数），阈值三线由 env `TRANSLATE_MEM_PRESSURE_PCT/RELEASE_PCT/HOLD_PCT` 调，后续按观测事件频次与时长调参。
- **优先级**：中（内存稳定性；单任务运行场景下不触发）。
