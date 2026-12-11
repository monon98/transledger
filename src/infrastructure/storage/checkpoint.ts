/**
 * 基础设施层：检查点持久化（含校验和）。
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const CheckpointRowSchema = z.object({ stage: z.string().nullish(), data: z.string().nullish(), checksum: z.string().nullish() });

/** 检查点 data 载荷的真实结构（导入/术语分析进度与计数；passthrough 保留前向兼容字段）。 */
export const CheckpointPayloadSchema = z.object({
  stage: z.string().optional(),
  done: z.number().optional(),
  total: z.number().optional(),
  terms: z.number().optional(),
  termSkipped: z.boolean().optional(),
  termsError: z.string().optional(),
  error: z.string().optional(),
  reused: z.number().optional(),
  imported: z.number().optional(),
  noTranslation: z.number().optional(),
  pending: z.number().optional(),
}).passthrough();

export type CheckpointPayload = z.infer<typeof CheckpointPayloadSchema>;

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
  const row = db.prepare('SELECT stage, data, checksum FROM checkpoint WHERE task_id=?').get(taskId);
  const parsedRow = CheckpointRowSchema.safeParse(row);
  if (!parsedRow.success) return undefined;
  const rowData = String(parsedRow.data.data ?? '');
  const checksum = createHash('sha256').update(rowData).digest('hex');
  if (checksum !== String(parsedRow.data.checksum ?? '')) throw new Error('checkpoint checksum mismatch');
  const parsedData = CheckpointPayloadSchema.safeParse(JSON.parse(rowData || 'null'));
  return { stage: String(parsedRow.data.stage ?? ''), data: parsedData.success ? parsedData.data : null };
}
