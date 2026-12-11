> **SUPERSEDED (Round 3, 2026-12-11):** 本文件为历史规划（React/Vite 设想），已被实际交付的原生 Web UI 取代，保留仅作溯源参考。现行前端迁移决策见 docs/domain-layer-and-web-separation-analysis.md 与后续 TS+Vite 任务记录。

# 翻译文本程序 · 总体任务规划

> 基于已确认设计（docs/）。每步含：目标、产出、验收、依赖。

## 全局约定

- 仓库根：`D:\Code\translate`（新项目，不修改 `old/`）。
- 新代码根：`src/`、`tests/`、`config/`。
- 语言/栈：TypeScript + Node.js 20+；Fastify；React/Vite；SQLite (WAL)；pino；vitest。
- 文档：每个模块附 `README` 与类型定义。
- 提交：小步提交，每 WP 一个 commit（可选）。

---

## Phase M1 · Domain + Storage + Checkpoint + 单节点 CLI 闭环

**目标**：可跑单任务端到端（source → queue → translate → ledger → output），支持断点恢复。

### WP1.1 项目脚手架

1. 创建 `package.json`（name: translate-system, type module, scripts: dev/build/test/lint）。
2. 安装依赖：typescript, tsx, fastify, better-sqlite3, pino, vitest, @types/*。
3. 创建 `tsconfig.json`（strict, ES2022, moduleResolution bundler）。
4. 创建目录：`src/{domain,application,infrastructure,presentation,runtime}`、`tests/`、`config/`、`data/{source,output}`、`work/`、`docs/`。
5. 创建 `.gitignore`、`README.md`（指向 docs）。

**验收**：`pnpm install` 成功；`pnpm tsc --noEmit` 无错。

### WP1.2 Domain 层（纯逻辑）

1. `src/domain/translation/entry.ts`：Entry、TranslationResult、EntryKind 类型。
2. `src/domain/translation/classify.ts`：`classifyEntry(text)` 纯函数。
3. `src/domain/translation/mask.ts`：`maskTerms`/`unmaskTerms` + 占位符保护。
4. `src/domain/translation/validate.ts`：`validateResult`。
5. `src/domain/glossary/glossary.ts`：术语类型、applyGlossary。
6. `src/domain/ratelimit/policy.ts`：RateLimitPolicy 接口 + 令牌桶纯函数。
7. `src/domain/quality/gate.ts`：QualityGate 结构/语义检查。

**验收**：unit/domain 全部通过；无 IO 依赖。

### WP1.3 Storage 层（SQLite WAL）

1. `src/infrastructure/storage/db.ts`：打开 SQLite，启用 WAL、busy_timeout、foreign_keys。
2. `src/infrastructure/storage/migrations/001_init.sql`：tasks、queue、ledger、checkpoint、nodes、audit_log 表 + 索引。
3. `src/infrastructure/storage/storage.ts`：Storage Port 实现（CRUD + 事务）。
4. `src/infrastructure/storage/ledger.ts`：追加写、按 (taskId,idx) 查询、幂等。
5. `src/infrastructure/storage/queue.ts`：enqueue、claim (keyset pagination)、update status。
6. `src/infrastructure/storage/checkpoint.ts`：CheckpointStore（原子写）。

**验收**：integration/storage 通过；并发写不报 database locked。

### WP1.4 Checkpoint 机制

1. `src/application/checkpoint/checkpoint-service.ts`：save/load/validate。
2. 原子写：temp file + rename；checksum (sha256)。
3. 恢复：以 ledger 为准重建进度；不一致记录告警。

**验收**：中断后恢复，进度正确；损坏 checkpoint 回退。

### WP1.5 单节点适配器（Free Google）

1. `src/infrastructure/nodes/free/google-node.ts`：实现 TranslationNode。
2. 限流 + 重试 + 超时 + 错误分类。
3. 注册到 NodeRegistry（内存）。

**验收**：5 样本翻译返回目标语言。

### WP1.6 Queue + Worker（单进程）

1. `src/infrastructure/queue/inmemory-queue.ts`（SQLite-backed）。
2. `src/runtime/worker/worker.ts`：claim → translate → ledger write → checkpoint。
3. `src/application/pipeline/orchestrator.ts`：Prepare → Translate → Finalize（M1 简化版）。

**验收**：100 条样本端到端完成；ledger 正确。

### WP1.7 CLI 入口

1. `src/presentation/cli/run.ts`：`--profile --workers --dry-run`。
2. `src/presentation/cli/merge.ts`：ledger → output JSON。
3. Profile 加载：`config/profiles/*.json`。

**验收**：命令可跑；dry-run 100 条。

### WP1.8 断点恢复验证

1. 测试：跑 50 条 → Ctrl+C → 重跑 → 仅剩 50 条翻译，无重复 ledger。

**验收**：integration/checkpoint 通过。

---

## Phase M2 · 多节点 + 调度/限流 + 术语闸门 + 特殊文本

### WP2.1 NodeRegistry 持久化

1. `nodes` 表 CRUD；`src/application/node/node-service.ts`。
2. 启停/优先级/限流参数热更新（UI 与 API 共用）。
3. 健康检查定时器；熔断状态机。

**验收**：节点启停后路由变化；熔断触发与恢复。

### WP2.2 调度器

1. `src/application/scheduler/scheduler.ts`：content-aware、priority+fallback、load-aware。
2. `PROVIDERS`/`PROVIDER_MAP`/`normalOrder`/`adultOrder`。
3. 限流：令牌桶节点级+全局级；可运行时调参。

**验收**：adult 文本路由到 adult-capable 节点；fallback 正常。

### WP2.3 节点适配器扩展

1. Free：bilibili、mymemory、alibaba、lara、lingvanex、bing。
2. 每节点字符上限分片、批量策略。
3. 每节点通过 API Verification 10 步（tests/results/verification-*.md）。

**验收**：所有免费节点接入测试通过。

### WP2.4 术语闸门

1. `src/application/term/term-service.ts`：keep_english/fixed/candidate。
2. `src/domain/glossary/term-gate.ts`：翻译后校验。
3. 自动修复：keep_english 不得被译；fixed 必须按固定译文。

**验收**：术语闸门单测 + 集成通过。

### WP2.5 特殊文本处理

1. 占位符遮罩/还原 + 校验。
2. 代码片段识别与跳过。
3. 成人内容关键词分类器（google-profanity-words 基础词表 + 自定义 adult 关键词）。
4. 非正常字符：编码检测、控制字符、零宽、NFC、切分、空文本跳过。

**验收**：special-text 测试套件通过。

### WP2.6 本地/付费节点预留

1. `LocalLlamaNode`（默认 disabled）。
2. `PaidApiNode` 抽象（优先级放低）。
3. 预算控制骨架。

**验收**：节点可注册但默认不启用；路由不选中。

### WP2.7 代理池（多 IP）

1. `src/infrastructure/proxy/clash-subscription.ts`：解析 Clash 订阅 URL → 代理列表。
2. `src/application/proxy/proxy-pool.ts`：健康检查、轮换策略、per-IP 限流。
3. `src/infrastructure/proxy/proxy-agent.ts`：HTTP client 代理注入。
4. 节点绑定代理池；免费节点优先使用。
5. 开关 `proxyEnabled`（默认 false）。

**验收**：导入订阅 → 健康检查通过 → 轮换调用成功；per-IP 限流生效。

---

## Phase M3 · 增量匹配 + 多任务隔离 + QA

### WP3.1 IncrementalMatcher

1. `src/application/incremental/matcher.ts`：hash/fuzzy/id-only。
2. 输出 toTranslate/reused/changed/removed。
3. 迁移 reused 译文到新任务 ledger。

**验收**：incremental 测试通过；二次运行仅翻译新增。

### WP3.2 三种任务创建场景

1. 场景 1：全新文本 → 正常流程。
2. 场景 2：基于已有任务 → 先 exportTranslated → 走场景 3。
3. 场景 3：新+已翻译 → 解析已翻译词条 → 迁移 → 翻译。
4. `exportTranslated(task)` 实现。

**验收**：三场景 E2E 通过。

### WP3.3 多任务隔离

1. 任务独立 workDir/queue/ledger/log。
2. 全局节点配额协调（NodeRegistry）。
3. 并发两任务数据不串。

**验收**：isolation 测试通过。

### WP3.4 QA 质量闸门

1. 结构检查：JSON 完整性、占位符保留、长度比例。
2. 语义检查：未翻译检测、术语一致性。
3. 自动修复与重试循环（maxRounds）。

**验收**：QA 测试通过；失败条目重翻。

### WP3.5 任务完成与清理

1. 完成后生成最终输出文件。
2. 清理过程文件（queue/checkpoint/中间）。
3. 删除任务强制导出已翻译文件（UI 确认 + 导出）。

**验收**：清理后可恢复输出；未导出不可删除。

---

## Phase M4 · Daemon + Web UI + 实时推送

### WP4.1 Daemon

1. `src/runtime/daemon/server.ts`：Fastify HTTP + WS。
2. 优雅停机：SIGTERM/SIGINT → 完成当前批次 → fsync → checkpoint → 退出。
3. watchdog 自动重启。

**验收**：daemon 长跑；kill 后自动重启。

### WP4.2 REST API

1. 任务/节点/术语/日志/审计端点（docs/12-api.md）。
2. 错误码与消息。

**验收**：API 测试通过。

### WP4.3 Web UI（React/Vite）

1. 任务列表/创建/启动/暂停/恢复/取消。
2. 节点管理 UI（启停/限流/批量/maxChars/adult）。
3. 进度可视化；术语管理；日志 tail；审计。
4. 增量预览；任务删除强制导出。

**验收**：UI 手工验收清单通过。

### WP4.4 实时推送

1. WS：任务进度、节点健康、日志流。

**验收**：前端实时更新。

### WP4.5 简单认证

1. 用户名/密码；token 会话；单用户 admin。

**验收**：未认证请求 401。

---

## Phase M5 · 审计/日志追溯 + 部署 + 性能 + DuckDB

### WP5.1 审计与追溯

1. audit_log 表 + AuditService。
2. 日志查询 API + 导出轨迹报告。

**验收**：追溯查询与导出通过。

### WP5.2 部署打包

1. PM2/systemd/Docker 配置。
2. config/default.json + 环境变量覆盖。

**验收**：一键启动脚本可用。

### WP5.3 性能优化

1. SQLite 批量写入/fsync 调优。
2. 流式读取 + 内存预算 + LRU 缓存。
3. 压测：10⁴/10⁵/10⁶ 条目。

**验收**：性能报告（tests/perf）。

### WP5.4 DuckDB/Parquet 离线分析（可选）

1. 导出 ledger → Parquet。
2. DuckDB 聚合报表（术语频次、节点成功率、质量趋势）。

**验收**：离线报表可生成。

---

## 依赖关系

```
M1 (WP1.1→1.8) 
  → M2 (WP2.1→2.6)
    → M3 (WP3.1→3.5)
      → M4 (WP4.1→4.5)
        → M5 (WP5.1→5.4)
```

## 验收总览

- M1：单任务端到端 + 断点恢复。
- M2：多节点 + 术语闸门 + 特殊文本 + 节点 UI。
- M3：增量 + 三场景 + 多任务隔离 + QA + 清理。
- M4：Daemon + Web UI + 实时 + 认证。
- M5：审计追溯 + 部署 + 性能 + DuckDB。

---

## 新增需求调整（2026-12-05）

以下 11 项调整已纳入设计与规划：

1. **短词条策略**：多次翻译确认（顺序多次翻译 + 比对），不并行 → 影响 WP2.4/WP2.5 与调度器。
2. **批量拼接**：拼接前先判断是否到达；目标 ~80% 最大字符数 → WP2.3 节点适配器 + 调度器批量组装。
3. **批量内部化**：分配到 batch 节点时调度器内部等待下条数据至拼接限制再发送；不对外暴露批量方法 → WP2.2 调度器。
4. **QBS 初始值**：QBS=1，后续根据分析调整 → WP1.6/WP2.2。
5. **失败队列**：调度器维持 pending queue；失败词条入队尾标记失败源；分配时跳过失败源；全部失败则不入队并记录 → WP2.2 调度器。
6. **免费源优先级**：支持批量优先 → 字符数大优先 → 失败率低优先；支持配置排序 → WP2.1 NodeRegistry + WP2.2。
7. **失败冷却**：失败后至少 30s 才重试；记录完整失败原因 → WP2.2 + WP5.1 审计。
8. **调试开关与卡点**：整体流程 debug 开关；每阶段卡点控制（继续/跳过/终止） → WP4.1 Daemon + WP4.3 UI。
9. **手动审视翻译结果界面**：用户手动标记是否需要重新翻译 → WP4.3 UI。
10. **新增场景 4**：导入已翻译文本 + 手动标记重翻译 → WP3.2 任务场景。
11. **术语表结果界面**：手动标记是否为术语；可选择术语标记是否需重新翻译 → WP4.3 UI + WP2.4 术语。
12. **开关**：本地/付费/批量启用开关（`localEnabled`/`paidEnabled`/`batchEnabled`），UI/API 可运行时调整 → WP1.3 配置 + WP2.1/WP2.2/WP4.3。
13. **参考 old/ 代码**：可读取 `old/` 代码作为参考与审视，但不直接复制（旧实现有偏差）；设计与实现以新架构为准。
14. **代理池/多 IP**：Clash 订阅导入 + 健康检查 + 轮换策略 + per-IP 限流；节点可绑定代理池；开关 proxyEnabled → 新增 WP1.5 与 docs/18。

## 下一步

请回复 **"开始 M1"**，我将从 WP1.1 脚手架开始落地代码与测试。