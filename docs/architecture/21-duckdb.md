# 21. DuckDB/Parquet 离线分析（可选）

现状基线：2026-12-22（HEAD e621eca）

## 现状：仅离线函数，未接入 API/CLI

- 唯一实现：`src/application/audit/duckdb-export.ts` 的离线函数 `exportLedgerForDuckDb(input)`，**不是已接线的 HTTP 路由或 CLI 命令**（`git grep exportLedgerForDuckDb` 只命中定义与测试）。
- 输入：`{ taskId: string, rows: Array<{ idx, sourceHash, target?, state, nodeId?, attempts?, durationMs? }>, outDir: string }`（由调用方自行提供 ledger 行，函数不直接查询 SQLite）。
- 输出：`{ jsonlPath, sqlPath }`；在 `outDir` 写 `${taskId}.jsonl` 与 `${taskId}.sql`。`outDir` 若不存在会先 `mkdirSync(outDir, { recursive: true })`。
- JSONL：每个传入 row 一行 `JSON.stringify(row)`，行间以 `\n` 连接、末尾带 `\n`（键名为 camelCase：`sourceHash`、`nodeId`、`durationMs` 等）。
- SQL 模板（生成到 `${taskId}.sql`）：
  - `-- DuckDB offline analysis for task ${taskId}`
  - `-- Run: duckdb -c ".read ${taskId}.sql"`
  - `CREATE OR REPLACE VIEW ledger AS SELECT * FROM read_json_auto('${taskId}.jsonl');`
  - `SELECT count(*) AS total, sum(CASE WHEN state IN ('translated','retranslated','needs_retranslate') THEN 1 ELSE 0 END) AS ok_count FROM ledger;`
  - `SELECT node_id, count(*) AS n, avg(duration_ms) AS avg_ms FROM ledger GROUP BY node_id;`
  - `SELECT sourceHash, count(*) AS dup FROM ledger GROUP BY sourceHash HAVING count(*)>1;`
- 不生成 Parquet 文件；无 `pnpm cli --export-parquet`；无自动触发；需调用方在代码/脚本中调用该函数，并自行准备 `rows` 与 `outDir`。
- 测试：仅 `tests/unit/audit/duckdb.test.ts`（describe `duckdb export (WP5.4)`）引用，断言生成的 jsonl/sql 文件存在、jsonl 包含 `"state":"translated"`；**不实际执行 DuckDB，也不校验 SQL 列名**。

## 列名口径与 SQL 潜在不一致（客观描述，待验证/疑似）

- SQLite `ledger` 表列名为 snake_case：`source_hash`、`node_id`、`duration_ms`、`task_id`、`idx`、`target`、`source`、`origin`、`attempts`、`error`、`state`、`state_reason`、`created_at`、`validate_sig`（见 `src/infrastructure/storage/migrations.ts`）。
- 导出 JSONL 的键名是 camelCase：`sourceHash`、`nodeId`、`durationMs`（以及 `idx`、`state`、`target`、`attempts`）。
- 生成 SQL 中：
  - 第 1 条统计用 `state`——JSONL 中存在 `state`，一致。
  - 第 2 条按 `node_id`、`duration_ms` 分组/求平均——JSONL 中对应键为 `nodeId`、`durationMs`，**疑似列名不一致**；`read_json_auto` 生成的列名按 JSON 键（`nodeId`/`durationMs`），该查询可能找不到 `node_id`/`duration_ms` 列。
  - 第 3 条用 `sourceHash`——与 JSONL 键一致。
- 以上为静态核对结论；**本次未在本机实际运行 DuckDB 验证**（待验证/疑似），文档只描述现状，不修改代码。若后续执行生成 SQL，第 2 条可能报列不存在；修复需改 `duckdb-export.ts` 或统一 JSONL 键名口径。
- 生成 SQL 使用相对文件名 `${taskId}.jsonl`，需以 `outDir` 为工作目录执行（注释中的命令假设在当前目录）。

## 报表现状

- 函数生成的 `.sql` 仅含上述 3 条 `SELECT`；`-- DuckDB offline analysis` 视图基于 JSONL 行。
- 旧文提到的“术语频次：`SELECT term, count(*) FROM glossary GROUP BY term`”**不在** `duckdb-export.ts` 生成内容中，当前没有术语表的 DuckDB 导出/JSONL 生成实现；该查询属于 SQLite 侧查询，需另行封装（未实现）。
- 第 2 条 SQL 只按 `node_id` 统计行数与 `avg(duration_ms)`，没有成功率计算或成功状态过滤；旧文把该输出称为“翻译节点成功率”并不准确，应以 SQL 实际语义为准。

## 使用限制

- 导出为 JSONL + DuckDB SQL，**非 Parquet**；需本机安装 DuckDB CLI 才能执行 `.sql`（本次未运行，未验证）。
- 无 HTTP 端点、无 CLI 子命令、无自动触发；调用方必须自行提供 ledger 行（字段 camelCase：`idx`/`sourceHash`/`state`，可选 `target`/`nodeId`/`attempts`/`durationMs`）。
- 测试仅覆盖文件生成与部分 JSONL 内容，不覆盖 DuckDB 执行与 SQL 列名。
