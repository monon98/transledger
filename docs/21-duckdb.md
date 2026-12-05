# 21. DuckDB/Parquet 离线分析（可选）

## 导出
- `exportTranslated` + ledger → Parquet（需 duckdb-node）
- 命令：`pnpm cli --export-parquet --task <id>`

## 报表
- 术语频次：SELECT term, count(*) FROM glossary GROUP BY term
- 节点成功率：SELECT node_id, avg(ok) FROM ledger GROUP BY node_id
- 质量趋势：按 task_id 聚合 retranslate 比例

## 状态
- 可选功能，M5 后续实现
