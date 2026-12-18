import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedGet, cachedAll } from '../statement-cache.js';

export type GlossaryTranslateJobStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface GlossaryTranslateJobRow {
  id: string;
  scope: string;
  status: GlossaryTranslateJobStatus;
  total: number;
  processed: number;
  ok_count: number;
  fail_count: number;
  reset_count: number;
  skipped_manual: number;
  started_at: number;
  finished_at?: number | null;
  current_term?: string | null;
  error?: string | null;
  failures: string;
  cancel_requested: number;
  updated_at: number;
}

export function upsertGlossaryTranslateJob(db: DatabaseSync, job: GlossaryTranslateJobRow): void {
  cachedPrepare(db, `INSERT INTO glossary_translate_jobs
    (id, scope, status, total, processed, ok_count, fail_count, reset_count, skipped_manual, started_at, finished_at, current_term, error, failures, cancel_requested, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      scope=excluded.scope, status=excluded.status, total=excluded.total, processed=excluded.processed,
      ok_count=excluded.ok_count, fail_count=excluded.fail_count, reset_count=excluded.reset_count,
      skipped_manual=excluded.skipped_manual,
      started_at=excluded.started_at, finished_at=excluded.finished_at, current_term=excluded.current_term,
      error=excluded.error, failures=excluded.failures, cancel_requested=excluded.cancel_requested,
      updated_at=excluded.updated_at`)
    .run(job.id, job.scope, job.status, job.total, job.processed, job.ok_count, job.fail_count, job.reset_count, job.skipped_manual, job.started_at, job.finished_at ?? null, job.current_term ?? null, job.error ?? null, job.failures, job.cancel_requested, job.updated_at);
}

export function getGlossaryTranslateJob(db: DatabaseSync, id: string): GlossaryTranslateJobRow | undefined {
  return cachedGet<GlossaryTranslateJobRow>(db, 'SELECT * FROM glossary_translate_jobs WHERE id=?', id);
}

export function listRecentGlossaryTranslateJobs(db: DatabaseSync, limit = 30): GlossaryTranslateJobRow[] {
  return cachedAll<GlossaryTranslateJobRow>(db, 'SELECT * FROM glossary_translate_jobs ORDER BY started_at DESC LIMIT ?', limit);
}

export function markGlossaryTranslateJobCancelRequested(db: DatabaseSync, id: string, now: number): number {
  const info = cachedPrepare(db, "UPDATE glossary_translate_jobs SET cancel_requested=1, updated_at=? WHERE id=? AND status='running'").run(now, id) as { changes?: unknown };
  return Number(info?.changes ?? 0);
}

/** 服务重启时把遗留的 running 任务标记为失败，避免永远停留在运行中。 */
export function failInterruptedGlossaryTranslateJobs(db: DatabaseSync, now: number): number {
  const info = cachedPrepare(db, "UPDATE glossary_translate_jobs SET status='failed', error='服务重启中断', finished_at=?, current_term=NULL, updated_at=? WHERE status='running'").run(now, now) as { changes?: unknown };
  return Number(info?.changes ?? 0);
}

/** 仅保留最近 keep 条已结束任务，running 任务不清理。 */
export function pruneGlossaryTranslateJobs(db: DatabaseSync, keep = 30): number {
  const info = cachedPrepare(db, `DELETE FROM glossary_translate_jobs WHERE status<>'running' AND id NOT IN (
    SELECT id FROM glossary_translate_jobs ORDER BY started_at DESC LIMIT ?
  )`).run(Math.max(1, Math.floor(keep))) as { changes?: unknown };
  return Number(info?.changes ?? 0);
}
