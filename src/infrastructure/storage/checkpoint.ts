/**
 * 基础设施层：检查点持久化（含校验和）。
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** 检查点。 */
export interface Checkpoint { stage: string; data: unknown; }

/**
 * 保存检查点，数据以 JSON 存储并附 SHA-256 校验和。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @param cp 检查点。
 */
export function saveCheckpoint(db: DatabaseSync, taskId: string, cp: Checkpoint): void {
  const data = JSON.stringify(cp.data);
  const checksum = createHash('sha256').update(data).digest('hex');
  db.prepare(`INSERT INTO checkpoint (task_id, stage, data, checksum, updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(task_id) DO UPDATE SET stage=excluded.stage, data=excluded.data,
    checksum=excluded.checksum, updated_at=excluded.updated_at`)
    .run(taskId, cp.stage, data, checksum, Date.now());
}

/**
 * 加载检查点并校验 checksum。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @returns 检查点或 undefined。
 */
export function loadCheckpoint(db: DatabaseSync, taskId: string): Checkpoint | undefined {
  const row = db.prepare('SELECT stage, data, checksum FROM checkpoint WHERE task_id=?').get(taskId) as unknown as { stage?: unknown; data?: unknown; checksum?: unknown } | undefined;
  if (!row) return undefined;
  const rowData = String(row.data ?? '');
  const checksum = createHash('sha256').update(rowData).digest('hex');
  if (checksum !== String(row.checksum ?? '')) throw new Error('checkpoint checksum mismatch');
  return { stage: String(row.stage ?? ''), data: JSON.parse(rowData) as unknown };
}
