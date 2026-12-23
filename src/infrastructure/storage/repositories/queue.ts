import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';

function countOf(db: DatabaseSync, sql: string, ...params: (string | number)[]): number {
  const row = cachedGet<{ c?: unknown }>(db, sql, ...params);
  const v = row?.c;
  return (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0;
}

export function countQueueByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, "SELECT COUNT(*) c FROM queue WHERE task_id=? AND status='pending'", taskId);
}

export function listPendingQueueIdx(db: DatabaseSync, taskId: string): { idx: number }[] {
  return cachedAll<{ idx: number }>(db, "SELECT idx FROM queue WHERE task_id=? AND status='pending'", taskId);
}

export function resetClaimedQueue(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, "UPDATE queue SET status='pending' WHERE task_id=? AND status='claimed'").run(taskId);
}

export function insertQueueOrIgnoreForRetranslate(db: DatabaseSync, q: { taskId: string; idx: number; sourceHash: string; avoidNode: string | null }): void {
  cachedPrepare(db, "INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) VALUES (?, ?, ?, 'pending', NULL, 0, ?)")
    .run(q.taskId, q.idx, q.sourceHash, q.avoidNode);
}

export function updateQueuePendingAvoid(db: DatabaseSync, q: { taskId: string; idx: number; avoidNode: string | null }): void {
  cachedPrepare(db, "UPDATE queue SET status='pending', avoid_node=? WHERE task_id=? AND idx=?").run(q.avoidNode, q.taskId, q.idx);
}

export function insertQueuePending(db: DatabaseSync, q: { taskId: string; idx: number; sourceHash: string; preferredNode: string | null; priority: number }): void {
  cachedPrepare(db, 'INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority) VALUES (?,?,?,?,?,?)')
    .run(q.taskId, q.idx, q.sourceHash, 'pending', q.preferredNode, q.priority);
}

export function updateQueuePendingPreferred(db: DatabaseSync, q: { taskId: string; idx: number; preferredNode: string | null }): void {
  cachedPrepare(db, "UPDATE queue SET status='pending', preferred_node=?, priority=1 WHERE task_id=? AND idx=?").run(q.preferredNode, q.taskId, q.idx);
}

export function deleteQueueByTask(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, 'DELETE FROM queue WHERE task_id=?').run(taskId);
}

export function deleteQueueByStatus(db: DatabaseSync, taskId: string, status: string): void {
  cachedPrepare(db, 'DELETE FROM queue WHERE task_id=? AND status=?').run(taskId, status);
}

export function deleteQueueEntry(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'DELETE FROM queue WHERE task_id=? AND idx=?').run(taskId, idx);
}

/** 认领前读取有限窗口的 pending 队列行（组批最多取 200 条）。 */
export function listPendingQueueRowsForClaim(db: DatabaseSync, taskId: string): { idx: number; source_hash?: unknown; preferred_node?: unknown; avoid_node?: unknown }[] {
  return cachedAll<{ idx: number; source_hash?: unknown; preferred_node?: unknown; avoid_node?: unknown }>(
    db,
    "SELECT idx, source_hash, preferred_node, avoid_node FROM queue WHERE task_id=? AND status='pending' ORDER BY priority DESC, idx LIMIT 200",
    taskId,
  );
}

/** 将指定队列行标记为已认领。 */
export function claimQueueEntry(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, "UPDATE queue SET status='claimed' WHERE task_id=? AND idx=?").run(taskId, idx);
}

/** 为需重译条目补 pending 队列（已存在队列行则忽略）。 */
export function insertQueueFromNeedsRetranslate(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, "INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) SELECT task_id, idx, source_hash, 'pending', NULL, 1, NULL FROM ledger WHERE task_id=? AND state='needs_retranslate'").run(taskId);
}
