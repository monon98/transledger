import type { DatabaseSync } from 'node:sqlite';
import { loadCheckpoint, saveCheckpoint } from '../../infrastructure/storage/checkpoint.js';

export interface CheckpointService {
  save(taskId: string, stage: string, data: unknown): void;
  load(taskId: string): { stage: string; data: unknown } | undefined;
}

export function createCheckpointService(db: DatabaseSync): CheckpointService {
  return {
    save(taskId, stage, data) { saveCheckpoint(db, taskId, { stage, data }); },
    load(taskId) { return loadCheckpoint(db, taskId); },
  };
}
