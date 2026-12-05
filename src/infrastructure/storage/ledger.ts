import type { DatabaseSync } from 'node:sqlite';

export interface LedgerEntry {
  taskId: string;
  idx: number;
  sourceHash: string;
  target?: string | undefined;
  channel?: string | undefined;
  nodeId?: string | undefined;
  attempts: number;
  ok: boolean;
  error?: string | undefined;
  durationMs?: number | undefined;
}

export function appendLedger(db: DatabaseSync, e: LedgerEntry): void {
  const stmt = db.prepare(`INSERT INTO ledger (task_id, idx, source_hash, target, channel, node_id, attempts, ok, error, duration_ms, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id, idx) DO UPDATE SET
      target=excluded.target, channel=excluded.channel, node_id=excluded.node_id,
      attempts=excluded.attempts, ok=excluded.ok, error=excluded.error,
      duration_ms=excluded.duration_ms, created_at=excluded.created_at`);
  stmt.run(e.taskId, e.idx, e.sourceHash, e.target ?? null, e.channel ?? null,
    e.nodeId ?? null, e.attempts, e.ok ? 1 : 0, e.error ?? null,
    e.durationMs ?? null, Date.now());
}

export function getLedger(db: DatabaseSync, taskId: string, idx: number): LedgerEntry | undefined {
  const row = db.prepare('SELECT * FROM ledger WHERE task_id=? AND idx=?').get(taskId, idx) as any;
  if (!row) return undefined;
  return { taskId: row.task_id, idx: row.idx, sourceHash: row.source_hash, target: row.target,
    channel: row.channel, nodeId: row.node_id, attempts: row.attempts, ok: !!row.ok,
    error: row.error, durationMs: row.duration_ms };
}

export function listLedger(db: DatabaseSync, taskId: string): LedgerEntry[] {
  const rows = db.prepare('SELECT * FROM ledger WHERE task_id=?').all(taskId) as any[];
  return rows.map(r => ({ taskId: r.task_id, idx: r.idx, sourceHash: r.source_hash, target: r.target,
    channel: r.channel, nodeId: r.node_id, attempts: r.attempts, ok: !!r.ok,
    error: r.error, durationMs: r.duration_ms }));
}
