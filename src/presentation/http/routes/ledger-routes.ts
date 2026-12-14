/**
 * 守护进程路由（词条管理域）：ledger 批量重译、单条重译/手动翻译、候选译文与应用译文。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { markLedgerRetranslate, markLedgerNeedsRetranslate, clearLedgerRetranslate, keepOriginalLedgerEntry, applyLedgerTranslation, resetLedgerTargetForRetry, settleNoTranslationEntry, restoreLedgerTranslated, resetLedgerToUntranslated, getLedgerSource, getLedgerState, listLedgerByTask, countLedgerByTask, listLedgerEntriesByTaskPage, listLedgerRecent } from '../../../infrastructure/storage/repositories/ledger.js';
import { deleteQueueEntry, insertQueuePending } from '../../../infrastructure/storage/repositories/queue.js';
import { insertEntryVersion, hasEntryVersions, clearSelectedByIdx } from '../../../infrastructure/storage/repositories/versions.js';
import { listEnabledNodeIds } from '../../../infrastructure/storage/repositories/nodes.js';
import { buildNodeAdapterMap } from '../../../infrastructure/nodes/factory.js';
import { ENTRY_STATES, GlossaryRowSchema } from '../../../domain/translation/api-schemas.js';
import { classifyEntryText } from '../../../domain/text/rules.js';
import { checkTermGate, containsKeepTerm, type TermEntry } from '../../../application/term/term-service.js';
import { structureChecks, semanticChecks, allowedResidueWordsFromTerms } from '../../../application/quality/qa-gate.js';
import { childLogger } from '../../../infrastructure/logging/logger.js';
import { insertAudit } from '../../../infrastructure/storage/repositories/audit.js';

const log = childLogger('daemon');

/** 校验节点审计落库（旁路：失败吞掉，绝不阻断校验主流程） */
function auditLedger(db: DatabaseSync, taskId: string, action: string, result: string, meta: Record<string, unknown>): void {
  try { insertAudit(db, { id: randomUUID(), taskId: taskId || null, actor: '', action, target: taskId, result, ts: Date.now(), meta: JSON.stringify(meta) }); } catch {}
}

export interface LedgerRouteDeps {
  app: FastifyInstance;
  storage: Storage;
}

