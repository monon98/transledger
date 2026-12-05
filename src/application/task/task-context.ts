/**
 * 应用层：任务上下文创建，初始化工作目录与路径。
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** 任务上下文。 */
export interface TaskContext {
  taskId: string;
  workDir: string;
  dbPath: string;
  logPath: string;
}

/**
 * 创建任务上下文并确保工作目录存在。
 * @param baseDir 基础目录。
 * @param taskId 任务 id。
 * @returns 任务上下文。
 */
export function createTaskContext(baseDir: string, taskId: string): TaskContext {
  const workDir = join(baseDir, 'work', taskId);
  mkdirSync(workDir, { recursive: true });
  return { taskId, workDir, dbPath: join(workDir, 'task.sqlite'), logPath: join(workDir, 'task.log') };
}
