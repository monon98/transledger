/**
 * 台账人工条目判定：仅以 user/adopted origin='manual' 或人工保留原文 reason='manual_keep'
 * 标识“用户明确决定过的译文”。自动流程默认跳过这些条目，避免把人工结果当机器结果覆盖。
 */
export function isManualLedgerEntry(row: { origin?: unknown; state_reason?: unknown } | null | undefined): boolean {
  return String(row?.origin ?? '') === 'manual' || String(row?.state_reason ?? '') === 'manual_keep';
}
