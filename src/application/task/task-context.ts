import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface TaskContext {
  taskId: string;
  workDir: string;
  dbPath: string;
  logPath: string;
}

export function createTaskContext(baseDir: string, taskId: string): TaskContext {
  const workDir = join(baseDir, 'work', taskId);
  mkdirSync(workDir, { recursive: true });
  return { taskId, workDir, dbPath: join(workDir, 'task.sqlite'), logPath: join(workDir, 'task.log') };
}
