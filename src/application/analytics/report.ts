/**
 * 应用层：离线分析报表（基于 ledger 聚合，可选 DuckDB 加速）。
 */
export interface Report { termFreq: Record<string, number>; nodeSuccess: Record<string, { ok: number; total: number }>; retranslateRate: number; }

export function buildReport(rows: { node_id?: string | null; state?: string | null; target?: string | null }[]): Report {
  const nodeSuccess: Record<string, { ok: number; total: number }> = {};
  let retranslate = 0; let total = 0;
  for (const r of rows) {
    const n = r.node_id ?? 'unknown';
    if (!nodeSuccess[n]) nodeSuccess[n] = { ok: 0, total: 0 };
    nodeSuccess[n].total++;
    // 成功 = 有译文状态；重译率 = (needs_retranslate + retranslated) / 全部
    if (r.state === 'translated' || r.state === 'retranslated' || r.state === 'needs_retranslate') nodeSuccess[n].ok++;
    total++;
    if (r.state === 'needs_retranslate' || r.state === 'retranslated') retranslate++;
  }
  return { termFreq: {}, nodeSuccess, retranslateRate: total ? retranslate / total : 0 };
}