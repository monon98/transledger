/**
 * 应用层：任务文件清理与删除条件检查。
 */

import { access, constants, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { logSwallowed } from '../../infrastructure/logging/logger.js';

/**
 * 清理任务相关的临时文件和导出文件。
 * @param workDirOrTaskId 工作目录路径或任务 ID。
 * @param keepOutput 是否保留输出文件（导出文件）。默认 false（删除）。
 */
export async function cleanupTaskFiles(workDirOrTaskId: string, keepOutput = false): Promise<void> {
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
  try {
    await access(workDir, constants.F_OK);
    const targets = ['queue', 'checkpoint', 'intermediate'];
    for (const t of targets) {
      const p = join(workDir, t);
      await rm(p, { recursive: true, force: true });
    }
    if (!keepOutput) {
      const outDir = join(workDir, 'output');
      await rm(outDir, { recursive: true, force: true });
    }
  } catch {
    // Work directory does not exist; cleanup is a no-op.
  }
  // 2. 清理 pending entries 临时文件
  const pendingFile = join('data', 'tasks', `${taskId}.json`);
  try { await unlink(pendingFile); } catch (e) { logSwallowed('cleanup.ts', e); }
  // 3. 清理导出文件（除非 keepOutput）
  if (!keepOutput) {
    const outputFile = join('data', 'output', `${taskId}.json`);
    try { await unlink(outputFile); } catch (e) { logSwallowed('cleanup.ts', e); }
  }
}

/**
 * 清理任务的所有文件（包括导出文件），用于延迟删除到期时。
 * @param taskId 任务 ID。
 */
export async function cleanupAllTaskFiles(taskId: string): Promise<void> {
  await cleanupTaskFiles(taskId, false);
  // zip 任务：清单与每文件模板/骨架目录一并删除
  try { await rm(join('data', 'tasks', taskId), { recursive: true, force: true }); } catch (e) { logSwallowed('cleanup.ts', e); }
  try { await unlink(join('data', 'tasks', `${taskId}.manifest.json`)); } catch (e) { logSwallowed('cleanup.ts', e); }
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
