/**
 * 术语后台翻译任务管理：任务快照/落库/广播/清理、重启中断收口、查询与取消。
 * 由 glossary-routes 创建并注入翻译路由与路由层审计函数。
 */

import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { randomUUID } from 'node:crypto';
import { upsertGlossaryTranslateJob, getGlossaryTranslateJob, markGlossaryTranslateJobCancelRequested, failInterruptedGlossaryTranslateJobs, pruneGlossaryTranslateJobs, type GlossaryTranslateJobRow } from '../../../../infrastructure/storage/repositories/glossary-jobs.js';
import { childLogger, logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { errMsg } from './glossary-change-helpers.js';

const log = childLogger('daemon');

export type TranslateJobSnapshot = {
  id: string;
  scope: string;
  total: number;
  processed: number;
  okCount: number;
  failCount: number;
  reset: number;
  skippedManual: number;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt: number;
  finishedAt?: number;
  currentTerm?: string;
  error?: string;
  failures: Array<{ term: string; scope: string; error: string }>;
};

export type GlossaryAuditFn = (action: string, term: string, taskId: string, meta: Record<string, unknown>, actor?: 'user' | 'system', result?: string) => void;

export interface GlossaryTranslateJobManagerDeps {
  storage: Storage;
  broadcast: (msg: unknown) => void;
  audit: GlossaryAuditFn;
}

export function createGlossaryTranslateJobManager({ storage, broadcast, audit }: GlossaryTranslateJobManagerDeps) {
  const translateJobs = new Map<string, TranslateJobSnapshot>();
  const activeTranslateJobByScope = new Map<string, string>();
  const activeTranslateAllJobByScope = new Map<string, string>();
  const cancelRequestedJobs = new Set<string>();
  // 服务重启/路由重建后，遗留的 running 任务不应永远停在运行中。
  try {
    const interrupted = failInterruptedGlossaryTranslateJobs(storage.db, Date.now());
    if (interrupted > 0) log.warn({ interrupted }, 'marked interrupted glossary translate jobs as failed');
  } catch (e) { logSwallowed('glossary-translate-jobs.ts', e); }

  const parseFailures = (raw: unknown): Array<{ term: string; scope: string; error: string }> => {
    try {
      const parsed: unknown = JSON.parse(String(raw ?? '[]'));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((x): x is { term: unknown; scope: unknown; error: unknown } => !!x && typeof x === 'object').map((x) => ({ term: String(x.term ?? ''), scope: String(x.scope ?? 'global'), error: String(x.error ?? '') }));
    } catch { return []; }
  };
  const jobFromRow = (row: GlossaryTranslateJobRow): TranslateJobSnapshot => {
    const status: TranslateJobSnapshot['status'] = row.status === 'cancelled' ? 'cancelled' : row.status === 'failed' ? 'failed' : row.status === 'done' ? 'done' : 'failed';
    const job: TranslateJobSnapshot = {
      id: String(row.id), scope: String(row.scope), total: Number(row.total ?? 0), processed: Number(row.processed ?? 0),
      okCount: Number(row.ok_count ?? 0), failCount: Number(row.fail_count ?? 0), reset: Number(row.reset_count ?? 0),
      skippedManual: Number(row.skipped_manual ?? 0),
      status, startedAt: Number(row.started_at ?? 0),
      failures: parseFailures(row.failures),
    };
    if (row.finished_at != null) job.finishedAt = Number(row.finished_at);
    if (row.current_term != null) job.currentTerm = String(row.current_term);
    if (row.error != null) job.error = String(row.error);
    else if (row.status === 'running') job.error = '服务重启中断';
    return job;
  };
  const persistJob = (job: TranslateJobSnapshot): void => {
    try {
      upsertGlossaryTranslateJob(storage.db, {
        id: job.id, scope: job.scope, status: job.status, total: job.total, processed: job.processed,
        ok_count: job.okCount, fail_count: job.failCount, reset_count: job.reset,
        skipped_manual: job.skippedManual,
        started_at: job.startedAt, finished_at: job.finishedAt ?? null, current_term: job.currentTerm ?? null,
        error: job.error ?? null, failures: JSON.stringify(job.failures), cancel_requested: (job.status === 'cancelled' || cancelRequestedJobs.has(job.id)) ? 1 : 0, updated_at: Date.now(),
      });
    } catch (e) { logSwallowed('glossary-translate-jobs.ts', e); }
  };
  const broadcastJob = (job: TranslateJobSnapshot): void => {
    try { broadcast({ type: 'glossary-translate-job', job: { ...job, failures: job.failures.slice(0, 20) } }); } catch (e) { logSwallowed('glossary-translate-jobs.ts', e); }
  };
  const pruneTranslateJobs = (): void => {
    if (translateJobs.size > 30) {
      for (const [id, j] of translateJobs) {
        if (translateJobs.size <= 30) break;
        if (j.status !== 'running') { translateJobs.delete(id); cancelRequestedJobs.delete(id); }
      }
    }
    try { pruneGlossaryTranslateJobs(storage.db, 30); } catch (e) { logSwallowed('glossary-translate-jobs.ts', e); }
  };

  const runningBatchForScope = (scope: string): string => {
    for (const job of translateJobs.values()) {
      if (job.status !== 'running') continue;
      if (job.scope === scope || job.scope === 'all') return job.id;
    }
    return '';
  };

  /** 创建术语异步翻译任务：立即返回快照，后台执行 run 并持续落库/广播进度，结束统一收口与审计。 */
  const startTranslateJob = (opts: {
    idPrefix: string;
    scope: string;
    total: number;
    activeMap: Map<string, string>;
    auditAction: string;
    auditTerm: string;
    auditTaskId: string;
    auditActor: 'user' | 'system';
    auditExtra?: Record<string, unknown>;
    jobLabel: string;
    run: (job: TranslateJobSnapshot) => Promise<void>;
  }): TranslateJobSnapshot => {
    const job: TranslateJobSnapshot = {
      id: `${opts.idPrefix}-${Date.now()}-${randomUUID().slice(0, 8)}`,
      scope: opts.scope,
      total: opts.total,
      processed: 0,
      okCount: 0,
      failCount: 0,
      reset: 0,
      skippedManual: 0,
      status: 'running',
      startedAt: Date.now(),
      failures: [],
    };
    translateJobs.set(job.id, job);
    opts.activeMap.set(opts.scope, job.id);
    persistJob(job);
    pruneTranslateJobs();
    broadcastJob(job);
    void (async () => {
      try {
        await opts.run(job);
        if (job.status === 'running') job.status = 'done';
      } catch (e) {
        job.status = 'failed';
        job.error = errMsg(e);
      } finally {
        job.finishedAt = Date.now();
        delete job.currentTerm;
        opts.activeMap.delete(opts.scope);
        cancelRequestedJobs.delete(job.id);
        persistJob(job);
        pruneTranslateJobs();
        broadcastJob(job);
        log.info({ jobId: job.id, scope: opts.scope, total: job.total, ok: job.okCount, fail: job.failCount, reset: job.reset, skippedManual: job.skippedManual, status: job.status }, `glossary ${opts.jobLabel} finished`);
        audit(opts.auditAction, opts.auditTerm, opts.auditTaskId, {
          jobId: job.id, total: job.total, okCount: job.okCount, failCount: job.failCount, reset: job.reset, skippedManual: job.skippedManual, status: job.status,
          ...(opts.auditExtra ?? {}),
        }, opts.auditActor, job.status === 'done' ? 'ok' : job.status === 'cancelled' ? 'cancelled' : 'failed');
      }
    })();
    return job;
  };

  const getJob = (jobId: string): TranslateJobSnapshot | undefined => {
    let job = translateJobs.get(jobId);
    if (!job) {
      try {
        const row = getGlossaryTranslateJob(storage.db, jobId);
        if (row) { job = jobFromRow(row); translateJobs.set(job.id, job); }
      } catch (e) { logSwallowed('glossary-translate-jobs.ts', e); }
    }
    return job;
  };

  const cancelJob = (jobId: string) => {
    const job = translateJobs.get(jobId);
    if (!job) {
      try {
        const row = getGlossaryTranslateJob(storage.db, jobId);
        if (!row) return { ok: false, error: 'job not found' };
        if (row.status === 'running') {
          // 内存中不存在但库中仍为 running：说明是上次进程遗留的僵尸任务，直接收口为已取消。
          const now = Date.now();
          upsertGlossaryTranslateJob(storage.db, { ...row, status: 'cancelled', error: '服务重启中断', finished_at: now, current_term: null, cancel_requested: 1, updated_at: now });
          return { ok: true, job: { ...jobFromRow({ ...row, status: 'cancelled', error: '服务重启中断', finished_at: now, current_term: null, cancel_requested: 1, updated_at: now }), failures: parseFailures(row.failures).slice(0, 20) }, alreadyFinished: true };
        }
        return { ok: true, job: { ...jobFromRow(row), failures: parseFailures(row.failures).slice(0, 20) }, alreadyFinished: true };
      } catch (e) { return { ok: false, error: errMsg(e) }; }
    }
    if (job.status !== 'running') {
      return { ok: true, job: { ...job, failures: job.failures.slice(0, 20) }, alreadyFinished: true };
    }
    cancelRequestedJobs.add(jobId);
    try { markGlossaryTranslateJobCancelRequested(storage.db, jobId, Date.now()); } catch (e) { logSwallowed('glossary-translate-jobs.ts', e); }
    return { ok: true, job: { ...job, failures: job.failures.slice(0, 20) } };
  };

  return {
    translateJobs, activeTranslateJobByScope, activeTranslateAllJobByScope, cancelRequestedJobs,
    runningBatchForScope, startTranslateJob, persistJob, broadcastJob, getJob, cancelJob,
  };
}

export type GlossaryTranslateJobManager = ReturnType<typeof createGlossaryTranslateJobManager>;