export function registerLedgerRoutes({ app, storage }: LedgerRouteDeps): void {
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

  app.post('/ledger/validate-all', { schema: { body: { type: 'object', required: ['taskId'], properties: { taskId: { type: 'string' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? null) as { taskId?: unknown } | null;
    const taskId = body?.taskId !== undefined ? String(body.taskId) : '';
    if (!taskId) return { error: 'taskId required' };
    try {
      const validateStart = Date.now();
      const db = storage.db;
      const grows = GlossaryRowSchema.partial().array().parse(db.prepare("SELECT term, kind, target FROM glossary WHERE task_id = '' OR task_id=?").all(taskId));
      const terms: TermEntry[] = grows.map((x) => ({ term: String(x.term ?? ''), translation: String(x.target ?? x.term ?? ''), kind: (x.kind === 'keep' || x.kind === 'fixed' ? x.kind : 'candidate') as TermEntry['kind'] }));
      const fixedTermsForQa: Record<string, string[]> = Object.fromEntries(terms.filter((x) => x.kind === 'fixed' && x.translation).map((x) => [x.term, [x.translation]]));
      const coverageTermsForQa: string[] = terms.filter((x) => x.kind === 'keep' || x.kind === 'fixed').map((x) => x.term);
      const allowedResidueWords = allowedResidueWordsFromTerms(terms);
      // 流式分批扫描：总数先取计数，逐页读取逐条判定，避免一次性载入整个任务行集（15 万行级）压爆内存上限
      const total = countLedgerByTask(db, taskId);
      log.info({ taskId, total, terms: terms.length }, 'validate-all started');
      auditLedger(db, taskId, 'ledger.validate-all', 'started', { total, terms: terms.length });
      let checked = 0; let passed = 0; let skipped = 0;
      let releasedKept = 0; let releasedGate = 0; let releasedNoTranslation = 0;
      let releasedToNoTranslation = 0;
      let restoredNeeds = 0; let resetUntranslated = 0;
      let processed = 0;
      const keepTerms = terms.filter((x) => x.kind === 'keep').map((x) => x.term);
      const byReason = { term: 0, qa: 0, term_qa: 0 };
      const VALIDATE_PAGE_SIZE = 1000;
      for (let pageOffset = 0; pageOffset < total; pageOffset += VALIDATE_PAGE_SIZE) {
      const pageRows = listLedgerEntriesByTaskPage(db, taskId, pageOffset, VALIDATE_PAGE_SIZE);
      for (const row of pageRows) {
        processed++;
        if (processed % 10000 === 0) log.debug({ taskId, processed, total, checked, skipped, durationMs: Date.now() - validateStart }, 'validate-all progress');
        const idx = Number(row.idx);
        const state = String(row.state ?? '');
        if (!Number.isFinite(idx)) { skipped++; continue; }
        const source = String(row.source ?? '');
        const target = String(row.target ?? '');
        // 手动调整到最终状态的词条不参与复核（手动录入译文 channel=manual / 手动保留原文 manual_keep）；
        // 非终态的 needs_retranslate 即使渠道为 manual 也不豁免，仍走下方各释放/复检段
        if ((state === 'translated' || state === 'retranslated' || state === 'no_translation' || state === 'kept_original') && (String(row.channel ?? '') === 'manual' || String(row.state_reason ?? '') === 'manual_keep')) { skipped++; continue; }
        // 复核释放一：自动判定的 kept_original 源文不再命中当前 keep 术语 → 置需重译（reason=revalidate），
        // 纠正历史误保留与「基于已有任务导入」继承来的错误终态；手动 manual_keep 不自动释放（用户显式决定，可手动置重译）
        if (state === 'kept_original') {
          if (String(row.state_reason ?? '') === 'manual_keep' || keepTerms.some((t) => containsKeepTerm(source, t))) { skipped++; continue; }
          if (markLedgerRetranslate(db, taskId, idx, 'revalidate') > 0) releasedKept++;
          else skipped++;
          continue;
        }
        // 复核释放二：gate_failed 统一置需重译（reason=revalidate），由重译运行重新过门禁；不再永久卡终态
        if (state === 'gate_failed') {
          const clsG = source.trim() ? classifyEntryText(source) : { skipReason: null };
          if (clsG.skipReason) {
            try { settleNoTranslationEntry(db, taskId, idx, clsG.skipReason); releasedToNoTranslation++; } catch { skipped++; }
          } else if (markLedgerRetranslate(db, taskId, idx, 'revalidate') > 0) releasedGate++;
          else skipped++;
          continue;
        }
        // 复核释放三：no_translation 按当前跳过规则重判，不再命中 → 转待译并入队；仍命中则保持跳过
        if (state === 'no_translation') {
          if (!source.trim() || classifyEntryText(source).skipReason !== null) { skipped++; continue; }
          try {
            resetLedgerTargetForRetry(db, taskId, idx);
            insertQueuePending(db, { taskId, idx, sourceHash: String(row.source_hash ?? ''), preferredNode: null, priority: 0 });
            releasedNoTranslation++;
          } catch { skipped++; }
          continue;
        }
        // 复核释放四：manual 标记的 needs_retranslate 若源文现命中跳过规则（notetag/控制码/调用代码等新规则）→ 转 no_translation 结算并删队列行
        if (state === 'needs_retranslate' && String(row.state_reason ?? '') === 'manual') {
          const clsM = source.trim() ? classifyEntryText(source) : { skipReason: null };
          if (clsM.skipReason) {
            try { settleNoTranslationEntry(db, taskId, idx, clsM.skipReason); releasedToNoTranslation++; } catch { skipped++; }
          } else skipped++;
          continue;
        }
        // 复核释放五：untranslated 若源文现命中跳过规则（导入时规则不存在或旧代码导入的存量）→ 转 no_translation 结算并删队列行
        if (state === 'untranslated') {
          if (!source.trim()) { skipped++; continue; }
          checked++;
          const clsU = classifyEntryText(source);
          if (clsU.skipReason) {
            try { settleNoTranslationEntry(db, taskId, idx, clsU.skipReason); releasedToNoTranslation++; } catch { skipped++; }
          }
          continue;
        }
        // 复核释放六：needs_retranslate（非 manual）复检当前译文——通过则恢复已译并删队列行，不通过保持需重译；译文为空降为 untranslated
        if (state === 'needs_retranslate') {
          if (!target.trim()) {
            if (resetLedgerToUntranslated(db, taskId, idx) > 0) resetUntranslated++;
            else skipped++;
            continue;
          }
          checked++;
          const termOkN = terms.length === 0 ? true : checkTermGate(source, target, terms).ok;
          const qaOkN = [...structureChecks(source, target), ...semanticChecks(source, target, [], { fixedTerms: fixedTermsForQa, coverageTerms: coverageTermsForQa, allowedResidueWords })].every((c) => c.passed);
          if (termOkN && qaOkN) {
            const restoredState = hasEntryVersions(db, taskId, idx) ? 'retranslated' : 'translated';
            if (restoreLedgerTranslated(db, taskId, idx, restoredState) > 0) { restoredNeeds++; passed++; }
            else skipped++;
          }
          continue;
        }
        if (state !== 'translated' && state !== 'retranslated') { skipped++; continue; }
        if (!source.trim()) { skipped++; continue; }
        checked++;
        const termOk = terms.length === 0 ? true : checkTermGate(source, target, terms).ok;
        const qaOk = [...structureChecks(source, target), ...semanticChecks(source, target, [], { fixedTerms: fixedTermsForQa, coverageTerms: coverageTermsForQa, allowedResidueWords })].every((c) => c.passed);
        if (termOk && qaOk) { passed++; continue; }
        const reason = !termOk && !qaOk ? 'term+qa' : !termOk ? 'term' : 'qa';
        let marked = 0;
        try { marked = markLedgerNeedsRetranslate(db, taskId, idx, reason); } catch { skipped++; }
        if (marked > 0) {
          if (reason === 'term') byReason.term++;
          else if (reason === 'qa') byReason.qa++;
          else byReason.term_qa++;
        }
      }
      }
      log.info({ taskId, total, checked, passed, needsRetranslate: byReason.term + byReason.qa + byReason.term_qa, releasedKept, releasedGate, releasedNoTranslation, releasedToNoTranslation, restoredNeeds, resetUntranslated, skipped, durationMs: Date.now() - validateStart }, 'validate-all done');
      auditLedger(db, taskId, 'ledger.validate-all', 'ok', { total, checked, passed, needsRetranslate: byReason.term + byReason.qa + byReason.term_qa, byReason, releasedKept, releasedGate, releasedNoTranslation, releasedToNoTranslation, restoredNeeds, resetUntranslated, skipped, durationMs: Date.now() - validateStart });
      return { ok: true, taskId, total, checked, passed, needsRetranslate: byReason.term + byReason.qa + byReason.term_qa, byReason, releasedKept, releasedGate, releasedNoTranslation, releasedToNoTranslation, restoredNeeds, resetUntranslated, skipped };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error({ taskId, error: msg, err: e }, 'validate-all failed');
      try { auditLedger(storage.db, taskId, 'ledger.validate-all', 'failed', { error: msg }); } catch {}
      return { error: msg };
    }
  });

  app.get('/ledger', { schema: { querystring: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' } } } } }, async (req: import('fastify').FastifyRequest<{ Querystring: { taskId?: string; task_id?: string } }>) => {
    const taskId = req.query?.taskId ?? req.query?.task_id;
    try {
      if (taskId) return listLedgerByTask(storage.db, taskId);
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
