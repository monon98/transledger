/**
 * 基础设施层：翻译台账持久化。
 */

import type { DatabaseSync } from 'node:sqlite';

/** 台账条目。 */
export interface LedgerEntry {
  taskId: string;
  idx: number;
  sourceHash: string;
  source?: string | undefined;
  target?: string | undefined;
  channel?: string | undefined;
  nodeId?: string | undefined;
  attempts: number;
  ok: boolean;
  error?: string | undefined;
  durationMs?: number | undefined;
  retranslate?: boolean | undefined;
  retranslated?: boolean | undefined;
  retranslateReason?: string | undefined;
}

/**
 * 追加或更新台账条目（按 task+idx upsert）。
 * @param db SQLite 数据库。
 * @param e 台账条目。
 */
export function appendLedger(db: DatabaseSync, e: LedgerEntry): void {
  const stmt = db.prepare(`INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, ok, error, duration_ms, retranslate, retranslated, retranslate_reason, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id, idx) DO UPDATE SET
      target=excluded.target, channel=excluded.channel, node_id=excluded.node_id,
      attempts=excluded.attempts, ok=excluded.ok, error=excluded.error,
      duration_ms=excluded.duration_ms, retranslate=excluded.retranslate, retranslated=excluded.retranslated, retranslate_reason=excluded.retranslate_reason, created_at=excluded.created_at`);
  stmt.run(e.taskId, e.idx, e.sourceHash, e.source ?? null, e.target ?? null, e.channel ?? null,
    e.nodeId ?? null, e.attempts, e.ok ? 1 : 0, e.error ?? null,
    e.durationMs ?? null, e.retranslate ? 1 : 0, e.retranslated ? 1 : 0, e.retranslateReason ?? null, Date.now());
}

/**
 * 获取单条台账记录。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @param idx 条目索引。
 * @returns 台账条目或 undefined。
 */
export function getLedger(db: DatabaseSync, taskId: string, idx: number): LedgerEntry | undefined {
  const row = db.prepare('SELECT * FROM ledger WHERE task_id=? AND idx=?').get(taskId, idx) as any;
  if (!row) return undefined;
  return { taskId: row.task_id, idx: row.idx, sourceHash: row.source_hash, source: row.source,
    target: row.target, channel: row.channel, nodeId: row.node_id, attempts: row.attempts, ok: !!row.ok,
    error: row.error, durationMs: row.duration_ms };
}

/**
 * 列出任务全部台账记录。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @returns 台账条目列表。
 */
export function listLedger(db: DatabaseSync, taskId: string): LedgerEntry[] {
  const rows = db.prepare('SELECT * FROM ledger WHERE task_id=?').all(taskId) as any[];
  return rows.map(r => ({ taskId: r.task_id, idx: r.idx, sourceHash: r.source_hash, source: r.source,
    target: r.target, channel: r.channel, nodeId: r.node_id, attempts: r.attempts, ok: !!r.ok,
    error: r.error, durationMs: r.duration_ms, retranslate: !!r.retranslate, retranslated: !!r.retranslated, retranslateReason: r.retranslate_reason ?? undefined }));
}
