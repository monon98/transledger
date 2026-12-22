/**
 * 守护进程路由（词条管理域）：ledger 批量重译、单条重译/人工翻译、候选译文与应用译文。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { markLedgerRetranslate, clearLedgerRetranslate, markLedgerTranslated, keepOriginalLedgerEntry, applyLedgerTranslation, getLedgerSource, getLedgerState, getLedgerTargetNode, listLedgerByTask, listLedgerRecent, listLedgerPage, countLedgerByTask } from '../../../infrastructure/storage/repositories/ledger.js';
import { insertAudit } from '../../../infrastructure/storage/repositories/audit.js';
import { deleteQueueEntry } from '../../../infrastructure/storage/repositories/queue.js';
import { deleteEntryVersionsByIdx, getLatestEntryVersionInfo } from '../../../infrastructure/storage/repositories/versions.js';
import { saveEntryBackup, getEntryBackup, deleteEntryBackup } from '../../../infrastructure/storage/repositories/entry-backups.js';
import { listEnabledNodeIds } from '../../../infrastructure/storage/repositories/nodes.js';
import { getTaskTargetLang } from '../../../infrastructure/storage/repositories/tasks.js';
import { buildNodeAdapterMap } from '../../../infrastructure/nodes/factory.js';
import { ENTRY_STATES } from '../../../domain/translation/api-schemas.js';
import { DEFAULT_TARGET_LANG, normalizeTargetLang } from '../../../domain/translation/languages.js';
import { validateAllEntries } from '../../../application/quality/validate-all.js';
import { childLogger } from '../../../infrastructure/logging/logger.js';
import { randomUUID } from 'node:crypto';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';
import { isManualLedgerEntry } from '../../../domain/translation/manual-entry.js';

const log = childLogger('daemon');
const REVIEW_CANDIDATE_TIMEOUT_MS = Math.max(1000, Number(process.env.REVIEW_CANDIDATE_TIMEOUT_MS) || 20000);

export interface LedgerRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast?: (msg: unknown) => void;
  /** 可注入的节点构造器（测试用）；默认走生产工厂。 */
  buildAdapters?: typeof buildNodeAdapterMap;
}

/**
 * 人工保留原文统一口径：先备份旧译文（单条快照，独立于 entry_versions），
 * 再落 kept_original/manual_keep、删队列与全部候选版本、写审计。
 * no_translation 幂等跳过（保持原状态，不产生备份）。
 */
function keepOriginalWithBackup(
  db: Storage['db'],
  taskId: string,
  idx: number,
  source: string,
  priorRow: { state?: unknown; target?: unknown; origin?: unknown; node_id?: unknown; state_reason?: unknown; error?: unknown } | undefined,
  batch: boolean,
): { backupSaved: boolean; backupTarget: string | null; skipped: boolean; changed: boolean } {
  const priorTarget = priorRow?.target != null ? String(priorRow.target) : '';
  const priorState = String(priorRow?.state ?? '');
  if (priorState === 'no_translation') return { backupSaved: false, backupTarget: null, skipped: true, changed: false };
  if (priorState === 'kept_original'
    && priorTarget === source
    && String(priorRow?.origin ?? '') === 'manual'
    && String(priorRow?.state_reason ?? '') === 'manual_keep'
    && priorRow?.error == null) {
    return { backupSaved: false, backupTarget: null, skipped: false, changed: false };
  }
  const nodeId = priorNodeId(priorRow);
  let backupSaved = false;
  let backupTarget = '';
  let backupSource = '';
  if (priorTarget && priorTarget !== source) {
    saveEntryBackup(db, { taskId, idx, target: priorTarget, nodeId, createdAt: Date.now() });
    backupSaved = true;
    backupTarget = priorTarget;
    backupSource = 'ledger';
  } else {
    // 待选择词条的 currentTarget 是源文回退值而非译文；删除候选前备份最新候选，兑现「可找回」承诺。
    const latest = getLatestEntryVersionInfo(db, taskId, idx);
    const candidateTarget = latest?.target != null ? String(latest.target) : '';
    if (candidateTarget.trim()) {
      const candidateNode = latest?.node_id != null && String(latest.node_id).trim() ? String(latest.node_id) : 'manual';
      saveEntryBackup(db, { taskId, idx, target: candidateTarget, nodeId: candidateNode, createdAt: Date.now() });
      backupSaved = true;
      backupTarget = candidateTarget;
      backupSource = 'candidate';
    }
  }
  keepOriginalLedgerEntry(db, taskId, idx);
  try { deleteQueueEntry(db, taskId, idx); } catch (e) { logSwallowed('ledger-routes.ts', e); }
  try { deleteEntryVersionsByIdx(db, taskId, idx); } catch (e) { logSwallowed('ledger-routes.ts', e); }
  try {
    insertAudit(db, {
      id: randomUUID(),
      taskId,
      actor: 'user',
      action: 'ledger.keep-original',
      target: `${taskId}#${idx}`,
      result: 'ok',
      ts: Date.now(),
      meta: JSON.stringify({
        state: 'kept_original',
        nodeId,
        prevTarget: priorTarget ? priorTarget.slice(0, 120) : null,
        backup: backupSaved,
        backupSource: backupSource || null,
        batch,
      }),
    });
  } catch (e) { logSwallowed('ledger-routes.ts', e); }
  return { backupSaved, backupTarget: backupSaved ? backupTarget : null, skipped: false, changed: true };
}

