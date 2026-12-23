/**
 * 守护进程路由（术语翻译域）：单术语候选与应用、一键翻译、待补译队列，以及翻译任务查询/取消。
 * 由 glossary-routes.ts 组装依赖后注册，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { FastifyRequest } from 'fastify';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { randomUUID } from 'node:crypto';
import { childLogger, logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { getGlossaryKindTarget, updateFixedGlossaryTargetByTermTask, insertGlossaryRow, listGlossaryRowsByTerm, listPendingFixedGlossary, listFixedGlossaryByScope } from '../../../../infrastructure/storage/repositories/glossary.js';
import { listAllTaskIds } from '../../../../infrastructure/storage/repositories/tasks.js';
import { selectTermConsensus, type TermTranslationVote } from '../../../../application/term/term-consensus.js';
import { errMsg, type GlossaryChangeHelpers } from './glossary-change-helpers.js';
import { validTermTranslation, type GlossaryTermTranslator } from './glossary-term-translator.js';
import type { GlossaryTranslateJobManager, TranslateJobSnapshot } from './glossary-translate-jobs.js';
import { pathParamsSchema } from '../../schemas/common.js';

const log = childLogger('daemon');

export interface GlossaryTranslateRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast: (msg: unknown) => void;
  helpers: GlossaryChangeHelpers;
  translator: GlossaryTermTranslator;
  jobs: GlossaryTranslateJobManager;
}

export function registerGlossaryTranslateRoutes({ app, storage, broadcast, helpers, translator, jobs }: GlossaryTranslateRouteDeps): void {
  const { normalizeTermScope, normalizeJobScope, targetLangForScope, auditGlossary, normKind, resetEntriesForGlossaryChange } = helpers;
  const { getAdapterMap, resolveEnabledNodeIds, translateOnNode, translateTermConsensus } = translator;
  const { translateJobs, activeTranslateJobByScope, activeTranslateAllJobByScope, cancelRequestedJobs, runningBatchForScope, startTranslateJob, persistJob, broadcastJob, getJob, cancelJob } = jobs;
  // 同一作用域+术语的翻译请求单飞，防止连续点击/多标签页并发重复调用翻译节点。
  const singleTranslateInflight = new Set<string>();
  // 候选译文是第一次多节点采样的快照。用户确认时凭短时效、一次性 selectionToken 直接应用，
  // 不重新请求翻译节点，避免结果漂移、重复计费以及两次请求之间术语被改写的竞态。
  type PendingSingleSelection = { term: string; scope: string; expiresAt: number; candidates: TermTranslationVote[] };
  const pendingSingleSelections = new Map<string, PendingSingleSelection>();
  const SINGLE_SELECTION_TTL_MS = 2 * 60 * 1000;
  app.post('/glossary/:term/translate-single', { schema: { tags: ['术语库'], summary: '翻译单个术语', params: pathParamsSchema('term'), body: { type: 'object', properties: { nodeId: { type: 'string', description: '指定翻译节点 ID；缺省并行采样最多 3 个启用节点并返回候选' }, node_id: { type: 'string', description: 'nodeId 的 snake_case 别名' }, selectionToken: { type: 'string', description: '候选译文一次性令牌；与 nodeId 同传时直接应用该候选而不重新请求翻译节点，过期或已使用需重新翻译' }, taskId: { type: 'string', description: '任务 ID 作用域；缺省为全局' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' }, scope: { type: 'string', description: '作用域（global 或任务 ID）；仅当 taskId 与 task_id 均未传时生效' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as { nodeId?: unknown; node_id?: unknown; selectionToken?: unknown; taskId?: unknown; task_id?: unknown; scope?: unknown } | null;
    const nodeId = body?.nodeId ?? body?.node_id ?? null;
    const selectionToken = body?.selectionToken != null ? String(body.selectionToken) : '';
    const scope = normalizeTermScope(body?.taskId ?? body?.task_id ?? body?.scope);
    const targetLang = targetLangForScope(scope);
    const inflightKey = `${scope || 'global'}:${term}`;
    if (singleTranslateInflight.has(inflightKey)) return { ok: false, busy: true, error: '该术语正在翻译中，请稍后再试' };
    const runningBatchId = runningBatchForScope(scope);
    if (runningBatchId) return { ok: false, busy: true, error: '当前范围正在批量翻译，请等待任务结束后再单独翻译该术语', jobId: runningBatchId };
    singleTranslateInflight.add(inflightKey);
    try {
      const adapterMap = getAdapterMap();
      const wanted = nodeId ? String(nodeId) : '';
      const allRows = listGlossaryRowsByTerm(storage.db, term);
      const rowsInScope = allRows.filter((row) => (scope ? String(row.task_id ?? '') === scope : !row.task_id));
      const fixedRows = rowsInScope.filter((row) => normKind(row.kind) === 'fixed');
      // 待选令牌只保存第一次采样的候选，不提前写库；过期或已被使用的令牌必须让用户重新翻译。
      const now = Date.now();
      const pending = selectionToken ? pendingSingleSelections.get(selectionToken) : undefined;
      if (selectionToken) pendingSingleSelections.delete(selectionToken);
      if (!wanted) {
        if (selectionToken) return { ok: false, error: '请选择要应用的候选译文' };
        if (rowsInScope.length > 0 && fixedRows.length === 0) return { ok: false, error: '保留原文术语不能翻译，请先切换为固定译文' };
        if (rowsInScope.length === 0 && (scope || allRows.length > 0)) return { ok: false, error: '当前范围未找到该术语' };
        // 未指定翻译节点：并行采样最多 3 个已启用翻译节点，返回带票数的候选与推荐译文（不落库）
        const res = await translateTermConsensus(term, undefined, undefined, targetLang);
        if (!res.ok) return { ok: false, error: res.error };
        const issuedAt = Date.now();
        for (const [token, item] of pendingSingleSelections) {
          if (item.expiresAt <= issuedAt) pendingSingleSelections.delete(token);
        }
        while (pendingSingleSelections.size >= 30) {
          const oldest = pendingSingleSelections.keys().next().value;
          if (oldest == null) break;
          pendingSingleSelections.delete(oldest);
        }
        const nextToken = randomUUID();
        pendingSingleSelections.set(nextToken, { term, scope, expiresAt: issuedAt + SINGLE_SELECTION_TTL_MS, candidates: res.candidates });
        return { ok: true, needsSelection: true, candidates: res.candidates, recommended: res.translated, votes: res.votes, sampled: res.sampled, unanimous: res.unanimous, tie: res.sampled > 1 && !res.unanimous, attempted: res.attempted, errors: res.errors, selectionToken: nextToken, selectionExpiresAt: issuedAt + SINGLE_SELECTION_TTL_MS };
      }
      if (rowsInScope.length > 0 && fixedRows.length === 0) {
        return { ok: false, error: 'keep term cannot be translated; switch to fixed first' };
      }
      if (rowsInScope.length === 0 && (scope || allRows.length > 0)) {
        return { ok: false, error: 'term not found in scope' };
      }
      let resolvedNodeId: string;
      let translated: string;
      if (selectionToken) {
        if (!pending) return { ok: false, error: '候选译文已失效，请重新获取候选后再试' };
        if (pending.expiresAt <= now) return { ok: false, error: '候选译文已过期，请重新翻译后再选择' };
        if (pending.term !== term || pending.scope !== scope) return { ok: false, error: '术语或范围已变化，请重新翻译后再选择' };
        const picked = pending.candidates.find((candidate) => candidate.nodeId === wanted);
        if (!picked || !validTermTranslation(picked.translated, term)) return { ok: false, error: '所选候选译文无效，请重新获取候选' };
        resolvedNodeId = picked.nodeId;
        translated = picked.translated;
      } else {
        const adapter = adapterMap.get(wanted) ?? adapterMap.get('google-free');
        if (!adapter) return { ok: false, error: 'no adapter' };
        resolvedNodeId = String((adapter as { id?: unknown }).id ?? wanted);
        const tr = await translateOnNode(adapter, term, targetLang);
        if (!tr.ok) return { ok: false, error: tr.error };
        // 单个翻译节点直译复用与 consensus 相同的译文有效性校验，拒绝空译文/原文回填/异常噪声结果。
        translated = tr.text.trim();
        if (!validTermTranslation(translated, term)) {
          return { ok: false, error: 'invalid translation', nodeId: wanted, resolvedNodeId };
        }
      }
      // 变更检测（快照须在回填前取）：新建 fixed 行或既有 fixed 行译文变化才联动重置
      const fixedChanged = fixedRows.length === 0 || fixedRows.some((r) => (r.target != null ? String(r.target) : null) !== translated);
      let reset = 0;
      let skippedManual = 0;
      const applyReset = (result: { reset: number; skippedManual: number }): void => {
        reset += result.reset;
        skippedManual += result.skippedManual;
      };
      if (allRows.length === 0) {
        // 全库不存在任何行时，才允许在全局范围新建 fixed 行。
        insertGlossaryRow(storage.db, { term, kind: 'fixed', target: translated, taskId: '', retranslate: 0, count: 1, createdAt: Date.now(), source: 'extracted', targetSource: 'manual', targetNodeId: resolvedNodeId, reviewedAt: Date.now() });
        applyReset(resetEntriesForGlossaryChange(term, ['fixed'], '', { newKind: 'fixed', newTarget: translated }));
      } else {
        // 只回填当前作用域的 fixed 行，keep 行不写译文、不改类型。
        // 人工选择翻译节点属于显式覆盖，允许更新既有 manual 译文并记录真实翻译节点。
        const updated = updateFixedGlossaryTargetByTermTask(storage.db, term, scope, translated, { targetSource: 'manual', nodeId: resolvedNodeId, reviewedAt: Date.now(), allowOverwriteManual: true });
        if (updated === 0) return { ok: false, error: '术语已被其他操作修改或删除，请刷新后重试' };
        if (fixedChanged) {
          applyReset(resetEntriesForGlossaryChange(term, ['fixed'], scope, { newKind: 'fixed', newTarget: translated }));
        }
      }
      if (reset > 0) log.info({ term, scope: scope || 'global', reset }, 'glossary translate-single: reset affected entries to needs_retranslate');
      const fallbackFinal = resolvedNodeId !== wanted;
      auditGlossary('glossary.translate-single', term, scope, { scope: scope || 'global', nodeId: wanted, resolvedNodeId, fallback: fallbackFinal, translated: translated.slice(0, 120), targetSource: 'manual', fixedChanged, reset, skippedManual });
      return { ok: true, translated, nodeId: wanted, resolvedNodeId, fallback: fallbackFinal, targetSource: 'manual', targetNodeId: resolvedNodeId, reset, skippedManual };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    } finally {
      singleTranslateInflight.delete(inflightKey);
    }
  });

  app.post('/glossary/translate-all', { schema: { tags: ['术语库'], summary: '一键翻译作用域内 fixed 术语', body: { type: 'object', properties: { scope: { type: 'string', description: '作用域：global 或任务 ID（优先于 taskId/task_id）；缺省 global' }, nodeId: { type: 'string', description: '兼容字段（当前接口未使用，仍按多节点共识采样）' }, node_id: { type: 'string', description: 'nodeId 的 snake_case 别名（当前接口未使用）' }, taskId: { type: 'string', description: '任务 ID 作用域（scope 未传时生效）' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' }, overwriteManual: { type: 'boolean', description: 'true 时覆盖人工译文术语；默认跳过 target_source=manual 的术语' } }, additionalProperties: false } } }, async (req) => {
    const body = req.body as { scope?: unknown; nodeId?: unknown; node_id?: unknown; taskId?: unknown; task_id?: unknown; overwriteManual?: unknown } | null;
    const scopeNorm = normalizeTermScope(body?.scope ?? body?.taskId ?? body?.task_id);
    const targetLang = targetLangForScope(scopeNorm);
    const overwriteManual = body?.overwriteManual === true;
    // 一键翻译只处理当前作用域的 fixed 行；keep 行不翻译、不写 target
    try {
      const allRows = listFixedGlossaryByScope(storage.db, scopeNorm || 'global');
      // 默认跳过人工译文（target_source='manual'），仅显式 overwriteManual=true 才覆盖。
      const rows = overwriteManual ? allRows : allRows.filter((r) => String(r.target_source ?? 'auto') !== 'manual');
      const skippedManual = allRows.length - rows.length;
      const activeId = activeTranslateAllJobByScope.get(scopeNorm);
      const active = activeId ? translateJobs.get(activeId) : undefined;
      if (active && active.status === 'running') {
        return { ok: true, jobId: active.id, total: active.total, reused: true, skippedManual, job: { ...active, failures: active.failures.slice(0, 20) } };
      }
      if (!rows.length) {
        return { ok: true, jobId: null, total: 0, okCount: 0, failCount: 0, reset: 0, results: [], skippedManual, message: skippedManual > 0 ? '人工译文术语已跳过（需 overwriteManual=true 才覆盖）' : '没有可一键翻译的 fixed 术语' };
      }
      const job = startTranslateJob({
        idPrefix: 'term-all',
        scope: scopeNorm,
        total: rows.length,
        activeMap: activeTranslateAllJobByScope,
        auditAction: 'glossary.translate-all',
        auditTerm: scopeNorm || 'all',
        auditTaskId: scopeNorm,
        auditActor: 'user',
        auditExtra: { scope: scopeNorm || 'global', overwriteManual, skippedManualTerms: skippedManual },
        jobLabel: 'translate-all',
        run: async (job) => {
          const adapterMap = getAdapterMap();
          const enabledIds = resolveEnabledNodeIds(adapterMap);
          for (const r of rows) {
            if (cancelRequestedJobs.has(job.id)) { job.status = 'cancelled'; break; }
            job.currentTerm = r.term;
            persistJob(job);
            broadcastJob(job);
            try {
              // 一键翻译同样采用多个翻译节点并行一致优选（最多 3 个启用翻译节点）
              const tr = await translateTermConsensus(r.term, adapterMap, enabledIds, targetLang);
              if (cancelRequestedJobs.has(job.id)) { job.status = 'cancelled'; break; }
              if (tr.ok) {
                const translated = tr.translated;
                const prevTargetAll = getGlossaryKindTarget(storage.db, r.term, scopeNorm)?.target;
                const prevTargetStr = prevTargetAll != null ? String(prevTargetAll) : null;
                const updated = updateFixedGlossaryTargetByTermTask(storage.db, r.term, scopeNorm, translated, { targetSource: 'auto', nodeId: tr.nodeId, allowOverwriteManual: overwriteManual });
                if (updated === 0) {
                  job.failCount++;
                  if (job.failures.length < 200) job.failures.push({ term: r.term, scope: scopeNorm || 'global', error: '术语已被修改、删除或人工译文受保护，本次未写入' });
                } else {
                  if (prevTargetStr !== translated) {
                    const resetResult = resetEntriesForGlossaryChange(r.term, ['fixed'], scopeNorm, { newKind: 'fixed', newTarget: translated });
                    job.reset += resetResult.reset;
                    job.skippedManual += resetResult.skippedManual;
                  }
                  job.okCount++;
                }
              } else {
                job.failCount++;
                if (job.failures.length < 200) job.failures.push({ term: r.term, scope: scopeNorm || 'global', error: tr.error ?? 'unknown' });
              }
            } catch (e) {
              job.failCount++;
              if (job.failures.length < 200) job.failures.push({ term: r.term, scope: scopeNorm || 'global', error: errMsg(e) });
            }
            job.processed++;
            persistJob(job);
            broadcastJob(job);
          }
        },
      });
      return { ok: true, jobId: job.id, total: job.total, skippedManual, job: { ...job, failures: [] } };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }
  });
  app.post('/glossary/translate-pending', { schema: { tags: ['术语库'], summary: '批量补译空 fixed 术语', body: { type: 'object', properties: { scope: { type: 'string', description: '作用域：global/all（全部）或任务 ID；优先于 taskId/task_id' }, taskId: { type: 'string', description: '任务 ID 作用域（scope 未传时生效）' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' } }, additionalProperties: false } } }, async (req) => {
    const body = req.body as { scope?: unknown; taskId?: unknown; task_id?: unknown } | null;
    // global 与 all 都是全部任务；显式空串沿用「全部待补译」历史约定，禁止把 global 当成某个任务 ID。
    const raw = body?.scope ?? body?.taskId ?? body?.task_id;
    const scope = normalizeJobScope(raw);
    try {
      const activeId = activeTranslateJobByScope.get(scope);
      const active = activeId ? translateJobs.get(activeId) : undefined;
      if (active && active.status === 'running') {
        return { ok: true, jobId: active.id, total: active.total, reused: true, skippedManual: active.skippedManual, job: { ...active, failures: active.failures.slice(0, 20) } };
      }
      const rows = listPendingFixedGlossary(storage.db, scope);
      if (!rows.length) return { ok: true, jobId: null, total: 0, skippedManual: 0, message: '没有待补译术语' };
      const job = startTranslateJob({
        idPrefix: 'term',
        scope,
        total: rows.length,
        activeMap: activeTranslateJobByScope,
        auditAction: 'glossary.translate-pending',
        auditTerm: scope,
        auditTaskId: scope !== 'all' && scope !== 'global' ? scope : '',
        auditActor: 'system',
        jobLabel: 'translate-pending',
        run: async (job) => {
          const adapterMap = getAdapterMap();
          const enabledIds = resolveEnabledNodeIds(adapterMap);
          for (const row of rows) {
            if (cancelRequestedJobs.has(job.id)) { job.status = 'cancelled'; break; }
              const taskIdRow = String(row.task_id ?? '');
              const targetLang = targetLangForScope(taskIdRow);
            try {
              job.currentTerm = row.term;
              persistJob(job);
              broadcastJob(job);
              const tr = await translateTermConsensus(row.term, adapterMap, enabledIds, targetLang);
              if (cancelRequestedJobs.has(job.id)) { job.status = 'cancelled'; break; }
              if (tr.ok) {
                // 仅当该作用域 fixed 行仍为空时才回填，避免覆盖期间的人工修改
                const current = getGlossaryKindTarget(storage.db, row.term, taskIdRow);
                if (normKind(current?.kind) === 'fixed' && !String(current?.target ?? '').trim()) {
                  const updated = updateFixedGlossaryTargetByTermTask(storage.db, row.term, taskIdRow, tr.translated, { targetSource: 'auto', nodeId: tr.nodeId });
                  if (updated > 0) {
                    const resetResult = resetEntriesForGlossaryChange(row.term, ['fixed'], taskIdRow, { newKind: 'fixed', newTarget: tr.translated });
                    job.reset += resetResult.reset;
                    job.skippedManual += resetResult.skippedManual;
                    job.okCount++;
                  }
                }
              } else {
                job.failCount++;
                if (job.failures.length < 200) job.failures.push({ term: row.term, scope: taskIdRow || 'global', error: tr.error });
              }
            } catch (e) {
              job.failCount++;
              if (job.failures.length < 200) job.failures.push({ term: row.term, scope: taskIdRow || 'global', error: errMsg(e) });
            }
            job.processed++;
            persistJob(job);
            broadcastJob(job);
          }
        },
      });
      return { ok: true, jobId: job.id, total: job.total, skippedManual: job.skippedManual, job: { ...job, failures: [] } };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }
  });
  app.get('/glossary/translate-jobs/:jobId', { schema: { tags: ['术语库'], summary: '查询术语翻译任务', params: pathParamsSchema('jobId') } }, async (req: FastifyRequest<{ Params: { jobId: string } }>) => {
    const job = getJob(String(req.params.jobId));
    if (!job) return { ok: false, error: 'job not found' };
    return { ok: true, job: { ...job, failures: job.failures.slice(0, 200) } };
  });

  app.post('/glossary/translate-jobs/:jobId/cancel', { schema: { tags: ['术语库'], summary: '取消术语翻译任务', params: pathParamsSchema('jobId') } }, async (req: FastifyRequest<{ Params: { jobId: string } }>) => cancelJob(String(req.params.jobId)));
}
