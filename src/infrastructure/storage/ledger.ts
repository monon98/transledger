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
  const row = db.prepare('SELECT * FROM ledger WHERE task_id=? AND idx=?').get(taskId, idx) as unknown as { task_id?: unknown; idx?: unknown; source_hash?: unknown; source?: unknown; target?: unknown; channel?: unknown; node_id?: unknown; attempts?: unknown; ok?: unknown; error?: unknown; duration_ms?: unknown } | undefined;
  if (!row) return undefined;
  return { taskId: String(row.task_id ?? ''), idx: Number(row.idx ?? 0), sourceHash: String(row.source_hash ?? ''), source: row.source != null ? String(row.source) : undefined,
    target: row.target != null ? String(row.target) : undefined, channel: row.channel != null ? String(row.channel) : undefined, nodeId: row.node_id != null ? String(row.node_id) : undefined, attempts: Number(row.attempts ?? 0), ok: !!row.ok,
    error: row.error != null ? String(row.error) : undefined, durationMs: row.duration_ms != null ? Number(row.duration_ms) : undefined };
}

/**
 * 列出任务全部台账记录。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @returns 台账条目列表。
 */
export function listLedger(db: DatabaseSync, taskId: string): LedgerEntry[] {
  const rows = db.prepare('SELECT * FROM ledger WHERE task_id=?').all(taskId) as unknown as { task_id?: unknown; idx?: unknown; source_hash?: unknown; source?: unknown; target?: unknown; channel?: unknown; node_id?: unknown; attempts?: unknown; ok?: unknown; error?: unknown; duration_ms?: unknown; retranslate?: unknown; retranslated?: unknown; retranslate_reason?: unknown }[];
  return rows.map(r => ({ taskId: String(r.task_id ?? ''), idx: Number(r.idx ?? 0), sourceHash: String(r.source_hash ?? ''), source: r.source != null ? String(r.source) : undefined,
    target: r.target != null ? String(r.target) : undefined, channel: r.channel != null ? String(r.channel) : undefined, nodeId: r.node_id != null ? String(r.node_id) : undefined, attempts: Number(r.attempts ?? 0), ok: !!r.ok,
    error: r.error != null ? String(r.error) : undefined, durationMs: r.duration_ms != null ? Number(r.duration_ms) : undefined, retranslate: !!r.retranslate, retranslated: !!r.retranslated, retranslateReason: r.retranslate_reason != null ? String(r.retranslate_reason) : undefined }));
}