/** 备份/审计记录实际产出翻译节点：优先 node_id，其次非 manual 的旧 origin，最后 manual。 */
function priorNodeId(row: { node_id?: unknown; origin?: unknown } | null | undefined): string {
  const fromNode = row?.node_id != null ? String(row.node_id).trim() : '';
  if (fromNode) return fromNode;
  const fromOrigin = row?.origin != null ? String(row.origin).trim() : '';
  return fromOrigin && fromOrigin !== 'manual' ? fromOrigin : 'manual';
}

/** 人工采纳前备份旧译文（不备份源文回退值/相同译文；记录实际翻译节点）。 */
function backupManualChange(
  db: Storage['db'],
  taskId: string,
  idx: number,
  priorRow: { target?: unknown; node_id?: unknown; origin?: unknown } | undefined,
  source: string,
  newTarget: string,
): boolean {
  const priorTarget = priorRow?.target != null ? String(priorRow.target) : '';
  if (!priorTarget || priorTarget === source || priorTarget === newTarget) return false;
  saveEntryBackup(db, { taskId, idx, target: priorTarget, nodeId: priorNodeId(priorRow), createdAt: Date.now() });
  return true;
}

export function registerLedgerRoutes({ app, storage, broadcast, buildAdapters = buildNodeAdapterMap }: LedgerRouteDeps): void {
  app.post('/ledger/batch-retranslate', { schema: { body: { type: 'object', required: ['entries'], properties: { entries: { type: 'array', items: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, idx: { type: 'number' } } } }, includeManual: { type: 'boolean' } } } } }, async (req) => {
    const body = (req.body ?? null) as { entries?: unknown; includeManual?: unknown } | null;
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    const includeManual = body?.includeManual === true;
    let affected = 0;
    let skippedManual = 0;
    let unchanged = 0;
    let invalid = 0;
    try {
      const db = storage.db;
      for (const e of entries) {
        const taskId = e?.taskId !== undefined ? String(e.taskId) : '';
        const idx = Number(e?.idx);
        if (!taskId || !Number.isFinite(idx)) { invalid++; continue; }
        const row = getLedgerState(db, taskId, idx);
        if (!row) { invalid++; continue; }
        if (!includeManual && isManualLedgerEntry(row)) { skippedManual++; continue; }
        const changed = markLedgerRetranslate(db, taskId, idx);
        affected += changed;
        if (changed === 0) unchanged++;
      }
      return { ok: true, affected, unchanged, skippedManual, invalid, includeManual };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/batch-keep-original', { schema: { body: { type: 'object', required: ['entries'], properties: { entries: { type: 'array', items: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, idx: { type: 'number' } } } } } } } }, async (req) => {
    const body = (req.body ?? null) as { entries?: unknown } | null;
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    let affected = 0;
    let unchanged = 0;
    let skipped = 0;
    let invalid = 0;
    let backupsSaved = 0;
    try {
      const db = storage.db;
      for (const e of entries) {
        const taskId = e?.taskId !== undefined ? String(e.taskId) : (e?.task_id !== undefined ? String(e.task_id) : '');
        const idx = Number(e?.idx);
        if (!taskId || !Number.isFinite(idx)) { invalid++; continue; }
        const row = getLedgerSource(db, taskId, idx);
        if (!row) { invalid++; continue; }
        const priorRow = getLedgerState(db, taskId, idx);
        const kept = keepOriginalWithBackup(db, taskId, idx, String(row.source ?? ''), priorRow, true);
        if (kept.skipped) skipped++;
        else if (kept.changed) affected++;
        else unchanged++;
        if (kept.backupSaved) backupsSaved++;
      }
      return { ok: true, affected, unchanged, skipped, invalid, backupsSaved };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/batch-translated', { schema: { body: { type: 'object', required: ['entries'], properties: { entries: { type: 'array', items: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, idx: { type: 'number' } } } } } } } }, async (req) => {
    const body = (req.body ?? null) as { entries?: unknown } | null;
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    let affected = 0;
    let unchanged = 0;
    let invalid = 0;
    try {
      const db = storage.db;
      for (const e of entries) {
        const taskId = e?.taskId !== undefined ? String(e.taskId) : (e?.task_id !== undefined ? String(e.task_id) : '');
        const idx = Number(e?.idx);
        if (!taskId || !Number.isFinite(idx)) { invalid++; continue; }
        if (!getLedgerState(db, taskId, idx)) { invalid++; continue; }
        // 与逐行「置为翻译完成」同语义：仅需重译条目生效（空译文降未翻译），并清失败原因与队列行
        const changed = markLedgerTranslated(db, taskId, idx);
        affected += changed;
        if (changed === 0) unchanged++;
      }
      return { ok: true, affected, unchanged, invalid };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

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
        try { broadcast?.({ type: 'validate-done', jobId: job.id, taskId: job.taskId, status: job.status, processed: job.processed, total: job.total, ...(job.summary ? { summary: job.summary } : {}), ...(job.error ? { error: job.error } : {}) }); } catch (e) { logSwallowed('ledger-routes.ts', e); }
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
      try { job.total = countLedgerByTask(storage.db, taskId); } catch (e) { logSwallowed('ledger-routes.ts', e); }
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
  app.post('/ledger/:taskId/:idx/retranslate', { schema: { body: { type: 'object', properties: { keepOriginal: { type: 'boolean' }, retranslate: { type: 'boolean' }, includeNoTranslation: { type: 'boolean' } }, additionalProperties: false } } }, async (req) => {
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const body = (req.body ?? null) as { keepOriginal?: unknown; retranslate?: unknown; includeNoTranslation?: unknown } | null;
    try {
      if (body?.keepOriginal) {
        // 保持原文：旧译文先写入 entry_backups，再落 target=原文/kept_original/manual_keep，清队列与候选版本，审计留痕
        const row = getLedgerSource(storage.db, taskId, Number(idx));
        if (!row) return { error: 'entry not found' };
        const priorRow = getLedgerState(storage.db, taskId, Number(idx));
        const kept = keepOriginalWithBackup(storage.db, taskId, Number(idx), String(row.source ?? ''), priorRow, false);
        return { ok: true, keepOriginal: true, changed: kept.changed, skipped: kept.skipped, backupSaved: kept.backupSaved, backupTarget: kept.backupTarget };
      }
      if (body?.retranslate) {
        // 置为需重译：清空 candidate 版本行，保留 current target 与独立旧译文备份（entry_backups）
        const changed = markLedgerRetranslate(storage.db, taskId, Number(idx), 'manual', { includeNoTranslation: body?.includeNoTranslation === true });
        return { ok: true, changed };
      }
      const changed = clearLedgerRetranslate(storage.db, taskId, Number(idx));
      return { ok: true, changed };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/:taskId/:idx/restore-backup', { schema: { params: { type: 'object', required: ['taskId', 'idx'], properties: { taskId: { type: 'string' }, idx: { type: 'string' } } } } }, async (req) => {
    // 找回旧译文：消耗单条备份，恢复为人工采纳译文（origin=manual），清队列与候选版本并写审计
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const n = Number(idx);
    try {
      if (!Number.isFinite(n)) return { error: 'invalid idx' };
      const row = getLedgerSource(storage.db, taskId, n);
      if (!row) return { error: 'entry not found' };
      const backup = getEntryBackup(storage.db, taskId, n);
      const target = backup?.target != null ? String(backup.target) : '';
      if (!target.trim()) return { error: 'backup not found' };
      applyLedgerTranslation(storage.db, taskId, n, target, 'manual', 'translated', null, backup?.node_id != null ? String(backup.node_id) : 'manual');
      try { deleteQueueEntry(storage.db, taskId, n); } catch (e) { logSwallowed('ledger-routes.ts', e); }
      try { deleteEntryVersionsByIdx(storage.db, taskId, n); } catch (e) { logSwallowed('ledger-routes.ts', e); }
      deleteEntryBackup(storage.db, taskId, n);
      try {
        insertAudit(storage.db, {
          id: randomUUID(),
          taskId,
          actor: 'user',
          action: 'ledger.restore-backup',
          target: `${taskId}#${n}`,
          result: 'ok',
          ts: Date.now(),
          meta: JSON.stringify({ state: 'translated', nodeId: backup?.node_id ?? 'manual', target: target.slice(0, 120), backupCreatedAt: backup?.created_at ?? null }),
        });
      } catch (e) { logSwallowed('ledger-routes.ts', e); }
      return { ok: true, target };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/:taskId/:idx/translate-candidates', { schema: { params: { type: 'object', required: ['taskId', 'idx'], properties: { taskId: { type: 'string' }, idx: { type: 'string' } } } } }, async (req) => {
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const row = getLedgerSource(storage.db, taskId, Number(idx));
    if (!row) return { error: 'entry not found' };
    const adapters = buildAdapters(['google-free', 'google-internal', 'mymemory', 'bing', 'alibaba', 'lara', 'lingvanex', 'bilibili']);
    const targetLang = normalizeTargetLang(getTaskTargetLang(storage.db, taskId)) ?? DEFAULT_TARGET_LANG;
    let enabledIds: string[] = [];
    try { enabledIds = listEnabledNodeIds(storage.db); } catch (e) { logSwallowed('ledger-routes.ts', e); }
    const ordered = enabledIds.filter((id) => adapters.has(id));
    const idsToTry = ordered.length ? ordered : [...adapters.keys()];
    // 节点并行请求并各自限时；慢节点不会拖住其余候选，前端也可取消等待后重新获取。
    const settled = await Promise.all(idsToTry.map(async (nid) => {
      const node = adapters.get(nid);
      if (!node) return { nodeId: nid, candidate: null as { nodeId: string; text: string } | null };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('candidate timeout')), REVIEW_CANDIDATE_TIMEOUT_MS);
        });
        const tr = await Promise.race([node.translate({ text: String(row.source ?? ''), targetLang }), timeout]);
        const ok = tr.ok !== false;
        const text = tr.text;
        if (ok && text && String(text).trim()) return { nodeId: nid, candidate: { nodeId: nid, text: String(text).trim() } };
        return { nodeId: nid, candidate: null as { nodeId: string; text: string } | null };
      } catch {
        return { nodeId: nid, candidate: null as { nodeId: string; text: string } | null };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }));
    const candidates = settled.flatMap((item) => item.candidate ? [item.candidate] : []);
    const missingNodes = settled.filter((item) => !item.candidate).map((item) => item.nodeId);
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
      const source = String(row.source ?? '');
      const isOriginal = text === source;
      const prevTarget = getLedgerTargetNode(storage.db, taskId, Number(idx))?.target;
      const priorStateRow = getLedgerState(storage.db, taskId, Number(idx));
      const desiredState = isOriginal ? 'kept_original' : 'translated';
      const changed = (prevTarget != null ? String(prevTarget) : '') !== text
        || String(priorStateRow?.state ?? '') !== desiredState
        || String(priorStateRow?.origin ?? '') !== 'manual';
      let backupSaved = false;

      if (isOriginal) {
        // 人工把译文改为源文等同人工保留原文：先备份旧译文，再落 kept_original
        const priorRow = getLedgerState(storage.db, taskId, Number(idx));
        const priorTarget = prevTarget != null ? String(prevTarget) : '';
        if (priorTarget && priorTarget !== source) {
          saveEntryBackup(storage.db, { taskId, idx: Number(idx), target: priorTarget, nodeId: priorNodeId(priorRow), createdAt: Date.now() });
          backupSaved = true;
        }
        applyLedgerTranslation(storage.db, taskId, Number(idx), source, 'manual', 'kept_original', 'manual_keep', nodeId ?? 'manual');
        try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch (e) { logSwallowed('ledger-routes.ts', e); }
        // 统一口径：采纳即清除全部版本记录（保留原文译文=源文已落 ledger）
        try { deleteEntryVersionsByIdx(storage.db, taskId, Number(idx)); } catch (e) { logSwallowed('ledger-routes.ts', e); }
      } else {
        // 人工应用/选用即采纳（方案A 收敛）：一律落 translated，不再因前设为需重译/待选择或有历史版本落 retranslated（待选择语义仅归自动重译门禁失败路径）
        const priorRow = getLedgerState(storage.db, taskId, Number(idx));
        backupSaved = backupManualChange(storage.db, taskId, Number(idx), priorRow, source, text);
        applyLedgerTranslation(storage.db, taskId, Number(idx), text, 'manual', 'translated', null, nodeId ?? 'manual');
        try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch (e) { logSwallowed('ledger-routes.ts', e); }
        // 统一口径：采纳即清除全部版本记录（本次译文已落 ledger，版本行只为待选择候选存在）
        try { deleteEntryVersionsByIdx(storage.db, taskId, Number(idx)); } catch (e) { logSwallowed('ledger-routes.ts', e); }
      }
      // 人工应用审计：记录来源与新旧译文摘要，供审计页追溯人工词条
      try { insertAudit(storage.db, { id: randomUUID(), taskId, actor: 'user', action: 'ledger.apply-translation', target: `${taskId}#${idx}`, result: 'ok', ts: Date.now(), meta: JSON.stringify({ state: isOriginal ? 'kept_original' : 'translated', nodeId: nodeId ?? 'manual', prevTarget: prevTarget != null ? String(prevTarget).slice(0, 120) : null, newTarget: text.slice(0, 120), ...(isOriginal || backupSaved ? { backup: backupSaved } : {}) }) }); } catch (e) { logSwallowed('ledger-routes.ts', e); }
      return { ok: true, changed, backupSaved };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });
}
