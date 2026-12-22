/**
 * 翻译运行完成后的收尾：生成最终产物、写入产物台账、清理临时文件并落任务终态。
 * 从 run-translation.ts 抽出，保持原执行顺序与日志字段不变。
 */

import type { Logger } from 'pino';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { LedgerRowSchema, TaskRowSchema } from '../../../domain/translation/api-schemas.js';
import { renderJsonSkeletonText } from '../../format/zip.js';
import { writeSourceSortedExportJson } from '../../format/export-json.js';
import { iterateLedgerExportRowsSorted } from '../../../infrastructure/storage/repositories/ledger.js';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';
import { setTaskStatusFrom } from '../../../infrastructure/storage/repositories/tasks.js';
import { nodeTimingSnapshot } from './run-node-timing.js';

export interface FinalizeTranslationRunDeps {
  storage: Storage;
  log: Logger;
  broadcast: (msg: unknown) => void;
  rowCount: (v: unknown) => number;
  getRetentionDays: (storage: Storage, key: string, def: number) => number;
  id: string;
  targetLang: string;
  runStartedAt: number;
  claimMsTotal: number;
}

export async function finalizeTranslationRun(deps: FinalizeTranslationRunDeps): Promise<void> {
  const { storage, log, broadcast, rowCount, getRetentionDays, id, targetLang, runStartedAt, claimMsTotal } = deps;
  // 完成后生成最终输出文件
  try {
    const fsPromises = await import('node:fs/promises');
    await fsPromises.mkdir('data/output', { recursive: true });
    let skeletonText: string | null = null;
    try {
      const man = JSON.parse(await fsPromises.readFile(`data/tasks/${id}/manifest.json`, 'utf-8')) as { format?: unknown; files?: Array<{ kind?: unknown; skeletonFile?: unknown }> };
      const rec = man.format === 'json' && Array.isArray(man.files) ? man.files[0] : undefined;
      if (rec && (rec.kind === 'json-array' || rec.kind === 'json-map') && typeof rec.skeletonFile === 'string') {
        const rows = LedgerRowSchema.partial().array().parse(storage.db.prepare('SELECT idx, source, target, state FROM ledger WHERE task_id=? ORDER BY idx').all(id));
        const skel = await fsPromises.readFile(`data/tasks/${id}/${rec.skeletonFile.split(/[\\/]/).pop()}`, 'utf-8');
        const tmap = new Map<number, string>();
        for (const r of rows) { if (r.target && r.state !== 'untranslated' && r.state !== 'failed') tmap.set(Number(r.idx ?? 0), String(r.target)); }
        skeletonText = renderJsonSkeletonText(rec.kind, skel, tmap);
      }
    } catch (e) { logSwallowed('run-finalize.ts', e); }
    if (skeletonText !== null) {
      // 骨架保形：整串分片写盘并让出事件循环（按字节切片避免代理对切断乱码）
      const fh = await fsPromises.open(`data/output/${id}.json`, 'w');
      try {
        const buf = Buffer.from(skeletonText, 'utf-8');
        const CHUNK = 1024 * 1024;
        for (let off = 0; off < buf.length; off += CHUNK) {
          await fh.write(buf.subarray(off, off + CHUNK));
          if (off + CHUNK < buf.length) await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } finally { await fh.close(); }
    } else {
      // 映射导出流式写盘：SQL 按 source 字典序迭代，避免全量行/映射/整串三重内存尖峰
      await writeSourceSortedExportJson(`data/output/${id}.json`, iterateLedgerExportRowsSorted(storage.db, id), (r) => {
        if (!r.source || !r.target || r.state === 'untranslated' || r.state === 'failed') return null;
        return String(r.target);
      });
    }
    try {
      const stat = await fsPromises.stat(`data/output/${id}.json`);
      const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
      const now = Date.now();
      const taskRow = TaskRowSchema.partial().nullable().parse(storage.db.prepare('SELECT name, display_name FROM tasks WHERE id=?').get(id) ?? null);
      storage.db.prepare('INSERT OR REPLACE INTO artifacts (id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(`artifact-${id}`, id, String(taskRow?.name ?? taskRow?.display_name ?? id), `${id}.json`, `data/output/${id}.json`, 'final', targetLang, stat.size, `${id}.json`, now, now + retentionDays * 86400000, null);
    } catch (e) { logSwallowed('run-finalize.ts', e); }
  } catch (e) { logSwallowed('run-finalize.ts', e); }
  // 完成后清理进程临时文件
  try {
    const { cleanupTaskFiles } = await import('../../task/cleanup.js');
    await cleanupTaskFiles(id, true); // 保留导出文件，仅清理 pending entries 临时文件
  } catch (e) { logSwallowed('run-finalize.ts', e); }
  const failedCnt = (rowCount((storage.db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND state='failed'").get(id) as { c?: unknown } | undefined)?.c));
  if (failedCnt > 0) {
    setTaskStatusFrom(storage.db, id, 'failed', Date.now(), ['running']);
    const snap = nodeTimingSnapshot(id);
    log.warn({ taskId: id, failed: failedCnt, durationMs: Date.now() - runStartedAt, claimMs: claimMsTotal, nodeStats: snap }, 'task run finished with failed entries');
    broadcast({ type: 'task-failed', id, error: `${failedCnt} entries failed` });
  } else {
    setTaskStatusFrom(storage.db, id, 'done', Date.now(), ['running']);
    const snap = nodeTimingSnapshot(id);
    const durMs = Date.now() - runStartedAt;
    const translateMs = snap.reduce((s, n) => s + n.totalMs, 0);
    log.info({ taskId: id, durationMs: durMs, claimMs: claimMsTotal, translateMs, otherMs: Math.max(0, durMs - claimMsTotal - translateMs), nodeStats: snap }, 'task run done');
    broadcast({ type: 'task-done', id });
  }
}
