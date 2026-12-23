/**
 * 守护进程路由（术语 CRUD 与重译影响域）：批量删除、频次、增删改查、翻译联动、冲突、删除与重译标记。
 * 由 glossary-routes.ts 组装依赖后注册，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { FastifyRequest } from 'fastify';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { childLogger, logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { createHash } from 'node:crypto';
import { getGlossaryKindTarget, upsertGlossary, updateFixedGlossaryTargetByTermTask, insertGlossaryRow, deleteGlossaryByTermTask, deleteGlossaryByTermGlobal, batchDeleteCandidateGlossary, countGlossaryFiltered, listGlossaryPage, listGlossaryDedupCandidates, type GlossaryRow } from '../../../../infrastructure/storage/repositories/glossary.js';
import { markLedgerRetranslate, getLedgerState, listLedgerEntriesByTask, listLedgerForRetranslateAffected, findLedgerBySourceContains } from '../../../../infrastructure/storage/repositories/ledger.js';
import { containsTerm } from '../../../../domain/term/term-matcher.js';
import { detectGlossaryConflicts } from '../../../../domain/term/term-conflicts.js';
import { isManualLedgerEntry } from '../../../../domain/translation/manual-entry.js';
import { insertQueuePending, updateQueuePendingPreferred } from '../../../../infrastructure/storage/repositories/queue.js';
import { listAllTaskIds, setTaskStatusFrom } from '../../../../infrastructure/storage/repositories/tasks.js';
import { errMsg, type GlossaryChangeHelpers } from './glossary-change-helpers.js';
import type { GlossaryTermTranslator } from './glossary-term-translator.js';
import { pathParamsSchema } from '../../schemas/common.js';

const log = childLogger('daemon');

type GlossaryUpsertBody = { kind?: unknown; target?: unknown; taskId?: unknown; task_id?: unknown; source?: unknown; retranslate?: unknown; count?: unknown; confirmLowFrequency?: unknown; createOnly?: unknown };

export interface GlossaryCrudRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast: (msg: unknown) => void;
  runInTransaction: <T>(fn: () => T) => T;
  yieldToLoop: () => Promise<void>;
  helpers: GlossaryChangeHelpers;
  translator: GlossaryTermTranslator;
}

export function registerGlossaryCrudRoutes({ app, storage, broadcast, runInTransaction, yieldToLoop, helpers, translator }: GlossaryCrudRouteDeps): void {
  const { normalizeTermScope, targetLangForScope, auditGlossary, normKind, resetEntriesForGlossaryChange, countSourceTermHits } = helpers;
  const { autoTranslateTerm } = translator;
  // 批量删除低频候选术语：仅 kind=candidate 且 count<=maxCount，按 scope（global/任务id/all）限定。
  // 注册在 /glossary/:term 之前，避免参数路由捕获 batch-delete。
  app.post('/glossary/batch-delete', { schema: { tags: ['术语库'], summary: '批量删除低频候选术语', body: { type: 'object', properties: { maxCount: { type: 'number', description: '删除频次不超过该值的候选术语（非负数字；maxCount 优先于 max_count）' }, max_count: { type: 'number', description: 'maxCount 的 snake_case 别名' }, scope: { type: 'string', description: '作用域：global（全局）/ all（全部）/ 任务 ID（也可用 taskId/task_id 指定）' }, taskId: { type: 'string', description: '任务 ID 作用域（与 scope 同义，scope 优先）' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' } }, additionalProperties: false } } }, async (req) => {
    const body = req.body as { maxCount?: unknown; max_count?: unknown; scope?: unknown; taskId?: unknown; task_id?: unknown } | null;
    const maxCount = Number(body?.maxCount ?? body?.max_count);
    if (!Number.isFinite(maxCount) || maxCount < 0) return { ok: false, error: 'maxCount 无效' };
    const scope = body?.scope ?? body?.taskId ?? body?.task_id;
    const deleted = batchDeleteCandidateGlossary(storage.db, { maxCount, scope });
    if (deleted) log.info({ deleted, maxCount, scope: scope ?? 'all' }, 'glossary batch delete by count');
    const batchTaskId = scope && scope !== 'global' && scope !== 'all' ? String(scope) : '';
    if (deleted) auditGlossary('glossary.batch-delete', 'batch-delete', batchTaskId, { deleted, maxCount, scope: scope ?? 'all' });
    return { ok: true, deleted, maxCount };
  });

  // 人工添加术语前的频次预览：返回当前作用域源文子串命中数与低频标记（<5）
  app.get('/glossary/:term/frequency', { schema: { tags: ['术语库'], summary: '查询术语命中频次', params: pathParamsSchema('term'), querystring: { type: 'object', properties: { taskId: { type: 'string', description: '任务 ID 作用域；缺省为全局' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' } } } } }, async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string; task_id?: string } }>) => {
    const { term } = req.params;
    const taskId = normalizeTermScope(req.query?.taskId ?? req.query?.task_id);
    try {
      const count = countSourceTermHits(term, taskId);
      // 同范围已存在同名术语时一并返回，供「加入术语」前置拦截重复添加
      const existing = getGlossaryKindTarget(storage.db, term, taskId);
      return {
        ok: true, term, taskId, count, lowFrequency: count < 5,
        exists: !!existing,
        existing: existing ? {
          kind: normKind(existing.kind),
          target: existing.target != null ? String(existing.target) : null,
          source: existing.source === 'manual' ? 'manual' : 'extracted',
          count: Number(existing.count ?? 1),
        } : null,
      };
    } catch (e) { return { ok: false, term, taskId, count: 0, lowFrequency: true, error: errMsg(e) }; }
  });

  app.post('/glossary/:term', { schema: { tags: ['术语库'], summary: '新增或编辑术语', params: pathParamsSchema('term'), body: { type: 'object', properties: { kind: { type: 'string', description: '术语类型：keep（保留原文）/ fixed（固定译文）/ candidate（候选）' }, target: { type: ['string', 'null'], description: '术语译文；fixed 生效，keep 忽略并删除译文；空 fixed 由服务端自动补译' }, taskId: { type: 'string', description: '任务 ID 作用域；缺省为全局术语' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' }, source: { type: 'string', description: '来源：manual（人工添加/编辑）/ extracted（自动抽取）；缺省保留既有来源（新建按 extracted）' }, retranslate: { type: 'boolean', description: '是否记录该术语需重译标记（1）；词条联动仍由术语类型/译文变化检测触发' }, count: { type: 'number', description: '术语命中频次；人工术语缺省按统一匹配器重算，自动抽取编辑缺省保留原值' }, confirmLowFrequency: { type: 'boolean', description: '人工新增且频次小于 5 时须显式 true 确认，否则不入库并返回 needsConfirm' }, createOnly: { type: 'boolean', description: '仅新增入口：当前作用域已存在同名术语时返回 exists，不覆盖既有行' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as GlossaryUpsertBody | null;
    const taskIdNorm = normalizeTermScope(body?.taskId ?? body?.task_id);
    const g = getGlossaryKindTarget(storage.db, term, taskIdNorm);
    // 新增专用入口（前端「加入术语」）：当前范围已有同名行时拒绝重复添加，不覆盖既有 kind/target/source。
    // 内联编辑不传 createOnly，仍按 upsert 更新既有行。
    if (body?.createOnly === true && g) {
      return {
        ok: false, error: 'exists',
        message: '术语在当前范围已存在，请直接编辑列表中已有行',
        existing: {
          kind: normKind(g.kind),
          target: g.target != null ? String(g.target) : null,
          source: g.source === 'manual' ? 'manual' : 'extracted',
          count: Number(g.count ?? 1),
        },
      };
    }
    const kind = normKind(body?.kind ?? g?.kind ?? 'keep');
    // 显式提交的译文视为人工决定（manual），即使既有行是自动补译；仅修改类型/频次/来源时不擅自改写来源。
    const targetProvided = body?.target !== undefined;
    const target = body?.target !== undefined ? body.target : (g?.target ?? null);
    // 保留原文类型不保存译文（选择保留原文时删除对应译文）
    const finalTarget = kind === 'keep' ? null : target;
    const finalTargetStr = finalTarget != null ? String(finalTarget) : null;
    const prevKind = g ? normKind(g.kind) : null;
    const prevTarget = g ? (g.target != null ? String(g.target) : null) : null;
    const prevTargetSource: 'auto' | 'manual' = g?.target_source === 'manual' ? 'manual' : 'auto';
    const prevTargetNodeId = g?.target_node_id != null ? String(g.target_node_id) : null;
    const prevReviewedAt = g?.reviewed_at != null && Number.isFinite(Number(g.reviewed_at)) ? Number(g.reviewed_at) : null;
    // 变更检测：新增、类型切换、fixed 译文修改才触发联动重置；完全未变不动
    const changed = !g || prevKind !== kind || prevTarget !== finalTargetStr;
    // 未显式指定来源时保留既有来源（内联编辑只传 kind/target/taskId，不能把人工术语改回自动抽取）
    const sourceIn = body?.source === 'manual' || body?.source === 'extracted'
      ? body.source
      : (g?.source === 'manual' ? 'manual' : 'extracted');
    // 频次：显式传入优先；否则人工术语（新增或编辑）按统一匹配器重算源文命中数，
    // 自动抽取术语编辑时保留原有频次，避免任何编辑路径把人工/自动行的 count 覆写成 1。
    const prevCountNum = Number(g?.count ?? 1);
    const prevCount = Number.isFinite(prevCountNum) && prevCountNum >= 1 ? prevCountNum : 1;
    let countIn: number;
    if (body?.count != null) {
      countIn = Number(body.count);
    } else if (sourceIn === 'manual') {
      try {
        countIn = Math.max(1, countSourceTermHits(term, taskIdNorm));
      } catch { countIn = prevCount; }
    } else {
      countIn = prevCount;
    }
    // 人工新增术语低频确认：少于 5 次时，未显式确认则不入库，返回需确认标记
    if (sourceIn === 'manual' && !g && countIn < 5 && body?.confirmLowFrequency !== true) {
      return { ok: false, lowFrequency: true, count: countIn, needsConfirm: true };
    }
    // 译文 provenance：显式提交 target 且为 fixed 非空译文 → manual；否则保留既有来源（keep/空 fixed 为 auto）。
    let targetSource: 'auto' | 'manual' = 'auto';
    let targetNodeId: string | null = null;
    let reviewedAt: number | null = null;
    if (kind === 'fixed' && finalTargetStr != null && finalTargetStr.trim() !== '') {
      if (targetProvided) {
        targetSource = 'manual';
        reviewedAt = Date.now();
      } else {
        targetSource = prevTargetSource;
        targetNodeId = prevTargetNodeId;
        reviewedAt = prevReviewedAt;
      }
    }
    upsertGlossary(storage.db, { term, kind: String(kind), target: finalTarget != null ? String(finalTarget) : null, taskId: taskIdNorm, retranslate: body?.retranslate ? 1 : 0, count: countIn, createdAt: Date.now(), source: sourceIn, targetSource, targetNodeId, reviewedAt });
    let reset = 0;
    let skippedManual = 0;
    const applyReset = (result: { reset: number; skippedManual: number }): void => {
      reset += result.reset;
      skippedManual += result.skippedManual;
    };
    const matchKinds = prevKind && prevKind !== kind ? [prevKind, kind] : [kind];
    // 空 fixed：允许保存但不触发译后重置，由服务端自动补译；补译成功后回填 fixed 行并联动重置。
    if (kind === 'fixed' && !finalTargetStr) {
      // 类型由 keep 切到 fixed 时 keep 规则已移除，先重置受 keep 约束的条目（即使补译失败也不沿用旧 keep）
      if (changed && prevKind && prevKind !== kind) {
        applyReset(resetEntriesForGlossaryChange(term, matchKinds, taskIdNorm, { newKind: kind, newTarget: null }));
      }
      const auto = await autoTranslateTerm(term, targetLangForScope(taskIdNorm));
      if (!auto.ok) {
        log.warn({ term, kind, taskId: taskIdNorm || 'all', error: auto.error }, 'empty fixed term auto translation pending');
        auditGlossary('glossary.upsert', term, taskIdNorm, { scope: taskIdNorm || 'global', kind, target: null, prevKind, prevTarget: prevTarget ? prevTarget.slice(0, 120) : null, source: sourceIn, targetSource, changed, reset, skippedManual, pendingTranslation: true, translationError: auto.error.slice(0, 200) });
        return { ok: true, reset, skippedManual, pendingTranslation: true, translationError: auto.error };
      }
      // 仅回填当前作用域的 fixed 行；keep 行不写译文
      updateFixedGlossaryTargetByTermTask(storage.db, term, taskIdNorm, auto.translated, { targetSource: 'auto', nodeId: auto.nodeId });
      applyReset(resetEntriesForGlossaryChange(term, matchKinds, taskIdNorm, { newKind: 'fixed', newTarget: auto.translated }));
      if (reset > 0) log.info({ term, kind, taskId: taskIdNorm || 'all', reset }, 'glossary changed (auto translated): reset affected entries to needs_retranslate');
      auditGlossary('glossary.upsert', term, taskIdNorm, { scope: taskIdNorm || 'global', kind, target: auto.translated.slice(0, 120), prevKind, prevTarget: prevTarget ? prevTarget.slice(0, 120) : null, source: sourceIn, targetSource: 'auto', changed, reset, skippedManual, autoTranslated: true, nodeId: auto.nodeId });
      return { ok: true, reset, skippedManual, translated: auto.translated, nodeId: auto.nodeId, votes: auto.votes, sampled: auto.sampled, autoTranslated: true };
    }
    if (changed) {
      applyReset(resetEntriesForGlossaryChange(term, matchKinds, taskIdNorm, { newKind: kind, newTarget: finalTargetStr }));
      if (reset > 0) log.info({ term, kind, taskId: taskIdNorm || 'all', reset }, 'glossary changed: reset affected entries to needs_retranslate');
    }
    auditGlossary('glossary.upsert', term, taskIdNorm, { scope: taskIdNorm || 'global', kind, target: finalTargetStr ? finalTargetStr.slice(0, 120) : null, prevKind, prevTarget: prevTarget ? prevTarget.slice(0, 120) : null, source: sourceIn, targetSource, targetNodeId, changed, reset, skippedManual });
    return { ok: true, reset, skippedManual };
  });
  app.post('/glossary/:term/translate', { schema: { tags: ['术语库'], summary: '按术语标记受影响词条重译', params: pathParamsSchema('term'), body: { type: 'object', properties: { taskId: { type: 'string', description: '任务 ID 作用域；缺省作用于全部任务' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' }, nodeId: { type: 'string', description: '首选翻译节点 ID，写入队列 preferredNode；缺省由调度选择' }, node_id: { type: 'string', description: 'nodeId 的 snake_case 别名' }, includeManual: { type: 'boolean', description: 'true 时同时重译人工条目（默认豁免）' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as { taskId?: unknown; task_id?: unknown; nodeId?: unknown; node_id?: unknown; includeManual?: unknown } | null;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const includeManual = body?.includeManual === true;
    const nodeIdRaw = body?.nodeId ?? body?.node_id ?? null;
    const nodeId = nodeIdRaw != null ? String(nodeIdRaw) : null;
    const taskIdNormTr = taskId ? String(taskId) : '';
    const g = getGlossaryKindTarget(storage.db, term, taskIdNormTr);
    const kind = normKind(g?.kind ?? 'keep');
    const target = g?.target ?? term;
    // 找出包含该术语的词条
    const tasks: string[] = taskId ? [String(taskId)] : listAllTaskIds(storage.db);
    let count = 0;
    let skippedManual = 0;
    for (const tid of tasks) {
      const rows = listLedgerEntriesByTask(storage.db, tid);
      for (const r of rows) {
        if (r.source == null || !containsTerm(String(r.source), term)) continue;
        // 跳过 no_translation 状态的词条（确定性无需翻译，拒绝设为需重译）
        if (r.state === 'no_translation') continue;
        // 默认豁免人工条目（origin=manual / manual_keep），避免自动批量标记覆盖人工决定。
        if (!includeManual && isManualLedgerEntry(r)) { skippedManual++; continue; }
        // 设为需重译
        markLedgerRetranslate(storage.db, tid, Number(r.idx));
        // 重新入队（若未在队列）
        try { insertQueuePending(storage.db, { taskId: tid, idx: Number(r.idx), sourceHash: createHash('sha256').update(String(r.source)).digest('hex'), preferredNode: nodeId, priority: 1 }); } catch (e) { logSwallowed('glossary-crud-routes.ts', e); }
        // 若已存在队列行，重置为 pending 并提升优先级、更新翻译节点
        try { updateQueuePendingPreferred(storage.db, { taskId: tid, idx: Number(r.idx), preferredNode: nodeId }); } catch (e) { logSwallowed('glossary-crud-routes.ts', e); }
        count++;
      }
      // 将任务状态置为 pending，便于重新运行
      try { setTaskStatusFrom(storage.db, tid, 'pending', Date.now(), ['done', 'running', 'pending_delete']); } catch (e) { logSwallowed('glossary-crud-routes.ts', e); }
    }
    broadcast({ type: 'glossary-translated', term, kind, target, count });
    auditGlossary('glossary.translate', term, taskIdNormTr, { kind, target: String(target).slice(0, 120), affected: count, skippedManual, includeManual, nodeId });
    return { ok: true, term, kind, target, affected: count, skippedManual };
  });
  // 术语冲突检测（只读）：跨作用域 kind 不一致、fixed 译文不一致、仅大小写不同的拼写。
  app.get('/glossary/conflicts', { schema: { tags: ['术语库'], summary: '检测术语冲突', querystring: { type: 'object', properties: { scope: { type: 'string', description: '检测作用域：all（默认）/ global / 任务 ID' } } } } }, async (req: FastifyRequest<{ Querystring: { scope?: string } }>) => {
    try {
      const scopeRaw = req.query?.scope == null ? 'all' : String(req.query.scope);
      let rows = listGlossaryDedupCandidates(storage.db, 'all');
      if (scopeRaw && scopeRaw !== 'all') {
        if (scopeRaw === 'global') rows = rows.filter((r) => !r.task_id);
        else rows = rows.filter((r) => !r.task_id || String(r.task_id) === scopeRaw);
      }
      const conflicts = detectGlossaryConflicts(rows);
      return { ok: true, total: conflicts.length, conflicts };
    } catch (e) {
      return { ok: false, error: errMsg(e), total: 0, conflicts: [] };
    }
  });

  // 不声明 body schema：前端 DELETE 默认不带 body，声明对象型 body 会被 Fastify 400 拒绝（body must be object）。
  // taskId / retranslateAffected 仍兼容 query 与可选 JSON body 两种传法。
  app.delete('/glossary/:term', { schema: { tags: ['术语库'], summary: '删除术语', params: pathParamsSchema('term'), querystring: { type: 'object', properties: { taskId: { type: 'string', description: '要删除的任务级术语所属任务 ID；缺省删除全局术语' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' }, retranslateAffected: { type: 'string', description: '1 时在无既有术语行时异步标记源文包含该术语的词条需重译（查询参数仅识别 1）' }, includeManual: { type: 'string', description: '1 或 true 时异步重译也包含人工条目（默认豁免）' } } } } }, async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string; task_id?: string; retranslateAffected?: string; includeManual?: string }; Body: { taskId?: unknown; task_id?: unknown; retranslateAffected?: unknown; includeManual?: unknown } | null }>) => {
    const { term } = req.params;
    const body = (req.body ?? null) as { taskId?: unknown; task_id?: unknown; retranslateAffected?: unknown; includeManual?: unknown } | null;
    const taskId = String(req.query?.taskId ?? req.query?.task_id ?? body?.taskId ?? body?.task_id ?? '');
    const retranslateAffected = req.query?.retranslateAffected === '1' || body?.retranslateAffected === true;
    const includeManual = req.query?.includeManual === '1' || req.query?.includeManual === 'true' || body?.includeManual === true || body?.includeManual === '1';
    try {
      const existingKind = getGlossaryKindTarget(storage.db, term, taskId)?.kind;
      if (taskId) deleteGlossaryByTermTask(storage.db, term, taskId);
      else deleteGlossaryByTermGlobal(storage.db, term);
      if (existingKind) {
        // 两态术语删除都联动重置：命中词条（已结算各态，人工条目豁免）置 needs_retranslate 并入队，
        // 译文保留在台账 target；全局删除时仍保有同名任务级术语行的任务不重置
        const resetResult = resetEntriesForGlossaryChange(term, [normKind(existingKind)], taskId);
        const reset = resetResult.reset;
        const skippedManual = resetResult.skippedManual;
        if (reset > 0) log.info({ term, kind: normKind(existingKind), reset, taskId: taskId || 'all' }, 'glossary deleted: reset affected entries to needs_retranslate');
        auditGlossary('glossary.delete', term, taskId, { scope: taskId || 'global', kind: normKind(existingKind), reset, resetKept: reset, skippedManual, retranslateAffected });
        return { ok: true, reset, resetKept: reset, skippedManual };
      }
      if (retranslateAffected) {
        // 异步标记受影响词条：SQL 侧 LIKE 过滤 + 分片让出事件循环，避免大 ledger 全表同步扫描阻塞删除响应（此前删除卡顿主因）
        void (async () => {
          try {
            const targets = findLedgerBySourceContains(storage.db, term, taskId)
              .filter((r) => containsTerm(String(r.source ?? ''), term));
            let marked = 0;
            let skippedManual = 0;

            for (let i = 0; i < targets.length; i += 500) {
              const batch = targets.slice(i, i + 500);
              runInTransaction(() => { for (const r of batch) { 
                // 跳过 no_translation 状态的词条
                const row = getLedgerState(storage.db, String(r.task_id), Number(r.idx));
                if (row?.state === 'no_translation') continue;
                if (!includeManual && isManualLedgerEntry(row)) { skippedManual++; continue; }
                if (markLedgerRetranslate(storage.db, String(r.task_id), Number(r.idx)) > 0) marked++;
              } });
              await yieldToLoop();
            }
            log.info({ term, marked, skippedManual, includeManual }, 'async glossary retranslate marking done');
            broadcast({ type: 'glossary-retranslate-done', term, count: marked, skippedManual });
          } catch (e) {
            log.warn({ term, error: errMsg(e) }, 'async glossary retranslate marking failed');
          }
        })();
        auditGlossary('glossary.delete', term, taskId, { scope: taskId || 'global', kind: null, retranslateAffected: true, includeManual, async: true });
        return { ok: true, async: true };
      }
      return { ok: true };
    } catch (e) { return { ok: false, error: errMsg(e) }; }
  });
  // 不声明 body schema：前端以无 body 的 POST 调用，且有调用方把 taskId 放在 query/body 两种位置。
  app.post('/glossary/:term/retranslate-affected', { schema: { tags: ['术语库'], summary: '标记受影响词条重译', params: pathParamsSchema('term'), querystring: { type: 'object', properties: { taskId: { type: 'string', description: '任务 ID 作用域；缺省处理全部任务的受影响词条' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' }, includeNoTranslation: { type: 'string', description: '1 或 true 时也处理 no_translation 状态的词条' }, includeManual: { type: 'string', description: '1 或 true 时也处理人工条目（默认豁免）' } } } } }, async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string; task_id?: string; includeNoTranslation?: string; includeManual?: string }; Body: { taskId?: unknown; task_id?: unknown; includeNoTranslation?: unknown; includeManual?: unknown } | null }>) => {
    const { term } = req.params;
    const taskId = String(req.query?.taskId ?? req.query?.task_id ?? req.body?.taskId ?? req.body?.task_id ?? '');
    const includeNoTranslation = req.query?.includeNoTranslation === '1' || req.query?.includeNoTranslation === 'true' || req.body?.includeNoTranslation === true || req.body?.includeNoTranslation === '1';
    const includeManual = req.query?.includeManual === '1' || req.query?.includeManual === 'true' || req.body?.includeManual === true || req.body?.includeManual === '1';
    try {
      const rows = listLedgerForRetranslateAffected(storage.db, taskId);
      let n = 0;
      let skippedManual = 0;
      for (const r of rows) {
        // 默认豁免人工条目；显式 includeManual 才纳入强制重译。
        if (!includeManual && isManualLedgerEntry(r as { origin?: unknown; state_reason?: unknown })) { skippedManual++; continue; }
        // 默认跳过 no_translation 状态（确定性无需翻译）；强制重译入口显式 includeNoTranslation 时一并处理
        const state = String(r.state ?? '');
        if (state === 'no_translation' && !includeNoTranslation) continue;
        // retranslated（待选择）与 no_translation 的 target 是回退/原文，不是已采纳译文，不能据此判定已命中术语
        if (state !== 'retranslated' && state !== 'no_translation' && r.target && containsTerm(String(r.target), term)) continue;
        if (r.source && containsTerm(String(r.source), term)) {
          if (markLedgerRetranslate(storage.db, String(r.task_id), Number(r.idx), 'manual', { includeNoTranslation }) > 0) n++;
        }
      }
      auditGlossary('glossary.retranslate-affected', term, taskId, { scope: taskId || 'global', affected: n, skippedManual, includeNoTranslation, includeManual });
      return { ok: true, affected: n, skippedManual };
    } catch (e) { return { ok: false, error: errMsg(e) }; }
  });

  app.get('/glossary', { schema: { tags: ['术语库'], summary: '分页查询术语', querystring: { type: 'object', properties: { scope: { type: 'string', description: '作用域：all（默认，按术语去重求和）/ global / 任务 ID' }, kind: { type: 'string', description: '术语类型筛选：all（默认）/ keep / fixed / candidate' }, pending: { type: 'string', description: '1 或 true 时仅看待补译 fixed 术语（kind=fixed 且无译文）' }, q: { type: 'string', description: '按术语原文或译文模糊搜索（小写包含）' }, targetSource: { type: 'string', description: '译文来源筛选：manual（人工）/ auto（自动）/ all（默认）' }, target_source: { type: 'string', description: 'targetSource 的 snake_case 别名' }, pageSize: { type: 'string', description: '每页条数，1–200（默认 10）' }, page: { type: 'string', description: '页码，从 1 开始（默认 1）' } } } } }, async (req: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
    try {
      const q = (req?.query ?? {}) as Record<string, unknown>;
      const scope = q.scope === undefined ? 'all' : String(q.scope);
      const kind = q.kind === undefined ? 'all' : String(q.kind);
      const pendingOnly = q.pending === '1' || q.pending === 'true';
      const keyword = (q.q == null ? '' : String(q.q)).trim();
      const targetSourceRaw = q.targetSource ?? q.target_source;
      const targetSource = targetSourceRaw === 'manual' || targetSourceRaw === 'auto' ? targetSourceRaw : 'all';
      const pageSize = Math.min(200, Math.max(1, Number.parseInt(String(q.pageSize ?? '10'), 10) || 10));
      const page = Math.max(1, Number.parseInt(String(q.page), 10) || 1);

      // 全部范围按术语去重：同一术语在多个任务各有一行时只展示一行（全局行优先，其次频次最高任务行，count 求和）；
      // 同时过滤已删除任务残留的孤儿术语行（task_id 指向不存在任务）
      if (scope === 'all' || scope === '') {
        let allRows = listGlossaryDedupCandidates(storage.db, kind);
        if (pendingOnly) allRows = allRows.filter((r) => normKind(r.kind) === 'fixed' && !String(r.target ?? '').trim());
        if (targetSource !== 'all') {
          allRows = allRows.filter((r) => {
            if (!String(r.target ?? '').trim()) return false;
            return targetSource === 'manual' ? r.target_source === 'manual' : String(r.target_source ?? 'auto') !== 'manual';
          });
        }
        const byTerm = new Map<string, GlossaryRow>();
        for (const r of allRows) {
          const cur = byTerm.get(r.term);
          if (!cur) { byTerm.set(r.term, { ...r }); continue; }
          const sumCount = (cur.count ?? 1) + (r.count ?? 1);
          const curGlobal = !cur.task_id;
          const rGlobal = !r.task_id;
          if (rGlobal && !curGlobal) Object.assign(cur, r);
          else if (!curGlobal && !rGlobal && (r.count ?? 1) > (cur.count ?? 1)) cur.task_id = r.task_id;
          if (!cur.target && r.target) cur.target = r.target;
          cur.count = sumCount;
        }
        const deduped = [...byTerm.values()].sort((a, b) => ((b.count ?? 1) - (a.count ?? 1)) || String(a.term).localeCompare(String(b.term)));
        const needle = keyword.toLowerCase();
        const matched = keyword
          ? deduped.filter((r) => String(r.term ?? '').toLowerCase().includes(needle) || String(r.target ?? '').toLowerCase().includes(needle))
          : deduped;
        const total = matched.length;
        return { rows: matched.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
      }
      const total = countGlossaryFiltered(storage.db, { scope, kind, pendingOnly, keyword, targetSource });
      const rows = listGlossaryPage(storage.db, { scope, kind, limit: pageSize, offset: (page - 1) * pageSize, pendingOnly, keyword, targetSource });
      return { rows, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
    } catch { return { rows: [], total: 0, page: 1, pageSize: 10, totalPages: 1 }; }
  });
}
