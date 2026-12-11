import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedGet } from '../statement-cache.js';

export interface CheckpointRow {
  stage?: unknown;
  data?: unknown;
  [key: string]: unknown;
}

export function getCheckpoint(db: DatabaseSync, taskId: string): CheckpointRow | undefined {
  return cachedGet<CheckpointRow>(db, 'SELECT stage, data FROM checkpoint WHERE task_id=?', taskId);
}

export function getCheckpointData(db: DatabaseSync, taskId: string): { data?: unknown } | undefined {
  return cachedGet<{ data?: unknown }>(db, 'SELECT data FROM checkpoint WHERE task_id=?', taskId);
}

export function upsertCheckpoint(db: DatabaseSync, taskId: string, stage: string, dataText: string, now: number): void {
  cachedPrepare(
    db,
    `INSERT INTO checkpoint (task_id, stage, data, checksum, updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(task_id) DO UPDATE SET stage=excluded.stage, data=excluded.data, checksum=excluded.checksum, updated_at=excluded.updated_at`,
  ).run(taskId, stage, dataText, '', now);
}

export function deleteCheckpointByTask(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, 'DELETE FROM checkpoint WHERE task_id=?').run(taskId);
}
