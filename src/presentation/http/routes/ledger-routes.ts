/**
 * 守护进程路由（词条管理域）：ledger 批量重译、单条重译/手动翻译、候选译文与应用译文。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { markLedgerRetranslate, clearLedgerRetranslate, keepOriginalLedgerEntry, applyLedgerTranslation, getLedgerSource, getLedgerState, listLedgerByTask, listLedgerRecent } from '../../../infrastructure/storage/repositories/ledger.js';
import { deleteQueueEntry } from '../../../infrastructure/storage/repositories/queue.js';
import { deleteEntryVersion, insertEntryVersion, hasEntryVersions } from '../../../infrastructure/storage/repositories/versions.js';
import { listEnabledNodeIds } from '../../../infrastructure/storage/repositories/nodes.js';
import { buildNodeAdapterMap } from '../../../infrastructure/nodes/factory.js';
import { ENTRY_STATES } from '../../../domain/translation/api-schemas.js';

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
        try { deleteEntryVersion(db, taskId, idx); } catch {}
        affected += markLedgerRetranslate(db, taskId, idx);
      }
      return { ok: true, affected };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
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
        // 保持原文：target=原文、state=untranslatable、state_reason=keep_original，清重译标记并删除队列行（不再送翻译节点）
        const row = getLedgerSource(storage.db, taskId, Number(idx));
        if (!row) return { error: 'entry not found' };
        keepOriginalLedgerEntry(storage.db, taskId, Number(idx));
        try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch {}
        try { deleteEntryVersion(storage.db, taskId, Number(idx)); } catch {}
        return { ok: true, keepOriginal: true };
      }
      if (body?.retranslate) {
        // 置为需重译：删除全部译文版本，仅置状态（不改译文本身）
        try { deleteEntryVersion(storage.db, taskId, Number(idx)); } catch {}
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

      if (isOriginal) {
        applyLedgerTranslation(storage.db, taskId, Number(idx), String(row.source ?? ''), nodeId ?? 'manual', 'untranslatable', 'keep_original');
        try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch {}
        try { deleteEntryVersion(storage.db, taskId, Number(idx)); } catch {}
      } else {
        applyLedgerTranslation(storage.db, taskId, Number(idx), text, nodeId ?? 'manual', (isRetranslation || hasHistory) ? 'retranslated' : 'translated', null);
        try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch {}
        try { deleteEntryVersion(storage.db, taskId, Number(idx)); } catch {}
        // 写入新版本
        try { insertEntryVersion(storage.db, { taskId, idx: Number(idx), target: text, nodeId: nodeId ?? 'manual', selected: 1, createdAt: Date.now() }); } catch {}
      }
      return { ok: true };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });
}