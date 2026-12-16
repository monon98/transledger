/**
 * 守护进程路由（术语表域）：术语的批量删除、增删改查、翻译、重译影响标记等。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { FastifyRequest } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { childLogger } from '../../../infrastructure/logging/logger.js';
import { createHash } from 'node:crypto';
import { Scheduler } from '../../../application/scheduler/scheduler.js';
import { DEFAULT_SCHEDULER_CONFIG } from '../../../application/scheduler/types.js';
import { getGlossaryKindTarget, upsertGlossary, updateFixedGlossaryTargetByTerm, updateFixedGlossaryTargetByTermTask, glossaryTermExists, insertGlossaryRow, deleteGlossaryByTermTask, deleteGlossaryByTermGlobal, batchDeleteCandidateGlossary, listGlossaryTerms, listGlossaryRowsByTerm, countGlossaryFiltered, listGlossaryPage, listGlossaryDedupCandidates, promoteGlossaryTerm, type GlossaryRow } from '../../../infrastructure/storage/repositories/glossary.js';
import { markLedgerRetranslate, getLedgerState, listLedgerEntriesByTask, listLedgerForRetranslateAffected, findLedgerBySourceContains, findLedgerEntriesBySourceContains } from '../../../infrastructure/storage/repositories/ledger.js';
import { containsTerm } from '../../../domain/term/term-matcher.js';
import { insertQueuePending, updateQueuePendingPreferred } from '../../../infrastructure/storage/repositories/queue.js';
import { listAllTaskIds, setTaskStatusFrom } from '../../../infrastructure/storage/repositories/tasks.js';
import { listEnabledNodeIds, listNodeSchedulerRows } from '../../../infrastructure/storage/repositories/nodes.js';
import { buildNodeAdapterMap } from '../../../infrastructure/nodes/factory.js';
import { ENTRY_STATES } from '../../../domain/translation/api-schemas.js';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';

type SqlVal = string | number | bigint | null | Uint8Array;
type DbNodeRow = { id: unknown; enabled?: unknown; priority?: unknown; max_chars?: unknown; batch?: unknown; adult?: unknown; failure_count?: unknown; max_concurrent?: unknown };
type GlossaryUpsertBody = { kind?: unknown; target?: unknown; taskId?: unknown; task_id?: unknown; source?: unknown; retranslate?: unknown; count?: unknown; confirmLowFrequency?: unknown };
type RetranslateAffectedRow = { task_id: unknown; idx: unknown; source?: unknown; target?: unknown; origin?: unknown };

const log = childLogger('daemon');

function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }
function rowCount(v: unknown): number { return (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0; }

export interface GlossaryRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast: (msg: unknown) => void;
  runInTransaction: <T>(fn: () => T) => T;
  yieldToLoop: () => Promise<void>;
}

export function validTermTranslation(txt: string, term: string): boolean {
  const t = txt.trim();
  if (!t || t === term.trim()) return false;
  if (t.includes('⟦')) return false;
  if (t.length > Math.max(120, term.length * 5 + 40)) return false;
  return true;
}

export function registerGlossaryRoutes({ app, storage, broadcast, runInTransaction, yieldToLoop }: GlossaryRouteDeps): void {
  // 两态归一：fixed 原样，其余（含存量 candidate）按 keep
  const normKind = (k: unknown): 'keep' | 'fixed' => (k === 'fixed' ? 'fixed' : 'keep');
  /**
   * 术语变更联动重置：源文命中该术语的已结算词条（translated/retranslated/kept_original/
   * failed，由 markLedgerRetranslate 状态门禁把关）置 needs_retranslate(reason=glossary)
   * 并入队，译文保留在台账 target。手动条目（origin=manual / manual_keep）豁免；
   * 全局范围时仍保有同名任务级术语行的任务跳过（由任务级术语管辖）。
   * matchKinds：命中判定口径——keep 词边界、fixed 子串；类型切换时两口径都跑。
   */
  const resetEntriesForGlossaryChange = (term: string, matchKinds: Array<'keep' | 'fixed'>, taskScope: string, opts?: { skipTasksWithTaskLevel?: boolean; newKind?: 'keep' | 'fixed'; newTarget?: string | null }): number => {
    let total = 0;
    try {
      const rows = findLedgerEntriesBySourceContains(storage.db, term, taskScope);
      for (const r of rows) {
        const tid = String(r.task_id ?? '');
        const idx = Number(r.idx);
        if (!tid || !Number.isFinite(idx)) continue;
        if (String(r.origin ?? '') === 'manual' || String(r.state_reason ?? '') === 'manual_keep') continue;
        const src = String(r.source ?? '');
        // keep/fixed 与来源预筛统一走大小写敏感匹配器（ASCII 词边界，防 Roberts/Tiffany 之类子串误伤）
        const hit = matchKinds.some((k) => (k === 'keep' || k === 'fixed') && containsTerm(src, term));
        if (!hit) continue;
        // 已符合过滤：现行译文已包含新 fixed 译文（或已含 keep 词）则无需重置重译
        if (opts?.newKind === 'fixed' && opts.newTarget && containsTerm(String(r.target ?? ''), opts.newTarget)) continue;
        if (opts?.newKind === 'keep' && containsTerm(String(r.target ?? ''), term)) continue;
        if (!taskScope && opts?.skipTasksWithTaskLevel !== false && getGlossaryKindTarget(storage.db, term, tid)) continue;
        if (markLedgerRetranslate(storage.db, tid, idx, 'glossary') > 0) total++;
      }
    } catch (e) { log.warn({ term, error: errMsg(e) }, 'glossary change reset failed'); }
    return total;
  };

  /** 源文命中术语的条目数（大小写敏感 + 统一词边界，供频次预览与新增术语计数共用）。 */
  const countSourceTermHits = (term: string, taskId: string): number => {
    try {
      const rows = findLedgerEntriesBySourceContains(storage.db, term, taskId);
      return rows.filter((r) => containsTerm(String(r.source ?? ''), term)).length;
    } catch { return 0; }
  };

  /** 服务端术语自动补译：按已启用节点顺序尝试，返回首个通过有效性校验的译文。 */
  const autoTranslateTerm = async (term: string): Promise<{ ok: true; translated: string; nodeId: string } | { ok: false; error: string }> => {
    const adapterMap = buildNodeAdapterMap();
    let enabledIds: string[] = [];
    try { enabledIds = listEnabledNodeIds(storage.db); } catch (e) { logSwallowed('glossary-routes.ts', e); }
    const ordered = enabledIds.length ? enabledIds.filter((id) => adapterMap.has(id)) : [...adapterMap.keys()];
    let lastError = 'no enabled node';
    for (const nid of ordered) {
      const ad = adapterMap.get(nid);
      if (!ad) continue;
      try {
        const r = await ad.translate({ text: term, targetLang: 'zh-CN' });
        if (!r.ok) { lastError = r.error ?? 'translate failed'; continue; }
        const translated = (r.text ?? '').trim();
        if (!validTermTranslation(translated, term)) { lastError = 'invalid translation'; continue; }
        return { ok: true, translated, nodeId: nid };
      } catch (e) { lastError = errMsg(e); }
    }
    return { ok: false, error: lastError };
  };

  // 批量删除低频候选术语：仅 kind=candidate 且 count<=maxCount，按 scope（global/任务id/all）限定。
  // 注册在 /glossary/:term 之前，避免参数路由捕获 batch-delete。
  app.post('/glossary/batch-delete', { schema: { body: { type: 'object', properties: { maxCount: { type: 'number' }, max_count: { type: 'number' }, scope: { type: 'string' }, taskId: { type: 'string' }, task_id: { type: 'string' } }, additionalProperties: false } } }, async (req) => {
    const body = req.body as { maxCount?: unknown; max_count?: unknown; scope?: unknown; taskId?: unknown; task_id?: unknown } | null;
    const maxCount = Number(body?.maxCount ?? body?.max_count);
    if (!Number.isFinite(maxCount) || maxCount < 0) return { ok: false, error: 'maxCount 无效' };
    const scope = body?.scope ?? body?.taskId ?? body?.task_id;
    const deleted = batchDeleteCandidateGlossary(storage.db, { maxCount, scope });
    if (deleted) log.info({ deleted, maxCount, scope: scope ?? 'all' }, 'glossary batch delete by count');
    return { ok: true, deleted, maxCount };
  });

  // 手动添加术语前的频次预览：返回当前作用域源文子串命中数与低频标记（<5）
  app.get('/glossary/:term/frequency', { schema: { params: { type: 'object', required: ['term'], properties: { term: { type: 'string' } } }, querystring: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string; task_id?: string } }>) => {
    const { term } = req.params;
    const taskId = String(req.query?.taskId ?? req.query?.task_id ?? '');
    try {
      const count = countSourceTermHits(term, taskId);
      return { ok: true, term, taskId, count, lowFrequency: count < 5 };
    } catch (e) { return { ok: false, term, taskId, count: 0, lowFrequency: true, error: errMsg(e) }; }
  });

  app.post('/glossary/:term', { schema: { body: { type: 'object', properties: { kind: { type: 'string' }, target: { type: ['string', 'null'] }, taskId: { type: 'string' }, task_id: { type: 'string' }, source: { type: 'string' }, retranslate: { type: 'boolean' }, count: { type: 'number' }, confirmLowFrequency: { type: 'boolean' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as GlossaryUpsertBody | null;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const taskIdNorm = taskId ? String(taskId) : '';
    const g = getGlossaryKindTarget(storage.db, term, taskIdNorm);
    const kind = normKind(body?.kind ?? g?.kind ?? 'keep');
    const target = body?.target !== undefined ? body.target : (g?.target ?? null);
    // 保留原文类型不保存译文（选择保留原文时删除对应译文）
    const finalTarget = kind === 'keep' ? null : target;
    const finalTargetStr = finalTarget != null ? String(finalTarget) : null;
    const prevKind = g ? normKind(g.kind) : null;
    const prevTarget = g ? (g.target != null ? String(g.target) : null) : null;
    // 变更检测：新增、类型切换、fixed 译文修改才触发联动重置；完全未变不动
    const changed = !g || prevKind !== kind || prevTarget !== finalTargetStr;
    const sourceIn = body?.source === 'manual' ? 'manual' : 'extracted';
    // 手动新增术语时按作用域统计一次频次（源文子串命中数）作为原始记录；编辑既有行不重算
    let countIn = Number(body?.count ?? 1);
    if (sourceIn === 'manual' && !g && body?.count == null) {
      try {
        countIn = Math.max(1, countSourceTermHits(term, taskIdNorm));
      } catch { countIn = 1; }
    }
    // 手动新增术语低频确认：少于 5 次时，未显式确认则不入库，返回需确认标记
    if (sourceIn === 'manual' && !g && countIn < 5 && body?.confirmLowFrequency !== true) {
      return { ok: false, lowFrequency: true, count: countIn, needsConfirm: true };
    }
    upsertGlossary(storage.db, { term, kind: String(kind), target: finalTarget != null ? String(finalTarget) : null, taskId: taskIdNorm, retranslate: body?.retranslate ? 1 : 0, count: countIn, createdAt: Date.now(), source: sourceIn });
    if (taskIdNorm) { try { promoteGlossaryTerm(storage.db, term, Date.now()); } catch (e) { logSwallowed('glossary-routes.ts', e); } }
    let reset = 0;
    const matchKinds = prevKind && prevKind !== kind ? [prevKind, kind] : [kind];
    // 空 fixed：允许保存但不触发译后重置，由服务端自动补译；补译成功后回填 fixed 行并联动重置。
    if (kind === 'fixed' && !finalTargetStr) {
      // 类型由 keep 切到 fixed 时 keep 规则已移除，先重置受 keep 约束的条目（即使补译失败也不沿用旧 keep）
      if (changed && prevKind && prevKind !== kind) {
        reset += resetEntriesForGlossaryChange(term, matchKinds, taskIdNorm, { newKind: kind, newTarget: null });
      }
      const auto = await autoTranslateTerm(term);
      if (!auto.ok) {
        log.warn({ term, kind, taskId: taskIdNorm || 'all', error: auto.error }, 'empty fixed term auto translation pending');
        return { ok: true, reset, pendingTranslation: true, translationError: auto.error };
      }
      // 仅回填当前作用域的 fixed 行；keep 行不写译文
      updateFixedGlossaryTargetByTermTask(storage.db, term, taskIdNorm, auto.translated);
      if (taskIdNorm) { try { promoteGlossaryTerm(storage.db, term, Date.now()); } catch (e) { logSwallowed('glossary-routes.ts', e); } }
      const autoReset = resetEntriesForGlossaryChange(term, matchKinds, taskIdNorm, { newKind: 'fixed', newTarget: auto.translated });
      reset += autoReset;
      if (reset > 0) log.info({ term, kind, taskId: taskIdNorm || 'all', reset }, 'glossary changed (auto translated): reset affected entries to needs_retranslate');
      return { ok: true, reset, translated: auto.translated, nodeId: auto.nodeId, autoTranslated: true };
    }
    if (changed) {
      reset = resetEntriesForGlossaryChange(term, matchKinds, taskIdNorm, { newKind: kind, newTarget: finalTargetStr });
      if (reset > 0) log.info({ term, kind, taskId: taskIdNorm || 'all', reset }, 'glossary changed: reset affected entries to needs_retranslate');
    }
    return { ok: true, reset };
  });
  app.post('/glossary/:term/translate', { schema: { body: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, nodeId: { type: 'string' }, node_id: { type: 'string' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as { taskId?: unknown; task_id?: unknown; nodeId?: unknown; node_id?: unknown } | null;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const nodeIdRaw = body?.nodeId ?? body?.node_id ?? null;
    const nodeId = nodeIdRaw != null ? String(nodeIdRaw) : null;
    const taskIdNormTr = taskId ? String(taskId) : '';
    const g = getGlossaryKindTarget(storage.db, term, taskIdNormTr);
    const kind = normKind(g?.kind ?? 'keep');
    const target = g?.target ?? term;
    // 找出包含该术语的词条
    const tasks: string[] = taskId ? [String(taskId)] : listAllTaskIds(storage.db);
    let count = 0;
    for (const tid of tasks) {
      const rows = listLedgerEntriesByTask(storage.db, tid);
      for (const r of rows) {
        if (r.source == null || !containsTerm(String(r.source), term)) continue;
        // 跳过 no_translation 状态的词条（确定性无需翻译，拒绝置重译）
        if (r.state === 'no_translation') continue;
        // 标记需重译
        markLedgerRetranslate(storage.db, tid, Number(r.idx));
        // 重新入队（若未在队列）
        try { insertQueuePending(storage.db, { taskId: tid, idx: Number(r.idx), sourceHash: createHash('sha256').update(String(r.source)).digest('hex'), preferredNode: nodeId, priority: 1 }); } catch (e) { logSwallowed('glossary-routes.ts', e); }
        // 若已存在队列行，重置为 pending 并提升优先级、更新节点
        try { updateQueuePendingPreferred(storage.db, { taskId: tid, idx: Number(r.idx), preferredNode: nodeId }); } catch (e) { logSwallowed('glossary-routes.ts', e); }
        count++;
      }
      // 将任务状态置为 pending，便于重新运行
      try { setTaskStatusFrom(storage.db, tid, 'pending', Date.now(), ['done', 'running', 'pending_delete']); } catch (e) { logSwallowed('glossary-routes.ts', e); }
    }
    broadcast({ type: 'glossary-translated', term, kind, target, count });
    return { ok: true, term, kind, target, affected: count };
  });

  app.post('/glossary/:term/translate-single', { schema: { body: { type: 'object', properties: { nodeId: { type: 'string' }, node_id: { type: 'string' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as { nodeId?: unknown; node_id?: unknown } | null;
    const nodeId = body?.nodeId ?? body?.node_id ?? null;
    const adapterMap = buildNodeAdapterMap();
    const wanted = nodeId ? String(nodeId) : '';
    if (!wanted) {
      // 未指定节点：用全部已启用节点各译一次，收集候选供用户选择（不落库）
      let enabledIds: string[] = [];
      try {
        enabledIds = listEnabledNodeIds(storage.db);
      } catch (e) { logSwallowed('glossary-routes.ts', e); }
      const ordered = enabledIds.filter((id) => adapterMap.has(id));
      const idsToTry = ordered.length ? ordered : [...adapterMap.keys()];
      const candidates: { nodeId: string; translated: string }[] = [];
      const seenText = new Set<string>();
      for (const nid of idsToTry) {
        const ad = adapterMap.get(nid);
        if (!ad) continue;
        try {
          const r = await ad.translate({ text: term, targetLang: 'zh-CN' });
          if (!r.ok) continue;
          const txt = (r.text ?? '').trim() || term;
          if (seenText.has(txt)) continue;
          seenText.add(txt);
          candidates.push({ nodeId: nid, translated: txt });
        } catch (e) { logSwallowed('glossary-routes.ts', e); }
      }
      if (!candidates.length) return { ok: false, error: 'no enabled node' };
      return { ok: true, needsSelection: true, candidates };
    }
    const adapter = adapterMap.get(wanted) ?? adapterMap.get('google-free');
    if (!adapter) return { ok: false, error: 'no adapter' };
    try {
      const beforeRows = listGlossaryRowsByTerm(storage.db, term);
      const fixedRows = beforeRows.filter((row) => normKind(row.kind) === 'fixed');
      if (beforeRows.length > 0 && fixedRows.length === 0) {
        return { ok: false, error: 'keep term cannot be translated; switch to fixed first' };
      }
      const r = await adapter.translate({ text: term, targetLang: 'zh-CN' });
      if (!r.ok) return { ok: false, error: r.error ?? 'translate failed' };
      const translated = (r.text ?? '').trim() || term;
      // 变更检测（快照须在回填前取）：新建 fixed 行或既有 fixed 行译文变化才联动重置
      const fixedChanged = fixedRows.length === 0 || fixedRows.some((r) => (r.target != null ? String(r.target) : null) !== translated);
      // 仅回填所有范围的 fixed 行，keep 行不写译文、不改类型
      updateFixedGlossaryTargetByTerm(storage.db, term, translated);
      try { promoteGlossaryTerm(storage.db, term, Date.now()); } catch (e) { logSwallowed('glossary-routes.ts', e); }
      // 若不存在任何行，则插入全局行
      if (!glossaryTermExists(storage.db, term)) {
        insertGlossaryRow(storage.db, { term, kind: 'fixed', target: translated, taskId: '', retranslate: 0, count: 1, createdAt: Date.now(), source: 'extracted' });
      }
      const reset = fixedChanged ? resetEntriesForGlossaryChange(term, ['fixed'], '', { skipTasksWithTaskLevel: false, newKind: 'fixed', newTarget: translated }) : 0;
      if (reset > 0) log.info({ term, reset }, 'glossary translate-single: reset affected entries to needs_retranslate');
      return { ok: true, translated, nodeId: wanted, reset };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }
  });

  app.post('/glossary/translate-all', { schema: { body: { type: 'object', properties: { nodeId: { type: 'string' }, node_id: { type: 'string' }, taskId: { type: 'string' }, task_id: { type: 'string' } }, additionalProperties: false } } }, async (req) => {
    const body = req.body as { nodeId?: unknown; node_id?: unknown; taskId?: unknown; task_id?: unknown } | null;
    const nodeId = body?.nodeId ?? body?.node_id ?? null;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const scopeNorm = taskId ? String(taskId) : '';
    // 一键翻译只处理 fixed 行；keep 行不翻译、不写 target
    const rows = listGlossaryTerms(storage.db, scopeNorm).filter((r) => normKind(r.kind) === 'fixed');
    const adapterMap = buildNodeAdapterMap();
    // 一键翻译使用默认调度策略（优先级/失败率轮换选节点，失败换下一个节点），不使用专属节点
    const sched = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    try {
      const dbNodes = listNodeSchedulerRows(storage.db);
      const schedNodes = dbNodes
        .filter((n) => !!n.enabled)
        .map((n) => ({ id: String(n.id), enabled: true as const, maxChars: Number(n.max_chars ?? 0) || 0, maxConcurrent: 5, batch: !!n.batch, adult: !!n.adult, failureRate: (Number(n.failure_count ?? 0) || 0) / 10, priority: Number(n.priority ?? 0) || 0 }));
      sched.setNodes(schedNodes);
    } catch (e) { logSwallowed('glossary-routes.ts', e); }
    let okCount = 0, failCount = 0;
    let resetTotal = 0;
    const results: { term: string; ok: boolean; translated?: string; error?: string | undefined }[] = [];
    for (const r of rows) {
      try {
        let tr: { ok: boolean; text?: string; error?: string } | null = null;
        const failedSet = new Set<string>();
        const maxAttempts = Math.max(1, adapterMap.size);
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          let pickedId = '';
          try { pickedId = sched.pickNode({ idx: 0, kind: 'plain', text: r.term }, failedSet)?.id ?? ''; } catch (e) { logSwallowed('glossary-routes.ts', e); }
          const ad = adapterMap.get(pickedId) ?? adapterMap.get('google-free');
          if (!ad) break;
          tr = await ad.translate({ text: r.term, targetLang: 'zh-CN' });
          if (tr && tr.ok) {
            const t = (tr.text ?? '').trim();
            if (validTermTranslation(t, r.term)) break;
            tr = { ok: false, error: 'invalid translation' };
          }
          if (pickedId) failedSet.add(pickedId);
          if (!pickedId) break;
        }
        if (!tr) tr = { ok: false, error: 'no adapter' };
        if (tr.ok) {
          const translated = (tr.text ?? '').trim();
          const prevTargetAll = getGlossaryKindTarget(storage.db, r.term, scopeNorm)?.target;
          const prevTargetStr = prevTargetAll != null ? String(prevTargetAll) : null;
          updateFixedGlossaryTargetByTermTask(storage.db, r.term, scopeNorm, translated);
          if (normKind(r.kind) === 'fixed' && prevTargetStr !== translated) {
            resetTotal += resetEntriesForGlossaryChange(r.term, ['fixed'], scopeNorm, { newKind: 'fixed', newTarget: translated });
          }
          okCount++;
          results.push({ term: r.term, ok: true, translated });
        } else {
          failCount++;
          results.push({ term: r.term, ok: false, error: tr.error });
        }
      } catch (e) {
        failCount++;
        results.push({ term: r.term, ok: false, error: errMsg(e) });
      }
    }
    if (resetTotal > 0) log.info({ reset: resetTotal, scope: scopeNorm || 'all' }, 'glossary translate-all: reset affected entries to needs_retranslate');
    return { ok: true, total: rows.length, okCount, failCount, results, reset: resetTotal };
  });

  app.delete('/glossary/:term', { schema: { params: { type: 'object', required: ['term'], properties: { term: { type: 'string' } } }, querystring: { type: 'object', properties: { taskId: { type: 'string' }, retranslateAffected: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string; retranslateAffected?: string }; Body: { taskId?: unknown; retranslateAffected?: unknown } | null }>) => {
    const { term } = req.params;
    const taskId = String(req.query?.taskId ?? req.body?.taskId ?? '');
    const retranslateAffected = req.query?.retranslateAffected === '1' || req.body?.retranslateAffected === true;
    try {
      const existingKind = getGlossaryKindTarget(storage.db, term, taskId)?.kind;
      if (taskId) deleteGlossaryByTermTask(storage.db, term, taskId);
      else deleteGlossaryByTermGlobal(storage.db, term);
      if (existingKind) {
        // 两态术语删除都联动重置：命中词条（已结算各态，手动条目豁免）置 needs_retranslate 并入队，
        // 译文保留在台账 target；全局删除时仍保有同名任务级术语行的任务不重置
        const reset = resetEntriesForGlossaryChange(term, [normKind(existingKind)], taskId);
        if (reset > 0) log.info({ term, kind: normKind(existingKind), reset, taskId: taskId || 'all' }, 'glossary deleted: reset affected entries to needs_retranslate');
        return { ok: true, reset, resetKept: reset };
      }
      if (retranslateAffected) {
        // 异步标记受影响词条：SQL 侧 LIKE 过滤 + 分片让出事件循环，避免大 ledger 全表同步扫描阻塞删除响应（此前删除卡顿主因）
        void (async () => {
          try {
            const targets = findLedgerBySourceContains(storage.db, term, taskId)
              .filter((r) => containsTerm(String(r.source ?? ''), term));
            let marked = 0;

            for (let i = 0; i < targets.length; i += 500) {
              const batch = targets.slice(i, i + 500);
              runInTransaction(() => { for (const r of batch) { 
                // 跳过 no_translation 状态的词条
                const row = getLedgerState(storage.db, String(r.task_id), Number(r.idx));
                if (row?.state !== 'no_translation') {
                  markLedgerRetranslate(storage.db, String(r.task_id), Number(r.idx)); 
                  marked++;
                }
              } });
              await yieldToLoop();
            }
            log.info({ term, marked }, 'async glossary retranslate marking done');
            broadcast({ type: 'glossary-retranslate-done', term, count: marked });
          } catch (e) {
            log.warn({ term, error: errMsg(e) }, 'async glossary retranslate marking failed');
          }
        })();
        return { ok: true, async: true };
      }
      return { ok: true };
    } catch (e) { return { ok: false, error: errMsg(e) }; }
  });
  app.post('/glossary/:term/retranslate-affected', { schema: { params: { type: 'object', required: ['term'], properties: { term: { type: 'string' } } }, querystring: { type: 'object', properties: { taskId: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string }; Body: { taskId?: unknown } | null }>) => {
    const { term } = req.params;
    const taskId = String(req.query?.taskId ?? req.body?.taskId ?? '');
    try {
      const rows = listLedgerForRetranslateAffected(storage.db, taskId);
      let n = 0;
      for (const r of rows) {
        // 跳过 no_translation 状态（确定性无需翻译）
        if (r.state === 'no_translation') continue;
        if (r.target && containsTerm(String(r.target), term)) continue;
        if (r.source && containsTerm(String(r.source), term)) {
          markLedgerRetranslate(storage.db, String(r.task_id), Number(r.idx));
          n++;
        }
      }
      return { ok: true, affected: n };
    } catch (e) { return { ok: false, error: errMsg(e) }; }
  });

  app.get('/glossary', { schema: { querystring: { type: 'object', properties: { scope: { type: 'string' }, kind: { type: 'string' }, pageSize: { type: 'string' }, page: { type: 'string' } } } } }, async (req: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
    try {
      const q = (req?.query ?? {}) as Record<string, unknown>;
      const scope = q.scope === undefined ? 'all' : String(q.scope);
      const kind = q.kind === undefined ? 'all' : String(q.kind);
      const pageSize = Math.min(200, Math.max(1, Number.parseInt(String(q.pageSize ?? '10'), 10) || 10));
      const page = Math.max(1, Number.parseInt(String(q.page), 10) || 1);

      // 全部范围按术语去重：同一术语在多个任务各有一行时只展示一行（全局行优先，其次频次最高任务行，count 求和）；
      // 同时过滤已删除任务残留的孤儿术语行（task_id 指向不存在任务）
      if (scope === 'all' || scope === '') {
        const allRows = listGlossaryDedupCandidates(storage.db, kind);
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
        const total = deduped.length;
        return { rows: deduped.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
      }
      const total = countGlossaryFiltered(storage.db, { scope, kind });
      const rows = listGlossaryPage(storage.db, { scope, kind, limit: pageSize, offset: (page - 1) * pageSize });
      return { rows, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
    } catch { return { rows: [], total: 0, page: 1, pageSize: 10, totalPages: 1 }; }
  });
}
