import type { TermPlaceholder, TermPlaceholderValidation } from '../send-text.js';

// 翻译节点耗时与占位符观测（load-aware 先行）：按任务×翻译节点累计调用数/成功/失败/总耗时，
// 并累计占位符校验通过与失败及涉及的占位符字符串，运行结束落 info 日志供后续调度权重与占位符形态对比。
type BatchSeparatorStats = {
  attempts: number;
  matched: number;
  mismatched: number;
  tooFew: number;
  tooMany: number;
  emptySegments: number;
  emptyResponses: number;
  failedResponses: number;
};
type NodeTimingEntry = {
  calls: number;
  ok: number;
  fail: number;
  totalMs: number;
  placeholderChecks: number;
  placeholderPass: number;
  placeholderFail: number;
  placeholderReasons: Record<string, number>;
  placeholderStrings: Set<string>;
  separatorStats: BatchSeparatorStats;
};
const nodeTiming = new Map<string, Map<string, NodeTimingEntry>>();
function nodeTimingFor(taskId: string, nodeId: string): NodeTimingEntry {
  let per = nodeTiming.get(taskId);
  if (!per) { per = new Map(); nodeTiming.set(taskId, per); }
  let cur = per.get(nodeId);
  if (!cur) {
    cur = {
      calls: 0, ok: 0, fail: 0, totalMs: 0,
      placeholderChecks: 0, placeholderPass: 0, placeholderFail: 0, placeholderReasons: {}, placeholderStrings: new Set(),
      separatorStats: { attempts: 0, matched: 0, mismatched: 0, tooFew: 0, tooMany: 0, emptySegments: 0, emptyResponses: 0, failedResponses: 0 },
    };
    per.set(nodeId, cur);
  }
  return cur;
}
export function recordNodeTiming(taskId: string, nodeId: string, ms: number, ok: boolean): void {
  const cur = nodeTimingFor(taskId, nodeId);
  cur.calls += 1; if (ok) cur.ok += 1; else cur.fail += 1; cur.totalMs += ms;
}
export function recordNodePlaceholderValidation(taskId: string, nodeId: string, placeholders: readonly TermPlaceholder[], validation: TermPlaceholderValidation): void {
  const cur = nodeTimingFor(taskId, nodeId);
  cur.placeholderChecks += 1;
  if (validation.ok) cur.placeholderPass += 1; else cur.placeholderFail += 1;
  for (const reason of validation.reasons) cur.placeholderReasons[reason] = (cur.placeholderReasons[reason] ?? 0) + 1;
  for (const p of placeholders) cur.placeholderStrings.add(p.token);
}
// 批量分隔符回包质量：r.ok=false / 空响应单独计数，只有成功且非空的回包才参与段数匹配统计。
export function recordBatchSeparatorResult(taskId: string, nodeId: string, expectedParts: number, parts: readonly string[], ok: boolean, hasText: boolean): void {
  const cur = nodeTimingFor(taskId, nodeId);
  const stats = cur.separatorStats;
  stats.attempts += 1;
  if (!ok) { stats.failedResponses += 1; return; }
  if (!hasText) { stats.emptyResponses += 1; return; }
  if (parts.length === expectedParts) stats.matched += 1;
  else {
    stats.mismatched += 1;
    if (parts.length < expectedParts) stats.tooFew += 1;
    else stats.tooMany += 1;
  }
  stats.emptySegments += parts.filter((p) => p.trim().length === 0).length;
}
export function nodeTimingSnapshot(taskId: string): {
  nodeId: string;
  calls: number;
  ok: number;
  fail: number;
  avgMs: number;
  totalMs: number;
  placeholderStats: { checks: number; passed: number; failed: number; reasons: Record<string, number>; strings: string[] };
  separatorStats: BatchSeparatorStats;
}[] {
  const per = nodeTiming.get(taskId);
  if (!per) return [];
  return [...per.entries()].map(([nodeId, v]) => ({
    nodeId,
    calls: v.calls,
    ok: v.ok,
    fail: v.fail,
    avgMs: v.calls ? Math.round(v.totalMs / v.calls) : 0,
    totalMs: v.totalMs,
    placeholderStats: {
      checks: v.placeholderChecks,
      passed: v.placeholderPass,
      failed: v.placeholderFail,
      reasons: { ...v.placeholderReasons },
      strings: [...v.placeholderStrings].sort(),
    },
    separatorStats: { ...v.separatorStats },
  })).sort((a, b) => b.calls - a.calls);
}

export function clearNodeTiming(taskId: string): void {
  nodeTiming.delete(taskId);
}
