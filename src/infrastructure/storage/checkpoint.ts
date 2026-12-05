import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface Checkpoint { stage: string; data: unknown; }

export function saveCheckpoint(db: DatabaseSync, taskId: string, cp: Checkpoint): void {
  const data = JSON.stringify(cp.data);
  const checksum = createHash('sha256').update(data).digest('hex');
  db.prepare(`INSERT INTO checkpoint (task_id, stage, data, checksum, updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(task_id) DO UPDATE SET stage=excluded.stage, data=excluded.data,
    checksum=excluded.checksum, updated_at=excluded.updated_at`)
    .run(taskId, cp.stage, data, checksum, Date.now());
}

export function loadCheckpoint(db: DatabaseSync, taskId: string): Checkpoint | undefined {
  const row = db.prepare('SELECT stage, data, checksum FROM checkpoint WHERE task_id=?').get(taskId) as any;
  if (!row) return undefined;
  const checksum = createHash('sha256').update(row.data).digest('hex');
  if (checksum !== row.checksum) throw new Error('checkpoint checksum mismatch');
  return { stage: row.stage, data: JSON.parse(row.data) };
}
