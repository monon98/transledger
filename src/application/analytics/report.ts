/**
 * 应用层：离线分析报表（基于 ledger 聚合，可选 DuckDB 加速）。
 */
export interface Report { termFreq: Record<string, number>; nodeSuccess: Record<string, { ok: number; total: number }>; retranslateRate: number; }

export function buildReport(rows: { node_id?: string | null; ok?: number; retranslate?: number; target?: string | null }[]): Report {
  const nodeSuccess: Record<string, { ok: number; total: number }> = {};
  let retranslate = 0; let total = 0;
  for (const r of rows) {
    const n = r.node_id ?? 'unknown';
    if (!nodeSuccess[n]) nodeSuccess[n] = { ok: 0, total: 0 };
    nodeSuccess[n].total++;
    if (r.ok) nodeSuccess[n].ok++;
    total++;
    if (r.retranslate) retranslate++;
  }
  return { termFreq: {}, nodeSuccess, retranslateRate: total ? retranslate / total : 0 };
}