/**
 * 基础设施层：任务队列持久化。
 */

import type { DatabaseSync } from 'node:sqlite';
import { cachedGet } from './statement-cache.js';

/** 队列状态。 */
export type QueueStatus = 'pending' | 'claimed' | 'done' | 'failed';

/**
 * 入队条目（忽略重复）。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @param idx 条目索引。
 * @param sourceHash 源文本哈希。
 */
export function enqueue(db: DatabaseSync, taskId: string, idx: number, sourceHash: string, preferredNode?: string | null, priority?: number, avoidNode?: string | null): void {
  db.prepare('INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) VALUES (?,?,?,?,?,?,?)')
    .run(taskId, idx, sourceHash, 'pending', preferredNode ?? null, priority ?? 0, avoidNode ?? null);
}

/** 批量入队条目（单条 prepared 语句 + 单事务，忽略重复）。 */
export interface EnqueueEntry { idx: number; sourceHash: string; preferredNode?: string | null; priority?: number; avoidNode?: string | null }

/**
 * 批量入队：复用一条 prepared 语句并在单事务内写入，避免逐条 prepare/INSERT 的自动提交开销。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @param entries 待入队条目。
 */
export function enqueueMany(db: DatabaseSync, taskId: string, entries: EnqueueEntry[]): void {
  if (entries.length === 0) return;
  const stmt = db.prepare('INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) VALUES (?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  try {
    for (const e of entries) {
      stmt.run(taskId, e.idx, e.sourceHash, 'pending', e.preferredNode ?? null, e.priority ?? 0, e.avoidNode ?? null);
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

/**
 * 领取下一个待处理条目并标记为 claimed。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @returns 条目信息或 undefined。
 */
export function claimNext(db: DatabaseSync, taskId: string): { idx: number; sourceHash: string; preferredNode: string | null; avoidNode: string | null } | undefined {
  const row = cachedGet<{ idx?: unknown; source_hash?: unknown; preferred_node?: unknown; avoid_node?: unknown }>(db, "SELECT idx, source_hash, preferred_node, avoid_node FROM queue WHERE task_id=? AND status='pending' ORDER BY priority DESC, idx LIMIT 1", taskId);
  if (!row) return undefined;
  const rowIdx = Number(row.idx ?? 0);
  db.prepare("UPDATE queue SET status='claimed' WHERE task_id=? AND idx=?").run(taskId, rowIdx);
  return { idx: rowIdx, sourceHash: String(row.source_hash ?? ''), preferredNode: row.preferred_node != null ? String(row.preferred_node) : null, avoidNode: row.avoid_node != null ? String(row.avoid_node) : null };
}

/**
 * 标记条目完成。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @param idx 条目索引。
 */
export function markDone(db: DatabaseSync, taskId: string, idx: number): void {
  db.prepare("UPDATE queue SET status='done' WHERE task_id=? AND idx=?").run(taskId, idx);
}

/**
 * 标记条目失败并记录失败源。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @param idx 条目索引。
 * @param failedSource 失败源节点 id。
 */
export function markFailed(db: DatabaseSync, taskId: string, idx: number, failedSource: string): void {
  db.prepare("UPDATE queue SET status='failed', failed_source=? WHERE task_id=? AND idx=?").run(failedSource, taskId, idx);
}
