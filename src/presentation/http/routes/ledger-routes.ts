/**
 * 守护进程路由（词条管理域）：ledger 批量重译、单条重译/手动翻译、候选译文与应用译文。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { markLedgerRetranslate, clearLedgerRetranslate, markLedgerTranslated, keepOriginalLedgerEntry, applyLedgerTranslation, getLedgerSource, getLedgerState, listLedgerByTask, listLedgerRecent, listLedgerPage, countLedgerByTask } from '../../../infrastructure/storage/repositories/ledger.js';
import { deleteQueueEntry } from '../../../infrastructure/storage/repositories/queue.js';
import { insertEntryVersion, hasEntryVersions, clearSelectedByIdx } from '../../../infrastructure/storage/repositories/versions.js';
import { listEnabledNodeIds } from '../../../infrastructure/storage/repositories/nodes.js';
import { buildNodeAdapterMap } from '../../../infrastructure/nodes/factory.js';
import { ENTRY_STATES } from '../../../domain/translation/api-schemas.js';
import { validateAllEntries } from '../../../application/quality/validate-all.js';
import { childLogger } from '../../../infrastructure/logging/logger.js';
import { randomUUID } from 'node:crypto';

const log = childLogger('daemon');

export interface LedgerRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast?: (msg: unknown) => void;
}

export function registerLedgerRoutes({ app, storage, broadcast }: LedgerRouteDeps): void {
  app.post('/ledger/batch-retranslate', { schema: { body: { type: 'object', required: ['entries'], properties: { entries: { type: 'array', items: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, idx: { type: 'number' } } } } } } } }, async (req) => {
    const body = (req.body ?? null) as { entries?: unknown } | null;
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    let affected = 0;
    try {
      const db = storage.db;
      for (const e of entries) {
        const taskId = e?.taskId !== undefined ? String(e.taskId) : '';
        const idx = Number(e?.idx);
        if (!taskId || !Number.isFinite(idx)) continue;
        affected += markLedgerRetranslate(db, taskId, idx);
      }
      return { ok: true, affected };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/batch-keep-original', { schema: { body: { type: 'object', required: ['entries'], properties: { entries: { type: 'array', items: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, idx: { type: 'number' } } } } } } } }, async (req) => {
    const body = (req.body ?? null) as { entries?: unknown } | null;
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    let affected = 0;
    try {
      const db = storage.db;
      for (const e of entries) {
        const taskId = e?.taskId !== undefined ? String(e.taskId) : (e?.task_id !== undefined ? String(e.task_id) : '');
        const idx = Number(e?.idx);
        if (!taskId || !Number.isFinite(idx)) continue;
        const row = getLedgerSource(db, taskId, idx);
        if (!row) continue;
        const priorRow = getLedgerState(db, taskId, idx);
        const priorTarget = priorRow?.target != null ? String(priorRow.target) : '';
        const hasHistory = hasEntryVersions(db, taskId, idx);
        keepOriginalLedgerEntry(db, taskId, idx);
        try { deleteQueueEntry(db, taskId, idx); } catch {}
        // 版本留痕：不再删版本行，仅取消选中；无版本行但有真实旧译文时留痕为未选中历史版本
        try { clearSelectedByIdx(db, taskId, idx); } catch {}
        if (!hasHistory && priorTarget && priorTarget !== String(row.source ?? '')) {
          try { insertEntryVersion(db, { taskId, idx, target: priorTarget, nodeId: priorRow?.channel ? String(priorRow.channel) : 'manual', selected: 0, createdAt: Date.now() - 1000 }); } catch {}
        }
        affected++;
      }
      return { ok: true, affected };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/batch-translated', { schema: { body: { type: 'object', required: ['entries'], properties: { entries: { type: 'array', items: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, idx: { type: 'number' } } } } } } } }, async (req) => {
    const body = (req.body ?? null) as { entries?: unknown } | null;
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    let affected = 0;
    try {
      const db = storage.db;
      for (const e of entries) {
        const taskId = e?.taskId !== undefined ? String(e.taskId) : (e?.task_id !== undefined ? String(e.task_id) : '');
        const idx = Number(e?.idx);
        if (!taskId || !Number.isFinite(idx)) continue;
        // 与逐行「置为翻译完成」同语义：仅需重译条目生效（空译文降未翻译），并清失败原因与队列行
        affected += markLedgerTranslated(db, taskId, idx);
      }
      return { ok: true, affected };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  // 全量校验为长时同步密集工作：进程内单飞执行（并发两个大任务校验会叠加阻塞事件循环），第二个请求直接拒绝；
  // async=true 时改为后台任务：立即返回 jobId，前端轮询 GET /ledger/validate-all/:jobId 获取进度与结果（默认同步路径保持旧调用方兼容）
  interface ValidateJob { id: string; taskId: string; status: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: number; finishedAt: number; processed: number; total: number; summary: Record<string, unknown> | null; error?: string; cancelled?: boolean }
  const validateJobs = new Map<string, ValidateJob>();
  let runningValidateJob: ValidateJob | null = null;
  const pruneValidateJobs = (): void => { const finished = [...validateJobs.values()].filter((j) => j.status !== 'running').sort((a, b) => a.startedAt - b.startedAt); while (finished.length > 20) { const j = finished.shift(); if (j) validateJobs.delete(j.id); } };
  const validateSummaryPayload = (s: Awaited<ReturnType<typeof validateAllEntries>>): Record<string, unknown> => ({ ok: true, taskId: s.taskId, total: s.total, checked: s.checked, passed: s.passed, needsRetranslate: s.needsRetranslate, byReason: s.byReason, byCheck: s.byCheck, byDisposition: s.byDisposition, releasedKept: s.releasedKept, releasedGate: s.releasedGate, releasedNoTranslation: s.releasedNoTranslation, releasedToNoTranslation: s.releasedToNoTranslation, restoredNeeds: s.restoredNeeds, resetUntranslated: s.resetUntranslated, skipped: s.skipped });
  const runValidateJob = (job: ValidateJob): void => {
    void (async () => {
      try {
        const summary = await validateAllEntries({ db: storage.db, taskId: job.taskId, log, shouldAbort: () => { if (job.cancelled) throw new Error('validate cancelled'); }, onProgress: (done, total) => { job.processed = done; job.total = total; } });
        job.status = 'done'; job.summary = validateSummaryPayload(summary); job.processed = summary.total;
      } catch (e) { job.status = job.cancelled ? 'cancelled' : 'failed'; job.error = e instanceof Error ? e.message : String(e); }
      finally {
        job.finishedAt = Date.now(); if (runningValidateJob === job) runningValidateJob = null; pruneValidateJobs();
        try { broadcast?.({ type: 'validate-done', jobId: job.id, taskId: job.taskId, status: job.status, processed: job.processed, total: job.total, ...(job.summary ? { summary: job.summary } : {}), ...(job.error ? { error: job.error } : {}) }); } catch {}
      }
    })();
  };
  const jobView = (j: ValidateJob) => {
    const elapsedMs = Math.max(0, (j.finishedAt || Date.now()) - j.startedAt);
    const etaMs = j.status === 'running' && j.processed > 0 && j.total > j.processed ? Math.round((elapsedMs / j.processed) * (j.total - j.processed)) : null;
    return { jobId: j.id, taskId: j.taskId, status: j.status, processed: j.processed, total: j.total, startedAt: j.startedAt, finishedAt: j.finishedAt || undefined, elapsedMs, etaMs, summary: j.summary, error: j.error };
  };
  app.get('/ledger/validate-all/current', async () => {
    const j = runningValidateJob ?? [...validateJobs.values()].sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
    return j ? jobView(j) : { status: 'idle' };
  });
  app.get('/ledger/validate-all/:jobId', async (req: import('fastify').FastifyRequest<{ Params: { jobId: string } }>) => {
    const j = validateJobs.get(String(req.params?.jobId ?? ''));
    if (!j) return { error: 'job not found' };
    return jobView(j);
  });
  app.post('/ledger/validate-all/:jobId/cancel', async (req: import('fastify').FastifyRequest<{ Params: { jobId: string } }>) => {
    const j = validateJobs.get(String(req.params?.jobId ?? ''));
    if (!j) return { error: 'job not found' };
    if (j.status !== 'running') return { ok: false, error: 'already finished', status: j.status };
    j.cancelled = true;
    return { ok: true, jobId: j.id, status: j.status };
  });
  app.post('/ledger/validate-all', { schema: { body: { type: 'object', required: ['taskId'], properties: { taskId: { type: 'string' }, async: { type: 'boolean' } }, additionalProperties: false } } }, async (req: import('fastify').FastifyRequest<{ Body: { taskId?: unknown; async?: unknown } }>, reply: import('fastify').FastifyReply) => {
    const body = (req.body ?? null) as { taskId?: unknown; async?: unknown } | null;
    const taskId = body?.taskId !== undefined ? String(body.taskId) : '';
    if (!taskId) return { error: 'taskId required' };
    if (runningValidateJob) return { error: '全量校验正在运行，请等待完成后再试', jobId: runningValidateJob.id, status: 'running' };
    const wantAsync = body?.async === true;
    const job: ValidateJob = { id: randomUUID(), taskId, status: 'running', startedAt: Date.now(), finishedAt: 0, processed: 0, total: 0, summary: null };
    runningValidateJob = job;
    if (wantAsync) {
      validateJobs.set(job.id, job);
      try { job.total = countLedgerByTask(storage.db, taskId); } catch {}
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

  // 未分页整表拉取护栏：超阈值任务拒绝整表回传（曾单次同步阻塞事件循环约 2.3s 并触发长 GC 停滞），调用方改走 paged=1
  const LEDGER_LEGACY_MAX_ROWS = 50000;
  app.get('/ledger', { schema: { querystring: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, paged: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' }, status: { type: 'string' }, sourceKeyword: { type: 'string' }, targetKeyword: { type: 'string' }, regex: { type: 'string' } } } } }, async (req: import('fastify').FastifyRequest<{ Querystring: { taskId?: string; task_id?: string; paged?: string; page?: string; pageSize?: string; status?: string; sourceKeyword?: string; targetKeyword?: string; regex?: string } }>, reply: import('fastify').FastifyReply) => {
    const taskId = req.query?.taskId ?? req.query?.task_id;
    try {
      if (req.query?.paged === '1' && taskId) {
        const pageSize = Math.min(200, Math.max(1, Number(req.query?.pageSize ?? 50) || 50));
        const page = Math.max(1, Number(req.query?.page ?? 1) || 1);
        const useRegex = req.query?.regex === '1' || req.query?.regex === 'true';
        let sourceRegex: RegExp | undefined;
        let targetRegex: RegExp | undefined;
        try {
          if (useRegex && req.query?.sourceKeyword) sourceRegex = new RegExp(req.query.sourceKeyword);
          if (useRegex && req.query?.targetKeyword) targetRegex = new RegExp(req.query.targetKeyword);
        } catch (e) {
          return reply.code(400).send({ error: 'invalid regex: ' + (e instanceof Error ? e.message : String(e)) });
        }
        const result = listLedgerPage(storage.db, {
          taskId,
          status: req.query?.status,
          sourceKeyword: req.query?.sourceKeyword,
          targetKeyword: req.query?.targetKeyword,
          sourceRegex,
          targetRegex,
          offset: (page - 1) * pageSize,
          limit: pageSize,
        });
        return { rows: result.rows, total: result.total, page, pageSize, counts: result.counts };
      }
      if (taskId) {
        const total = countLedgerByTask(storage.db, taskId);
        if (total > LEDGER_LEGACY_MAX_ROWS) {
          return reply.code(400).send({ error: 'ledger too large for unpaged fetch; use paged=1', total });
        }
        return listLedgerByTask(storage.db, taskId);
      }
      return listLedgerRecent(storage.db, 500);
    } catch { return []; }
  });
  app.post('/ledger/:taskId/:idx/retranslate', { schema: { body: { type: 'object', properties: { keepOriginal: { type: 'boolean' }, retranslate: { type: 'boolean' } }, additionalProperties: false } } }, async (req) => {
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const body = (req.body ?? null) as { keepOriginal?: unknown; retranslate?: unknown } | null;
    try {
      if (body?.keepOriginal) {
        // 保持原文：target=原文、state=kept_original、state_reason=manual_keep（手动分源），删除队列行（不再送翻译节点）；版本行保留仅取消选中，无历史时留痕旧译文
        const row = getLedgerSource(storage.db, taskId, Number(idx));
        if (!row) return { error: 'entry not found' };
        const priorRow = getLedgerState(storage.db, taskId, Number(idx));
        const priorTarget = priorRow?.target != null ? String(priorRow.target) : '';
        const hasHistory = hasEntryVersions(storage.db, taskId, Number(idx));
        keepOriginalLedgerEntry(storage.db, taskId, Number(idx));
        try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch {}
        try { clearSelectedByIdx(storage.db, taskId, Number(idx)); } catch {}
        if (!hasHistory && priorTarget && priorTarget !== String(row.source ?? '')) {
          try { insertEntryVersion(storage.db, { taskId, idx: Number(idx), target: priorTarget, nodeId: priorRow?.channel ? String(priorRow.channel) : 'manual', selected: 0, createdAt: Date.now() - 1000 }); } catch {}
        }
        return { ok: true, keepOriginal: true };
      }
      if (body?.retranslate) {
        // 置为需重译：保留历史版本（仅置状态，不改译文本身）
        markLedgerRetranslate(storage.db, taskId, Number(idx));
      } else {
        clearLedgerRetranslate(storage.db, taskId, Number(idx));
      }
      return { ok: true };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/:taskId/:idx/translate-candidates', { schema: { params: { type: 'object', required: ['taskId', 'idx'], properties: { taskId: { type: 'string' }, idx: { type: 'string' } } } } }, async (req) => {
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const row = getLedgerSource(storage.db, taskId, Number(idx));
    if (!row) return { error: 'entry not found' };
    const adapters = buildNodeAdapterMap(['google-free', 'google-internal', 'mymemory', 'bing', 'alibaba', 'lara', 'lingvanex', 'bilibili']);
    let enabledIds: string[] = [];
    try { enabledIds = listEnabledNodeIds(storage.db); } catch {}
    const ordered = enabledIds.filter((id) => adapters.has(id));
    const idsToTry = ordered.length ? ordered : [...adapters.keys()];
    const candidates: { nodeId: string; text: string }[] = [];
    const missingNodes: string[] = [];
    for (const nid of idsToTry) {
      const node = adapters.get(nid);
      if (!node) { missingNodes.push(nid); continue; }
      try {
        const tr = await node.translate({ text: String(row.source ?? ''), targetLang: 'zh-CN' });
        const ok = tr.ok !== false;
        const text = tr.text;
        if (ok && text && String(text).trim()) candidates.push({ nodeId: nid, text: String(text).trim() });
        else missingNodes.push(nid);
      } catch { missingNodes.push(nid); }
    }
    return { ok: true, source: row.source, candidates, missingNodes };
  });

  app.post('/ledger/:taskId/:idx/apply-translation', { schema: { body: { type: 'object', required: ['text'], properties: { text: { type: 'string' }, nodeId: { type: 'string' } } } } }, async (req) => {
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const body = (req.body ?? null) as { text?: unknown; nodeId?: unknown } | null;
    const text = body?.text !== undefined ? String(body.text) : '';
    const nodeId = body?.nodeId ? String(body.nodeId) : null;
    try {
      const row = getLedgerSource(storage.db, taskId, Number(idx));
      if (!row) return { error: 'entry not found' };
      if (!text.trim()) return { error: 'text required' };
      const isOriginal = text === String(row.source ?? '');
      // 判断是否为重译（有历史版本或前置 state 为 needs_retranslate/retranslated）
      const priorRow = getLedgerState(storage.db, taskId, Number(idx));
      const priorState = priorRow?.state != null ? String(priorRow.state) : '';
      const isRetranslation = priorState === 'needs_retranslate' || priorState === 'retranslated';
      const hasHistory = hasEntryVersions(storage.db, taskId, Number(idx));
      const priorTarget = priorRow?.target != null ? String(priorRow.target) : '';
      const priorIsRealTranslation = !!priorTarget && priorTarget !== text && priorTarget !== String(row.source ?? '');

      if (isOriginal) {
        applyLedgerTranslation(storage.db, taskId, Number(idx), String(row.source ?? ''), nodeId ?? 'manual', 'kept_original', 'manual_keep');
        try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch {}
        // 版本留痕：保留历史版本仅取消选中；无版本行但有真实旧译文时先留痕为未选中版本（不再删版本行）
        try { clearSelectedByIdx(storage.db, taskId, Number(idx)); } catch {}
        if (!hasHistory && priorIsRealTranslation) {
          try { insertEntryVersion(storage.db, { taskId, idx: Number(idx), target: priorTarget, nodeId: priorRow?.channel ? String(priorRow.channel) : 'manual', selected: 0, createdAt: Date.now() - 1000 }); } catch {}
        }
      } else {
        applyLedgerTranslation(storage.db, taskId, Number(idx), text, nodeId ?? 'manual', (isRetranslation || hasHistory) ? 'retranslated' : 'translated', null);
        try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch {}
        // 保留历史版本：仅取消旧选中，新版本插入时 selected=1
        try { clearSelectedByIdx(storage.db, taskId, Number(idx)); } catch {}
        // 无版本行但手工改译前已有真实旧译文：先把旧译文留痕为未选中历史版本，版本列表才能看到改译前后两版
        if (!hasHistory && priorIsRealTranslation) {
          try { insertEntryVersion(storage.db, { taskId, idx: Number(idx), target: priorTarget, nodeId: priorRow?.channel ? String(priorRow.channel) : 'manual', selected: 0, createdAt: Date.now() - 1000 }); } catch {}
        }
        // 写入新版本
        try { insertEntryVersion(storage.db, { taskId, idx: Number(idx), target: text, nodeId: nodeId ?? 'manual', selected: 1, createdAt: Date.now() }); } catch {}
      }
      return { ok: true };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });
}
