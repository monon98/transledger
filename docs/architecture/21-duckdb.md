# 21. DuckDB/Parquet 离线分析（可选）

## 导出入口（已实现）
- `exportLedgerForDuckDb(input)`：`src/application/audit/duckdb-export.ts`
- 输入：`{ taskId, rows, outDir }`
- 输出：`outDir/:taskId.jsonl` + `outDir/:taskId.sql`（DuckDB 视图与分析 SQL）。
- 测试：`tests/unit/audit/duckdb.test.ts`。

## 报表
- 术语频次：SELECT term, count(*) FROM glossary GROUP BY term
- 翻译节点成功率：SELECT node_id, count(*) AS n, avg(duration_ms) AS avg_ms FROM ledger GROUP BY node_id
- 重复源：SELECT sourceHash, count(*) AS dup FROM ledger GROUP BY sourceHash HAVING count(*)>1

## 使用限制
- 导出为 JSONL + DuckDB SQL，非 Parquet；需本机安装 DuckDB CLI 才能执行 `.sql`。
- 无 CLI 命令 `pnpm cli --export-parquet`（旧文档描述）；需调用函数或自行封装。
- 无自动触发；需在代码/脚本中调用 `exportLedgerForDuckDb`。
