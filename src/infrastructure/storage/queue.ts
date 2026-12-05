import type { DatabaseSync } from 'node:sqlite';

export type QueueStatus = 'pending' | 'claimed' | 'done' | 'failed';

export function enqueue(db: DatabaseSync, taskId: string, idx: number, sourceHash: string): void {
  db.prepare('INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status) VALUES (?,?,?,?)')
    .run(taskId, idx, sourceHash, 'pending');
}

export function claimNext(db: DatabaseSync, taskId: string): { idx: number; sourceHash: string } | undefined {
  const row = db.prepare("SELECT idx, source_hash FROM queue WHERE task_id=? AND status='pending' ORDER BY idx LIMIT 1").get(taskId) as any;
  if (!row) return undefined;
  db.prepare("UPDATE queue SET status='claimed' WHERE task_id=? AND idx=?").run(taskId, row.idx);
  return { idx: row.idx, sourceHash: row.source_hash };
}

export function markDone(db: DatabaseSync, taskId: string, idx: number): void {
  db.prepare("UPDATE queue SET status='done' WHERE task_id=? AND idx=?").run(taskId, idx);
}

export function markFailed(db: DatabaseSync, taskId: string, idx: number, failedSource: string): void {
  db.prepare("UPDATE queue SET status='failed', failed_source=? WHERE task_id=? AND idx=?").run(failedSource, taskId, idx);
}
