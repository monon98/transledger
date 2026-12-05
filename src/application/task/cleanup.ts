import { rmSync, existsSync } from 'node:fs';

export function cleanupTaskFiles(workDir: string, keepOutput: boolean): void {
  const targets = ['queue', 'checkpoint', 'intermediate'];
  for (const t of targets) {
    const p = `${workDir}/${t}`;
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  }
  if (!keepOutput) {
    // leave output; caller handles export
  }
}

export function canDeleteTask(hasExported: boolean): { ok: boolean; reason?: string } {
  if (!hasExported) return { ok: false, reason: 'translated file not exported' };
  return { ok: true };
}
