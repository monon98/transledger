/**
 * 应用层：将翻译台账导出为 DuckDB 离线分析所需的 JSONL 与 SQL 文件。
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** DuckDB 导出输入。 */
export interface DuckDbExportInput { taskId: string; rows: { idx: number; sourceHash: string; target?: string; state: string; nodeId?: string; attempts?: number; durationMs?: number }[]; outDir: string; }

/**
 * 导出台账为 JSONL 并生成 DuckDB 分析 SQL 脚本。
 * @param input 导出参数。
 * @returns 生成的 jsonl 与 sql 文件路径。
 */
export function exportLedgerForDuckDb(input: DuckDbExportInput): { jsonlPath: string; sqlPath: string } {
  mkdirSync(input.outDir, { recursive: true });
  const jsonlPath = join(input.outDir, `${input.taskId}.jsonl`);
  const lines = input.rows.map(r => JSON.stringify(r));
  writeFileSync(jsonlPath, lines.join('\n') + '\n');

  const sqlPath = join(input.outDir, `${input.taskId}.sql`);
  const sql = `-- DuckDB offline analysis for task ${input.taskId}
-- Run: duckdb -c ".read ${input.taskId}.sql"
CREATE OR REPLACE VIEW ledger AS SELECT * FROM read_json_auto('${input.taskId}.jsonl');
SELECT count(*) AS total, sum(CASE WHEN state IN ('translated','retranslated','needs_retranslate') THEN 1 ELSE 0 END) AS ok_count FROM ledger;
SELECT node_id, count(*) AS n, avg(duration_ms) AS avg_ms FROM ledger GROUP BY node_id;
SELECT sourceHash, count(*) AS dup FROM ledger GROUP BY sourceHash HAVING count(*)>1;
`;
  writeFileSync(sqlPath, sql);
  return { jsonlPath, sqlPath };
}
