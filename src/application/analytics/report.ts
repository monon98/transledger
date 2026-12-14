/**
 * 应用层：离线分析报表（基于 ledger 聚合，可选 DuckDB 加速）。
 */
export interface Report { termFreq: Record<string, number>; nodeSuccess: Record<string, { ok: number; total: number }>; retranslateRate: number; }

export function buildReport(rows: { node_id?: string | null; state?: string | null; target?: string | null; versionCount?: number | null }[]): Report {
  const nodeSuccess: Record<string, { ok: number; total: number }> = {};
  let retranslate = 0; let total = 0;
  for (const r of rows) {
    const n = r.node_id ?? 'unknown';
    if (!nodeSuccess[n]) nodeSuccess[n] = { ok: 0, total: 0 };
    nodeSuccess[n].total++;
    // 成功 = 有译文状态（retranslated 现为待选择未采纳，不计成功）；重译率按有重译历史口径：需重译/待选择 或 版本数>=2
    if (r.state === 'translated' || r.state === 'needs_retranslate') nodeSuccess[n].ok++;
    total++;
    if (r.state === 'needs_retranslate' || r.state === 'retranslated' || (r.versionCount ?? 0) >= 2) retranslate++;
  }
  return { termFreq: {}, nodeSuccess, retranslateRate: total ? retranslate / total : 0 };
}