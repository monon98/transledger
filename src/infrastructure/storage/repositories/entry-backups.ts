import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';

export interface EntryBackupRow {
  task_id: string;
  idx: number;
  target: string;
  node_id: string | null;
  created_at: number;
}

export function getEntryBackup(db: DatabaseSync, taskId: string, idx: number): EntryBackupRow | undefined {
  return cachedGet<EntryBackupRow>(db, 'SELECT task_id, idx, target, node_id, created_at FROM entry_backups WHERE task_id=? AND idx=?', taskId, idx);
}

/** 单条备份：一个词条只保留最近一次人工保留原文前的旧译文。 */
export function saveEntryBackup(db: DatabaseSync, b: { taskId: string; idx: number; target: string; nodeId: string | null; createdAt: number }): void {
  cachedPrepare(db, 'INSERT INTO entry_backups (task_id, idx, target, node_id, created_at) VALUES (?,?,?,?,?) ON CONFLICT(task_id, idx) DO UPDATE SET target=excluded.target, node_id=excluded.node_id, created_at=excluded.created_at')
    .run(b.taskId, b.idx, b.target, b.nodeId, b.createdAt);
}

export function deleteEntryBackup(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'DELETE FROM entry_backups WHERE task_id=? AND idx=?').run(taskId, idx);
}

export function deleteEntryBackupsByTask(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, 'DELETE FROM entry_backups WHERE task_id=?').run(taskId);
}

/** 清理任务已不存在的孤儿备份（任务延迟删除中途崩溃/旧数据残留时兜底）。 */
export function deleteOrphanEntryBackups(db: DatabaseSync): number {
  const info = cachedPrepare(db, 'DELETE FROM entry_backups WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id = entry_backups.task_id)').run();
  return Number(info?.changes ?? 0);
}

/** 按 idx 集预载备份（每 500 个 idx 一发查询）。 */
export function listEntryBackupsByTaskIdxs(db: DatabaseSync, taskId: string, idxs: number[]): Map<number, EntryBackupRow> {
  const map = new Map<number, EntryBackupRow>();
  for (let k = 0; k < idxs.length; k += 500) {
    const part = idxs.slice(k, k + 500);
    if (part.length === 0) continue;
    const rows = cachedAll<EntryBackupRow>(db, `SELECT task_id, idx, target, node_id, created_at FROM entry_backups WHERE task_id=? AND idx IN (${part.map(() => '?').join(',')})`, taskId, ...part);
    for (const r of rows) map.set(Number(r.idx), r);
  }
  return map;
}
