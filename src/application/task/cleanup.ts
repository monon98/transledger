/**
 * 应用层：任务文件清理与删除条件检查。
 */

import { rmSync, existsSync } from 'node:fs';

/**
 * 清理任务工作目录下的临时子目录（queue/checkpoint/intermediate）。
 * @param workDir 任务工作目录。
 * @param keepOutput 是否保留输出（当前实现不删除 output）。
 */
export function cleanupTaskFiles(workDir: string, keepOutput: boolean): void {
  const targets = ['queue', 'checkpoint', 'intermediate'];
  for (const t of targets) {
    const p = `${workDir}/${t}`;
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  }
  if (!keepOutput) {
    // 输出由调用方处理导出
  }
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
