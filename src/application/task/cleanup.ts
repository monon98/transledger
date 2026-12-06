/**
 * 应用层：任务文件清理与删除条件检查。
 */

import { rmSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 清理任务相关的临时文件和导出文件。
 * @param workDirOrTaskId 工作目录路径或任务 ID。
 * @param keepOutput 是否保留输出文件（导出文件）。默认 false（删除）。
 */
export function cleanupTaskFiles(workDirOrTaskId: string, keepOutput = false): void {
  const isPath = workDirOrTaskId.includes('/') || workDirOrTaskId.includes('\\');
  let workDir: string;
  let taskId: string;
  if (isPath) {
    workDir = workDirOrTaskId;
    taskId = workDirOrTaskId.split(/[/\\]/).pop() ?? workDirOrTaskId;
  } else {
    taskId = workDirOrTaskId;
    workDir = join('data', 'work', taskId);
  }

  // 1. 清理进程临时子目录
  if (existsSync(workDir)) {
    const targets = ['queue', 'checkpoint', 'intermediate'];
    for (const t of targets) {
      const p = join(workDir, t);
      if (existsSync(p)) rmSync(p, { recursive: true, force: true });
    }
    if (!keepOutput) {
      const outDir = join(workDir, 'output');
      if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
    }
  }
  // 2. 清理 pending entries 临时文件
  const pendingFile = join('data', 'tasks', `${taskId}.json`);
  if (existsSync(pendingFile)) {
    try { unlinkSync(pendingFile); } catch {}
  }
  // 3. 清理导出文件（除非 keepOutput）
  if (!keepOutput) {
    const outputFile = join('data', 'output', `${taskId}.json`);
    if (existsSync(outputFile)) {
      try { unlinkSync(outputFile); } catch {}
    }
  }
}

/**
 * 清理任务的所有文件（包括导出文件），用于延迟删除到期时。
 * @param taskId 任务 ID。
 */
export function cleanupAllTaskFiles(taskId: string): void {
  cleanupTaskFiles(taskId, false);
}

/**
 * 判断任务是否可删除（需已导出翻译文件）。
 * @param hasExported 是否已导出。
 * @returns 是否可删除及原因。
 */
export function canDeleteTask(hasExported: boolean): { ok: boolean; reason?: string } {
  if (!hasExported) return { ok: false, reason: 'translated file not exported' };
  return { ok: true };
}
