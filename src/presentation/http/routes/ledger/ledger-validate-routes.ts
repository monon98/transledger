/**
 * 守护进程路由（账本域·全量校验）：单飞校验任务、异步 job 进度/结果查询与取消、同步校验入口。
 * 由 ledger-routes.ts 装配入口调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { countLedgerByTask } from '../../../../infrastructure/storage/repositories/ledger.js';
import { validateAllEntries } from '../../../../application/quality/validate-all.js';
import { childLogger, logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { pathParamsSchema } from '../../schemas/common.js';

const log = childLogger('daemon');

export interface LedgerValidateRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast?: (msg: unknown) => void;
}

export function registerLedgerValidateRoutes({ app, storage, broadcast }: LedgerValidateRouteDeps): void {
  // 全量校验为长时同步密集工作：进程内单飞执行（并发两个大任务校验会叠加阻塞事件循环），第二个请求直接拒绝；
  // async=true 时改为后台任务：立即返回 jobId，前端轮询 GET /ledger/validate-all/:jobId 获取进度与结果（默认同步路径保持旧调用方兼容）
  interface ValidateJob { id: string; taskId: string; status: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: number; finishedAt: number; processed: number; total: number; summary: Record<string, unknown> | null; error?: string; cancelled?: boolean }
  const validateJobs = new Map<string, ValidateJob>();
  let runningValidateJob: ValidateJob | null = null;
  const pruneValidateJobs = (): void => { const finished = [...validateJobs.values()].filter((j) => j.status !== 'running').sort((a, b) => a.startedAt - b.startedAt); while (finished.length > 20) { const j = finished.shift(); if (j) validateJobs.delete(j.id); } };
  const validateSummaryPayload = (s: Awaited<ReturnType<typeof validateAllEntries>>): Record<string, unknown> => ({ ok: true, taskId: s.taskId, total: s.total, checked: s.checked, passed: s.passed, needsRetranslate: s.needsRetranslate, existingNeedsRetranslate: s.existingNeedsRetranslate, releasedZeroCandidate: s.releasedZeroCandidate, currentNeedsRetranslate: s.currentNeedsRetranslate, pendingSelection: s.pendingSelection, untranslatedRemaining: s.untranslatedRemaining, byReason: s.byReason, byCheck: s.byCheck, byDisposition: s.byDisposition, releasedKept: s.releasedKept, releasedNoTranslation: s.releasedNoTranslation, releasedToNoTranslation: s.releasedToNoTranslation, restoredNeeds: s.restoredNeeds, resetUntranslated: s.resetUntranslated, skipped: s.skipped });
  const runValidateJob = (job: ValidateJob): void => {
    void (async () => {
      try {
        const summary = await validateAllEntries({ db: storage.db, taskId: job.taskId, log, shouldAbort: () => { if (job.cancelled) throw new Error('validate cancelled'); }, onProgress: (done, total) => { job.processed = done; job.total = total; } });
        job.status = 'done'; job.summary = validateSummaryPayload(summary); job.processed = summary.total;
      } catch (e) { job.status = job.cancelled ? 'cancelled' : 'failed'; job.error = e instanceof Error ? e.message : String(e); }
      finally {
        job.finishedAt = Date.now(); if (runningValidateJob === job) runningValidateJob = null; pruneValidateJobs();
        try { broadcast?.({ type: 'validate-done', jobId: job.id, taskId: job.taskId, status: job.status, processed: job.processed, total: job.total, ...(job.summary ? { summary: job.summary } : {}), ...(job.error ? { error: job.error } : {}) }); } catch (e) { logSwallowed('ledger-validate-routes.ts', e); }
      }
    })();
  };
  const jobView = (j: ValidateJob) => {
    const elapsedMs = Math.max(0, (j.finishedAt || Date.now()) - j.startedAt);
    const etaMs = j.status === 'running' && j.processed > 0 && j.total > j.processed ? Math.round((elapsedMs / j.processed) * (j.total - j.processed)) : null;
    return { jobId: j.id, taskId: j.taskId, status: j.status, processed: j.processed, total: j.total, startedAt: j.startedAt, finishedAt: j.finishedAt || undefined, elapsedMs, etaMs, summary: j.summary, error: j.error };
  };
  app.get('/ledger/validate-all/current', { schema: { tags: ['账本'], summary: '查询当前全量校验任务', description: '返回运行中或最近一次校验任务的进度与结果；空闲时返回 {status:\'idle\'}。' } }, async () => {
    const j = runningValidateJob ?? [...validateJobs.values()].sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
    return j ? jobView(j) : { status: 'idle' };
  });
  app.get('/ledger/validate-all/:jobId', { schema: { tags: ['账本'], summary: '查询全量校验任务进度', description: '返回 jobId、taskId、status、processed、total、etaMs、summary/error 等；不存在返回 {error:\'job not found\'}。', params: pathParamsSchema('jobId') } }, async (req: FastifyRequest<{ Params: { jobId: string } }>) => {
    const j = validateJobs.get(String(req.params?.jobId ?? ''));
    if (!j) return { error: 'job not found' };
    return jobView(j);
  });
  app.post('/ledger/validate-all/:jobId/cancel', { schema: { tags: ['账本'], summary: '取消全量校验任务', description: '请求取消运行中的校验任务，返回 {ok:true,jobId,status}；任务不存在/已结束返回 {error} 或 {ok:false}。', params: pathParamsSchema('jobId') } }, async (req: FastifyRequest<{ Params: { jobId: string } }>) => {
    const j = validateJobs.get(String(req.params?.jobId ?? ''));
    if (!j) return { error: 'job not found' };
    if (j.status !== 'running') return { ok: false, error: 'already finished', status: j.status };
    j.cancelled = true;
    return { ok: true, jobId: j.id, status: j.status };
  });
  app.post('/ledger/validate-all', { schema: { tags: ['账本'], summary: '全量校验（同步或异步任务）', body: { type: 'object', required: ['taskId'], properties: { taskId: { type: 'string', description: '要校验的任务 ID' }, async: { type: 'boolean', description: 'true 时立即返回 202 与 jobId，后台执行并可通过 validate-all/:jobId 轮询；默认同步等待结果' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Body: { taskId?: unknown; async?: unknown } }>, reply: FastifyReply) => {
    const body = (req.body ?? null) as { taskId?: unknown; async?: unknown } | null;
    const taskId = body?.taskId !== undefined ? String(body.taskId) : '';
    if (!taskId) return { error: 'taskId required' };
    if (runningValidateJob) return { error: '全量校验正在运行，请等待完成后再试', jobId: runningValidateJob.id, status: 'running' };
    const wantAsync = body?.async === true;
    const job: ValidateJob = { id: randomUUID(), taskId, status: 'running', startedAt: Date.now(), finishedAt: 0, processed: 0, total: 0, summary: null };
    runningValidateJob = job;
    if (wantAsync) {
      validateJobs.set(job.id, job);
      try { job.total = countLedgerByTask(storage.db, taskId); } catch (e) { logSwallowed('ledger-validate-routes.ts', e); }
      runValidateJob(job);
      return reply.code(202).send({ ok: true, jobId: job.id, taskId, status: 'running', total: job.total });
    }
    try {
      const summary = await validateAllEntries({ db: storage.db, taskId, log });
      return validateSummaryPayload(summary);
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    } finally {
      if (runningValidateJob === job) runningValidateJob = null;
    }
  });
}
