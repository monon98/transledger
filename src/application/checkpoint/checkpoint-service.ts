/**
 * 应用层：检查点服务，封装检查点的保存与加载。
 */

import type { DatabaseSync } from 'node:sqlite';
import { loadCheckpoint, saveCheckpoint } from '../../infrastructure/storage/checkpoint.js';

/** 检查点服务接口。 */
export interface CheckpointService {
  save(taskId: string, stage: string, data: unknown): void;
  load(taskId: string): { stage: string; data: unknown } | undefined;
}

/**
 * 创建基于 SQLite 的检查点服务。
 * @param db SQLite 数据库连接。
 * @returns 检查点服务实例。
 */
export function createCheckpointService(db: DatabaseSync): CheckpointService {
  return {
    save(taskId, stage, data) { saveCheckpoint(db, taskId, { stage, data }); },
    load(taskId) { return loadCheckpoint(db, taskId); },
  };
}
