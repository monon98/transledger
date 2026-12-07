# 17 · 旧版代码审视：经验与避坑点

> 来源：`old/` 代码审计（2026-12-05）。仅提取经验，不复制代码。

## A. 可借鉴（设计已采纳）

- 引擎与项目配置分离（profile 驱动）。
- 账本追加式 + "最后成功为准"，支持重试与迁移。
- 按敏感度的内容路由（adult 不送审查型节点）。
- 批量编号请求 `[i] text` 提升吞吐，配合保真校验。
- 术语闸门作为 provider 补充，提升准确率。
- Keep-English 遮罩 token 保护专有名词。
- 本地模型与 API 工作集分离避免事件循环饥饿。
- Watchdog 进程守护。

## B. 避坑清单（新实现必须避免）

### 并发与 IO
1. **Google 并发 ≤4**（per-IP 全局限流），曾因并发 12 被封数小时。
2. **避免 fsync 每小批**：批量 fsync 或依赖 OS；SQLite WAL + 批量事务。
3. **避免同步读取大 JSONL 全文件**：流式 + 索引（SQLite）。
4. **避免 `spawnSync` 阻塞编排器**：异步 spawn + 超时。
5. **避免事件循环饥饿**：隔离 CPU/IO 密集车道或用 worker threads。
6. **Watchdog 命令拆分**：不要按空白拆分命令（路径含空格）；用数组参数。

### 缓存与状态
7. **避免无界缓存**（如按部分 key 缓存术语）；必须考虑数据变更与内存上限。
8. **避免 advisory-only 状态文件**：状态机必须权威且可恢复；pipeline_state 不一致曾导致 resume 错乱。
9. **避免任务队列按类型而非 id 去重**：应按任务 id。

### 文本与遮罩
10. **避免位置式 token 修复**（unmask 时按位置插入）；严格校验标记，失败则重翻。
11. **避免把任意大写词当作专有名词**（passthrough 误判）；需术语表确认。
12. **UTF-8 损坏**：批量拼接可能切分多字节字符；保留防御层 + per-entry fallback。
13. **遮罩 regex 的 lastIndex 风险**：避免复用带 `g` 标志的 regex 的 `.test()`。

### 节点与调度
14. **避免把已禁用节点混入 scheduler 顺序**；仅启用节点参与路由。
15. **避免顺序执行 `/translate/batch`**：必须真正批量。
16. **避免 MyMemory 配额耗尽后仍反复调用**：12h 禁用 + 记录。
17. **避免 Google lock 串行化 batch 与 scheduler**：按 per-IP 限流而非全局锁。

### 术语
18. **避免多文件重叠术语源**（never_names/keep_in_source/fixed_renderings）；单一数据源。
19. **避免硬编码术语表**：数据驱动、profile 作用域。
20. **术语归一化/聚类**：新版已实现（DBSCAN + 归一化 + adaptive minCount），见 `src/domain/glossary/*`、`src/domain/term/*`、`src/application/term/candidate-extractor.ts`。`glossary` 表通过迁移增加 `normalized_key`/`cluster_id`。

### 成人内容
21. **避免模糊词导致误判**（come/back/kill/hit）；成人关键词需精确并可配置/可审计。
22. **Bilibili/index-translate 实为聊天模型**：会改写/拒翻；成人内容必须路由到 capable 节点。

### 日志与审计
23. **日志同步写入技术债**：当前 `logger.ts` 使用 `pino.destination({ sync: true })`，`server.ts`/`routes.ts` 使用 `appendFileSync` 写 `daemon.log`；与"避免 appendFileSync 阻塞"经验冲突。建议改为异步写入 + rotation（未实现）。
24. **避免无 rotation/无 per-entry 审计**：结构化日志 + 审计表。
25. **`channel` 字段语义需明确**（glossary vs plain），避免歧义。

### 其他
26. **`term_gate` 硬编码 adult 术语映射存在矛盾**（cock 同时在接受与错误列表）；数据驱动避免。
27. **Passthrough 启发式** `/^[A-Z][a-zA-Z]+$/` 误判；改为术语表确认。

## C. 旧版未实现但设计了的能力（新版决定取舍）

- 多文件单任务、跨任务全局术语：旧版设计但未实现。新版术语聚类/变体已实现；跨任务全局术语仍未实现。

## D. 对应设计文档的更新建议

- 存储：已采用 SQLite WAL + 流式 + 索引（对应 B.2/B.3）。
- 调度器：Google 并发 ≤4、per-IP 限流、失败冷却 30s（对应 B.1/B.16/B.7）。
- 术语：单一数据源 + 数据驱动（对应 B.18/B.19）。
- 日志：异步 + rotation + 审计表（对应 B.23/B.24）。
- 调试开关与卡点：避免 advisory 状态（对应 B.8）。
