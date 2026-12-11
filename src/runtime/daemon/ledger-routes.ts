/**
 * 守护进程路由（词条管理域）：ledger 批量重译、单条重译/手动翻译、候选译文与应用译文。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../infrastructure/storage/storage.js';
import type { TranslationNode } from '../../domain/translation/node-port.js';
import { markLedgerRetranslate, clearLedgerRetranslate, keepOriginalLedgerEntry, applyLedgerTranslation, getLedgerSource, listLedgerByTask, listLedgerRecent } from '../../infrastructure/storage/repositories/ledger.js';
import { deleteQueueEntry } from '../../infrastructure/storage/repositories/queue.js';
import { deleteEntryVersion, insertEntryVersion } from '../../infrastructure/storage/repositories/versions.js';
import { listEnabledNodeIds } from '../../infrastructure/storage/repositories/nodes.js';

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

  app.get('/ledger', async (req: import('fastify').FastifyRequest<{ Querystring: { taskId?: string; task_id?: string } }>) => {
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
        // 保持原文：target=原文、通道 no-translation、ok=1，清重译标记并删除队列行（不再送翻译节点）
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

  app.post('/ledger/:taskId/:idx/translate-candidates', async (req) => {
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const row = getLedgerSource(storage.db, taskId, Number(idx));
    if (!row) return { error: 'entry not found' };
    const adapters: Map<string, TranslationNode> = new Map();
    try {
      const { GoogleFreeNode } = await import('../../infrastructure/nodes/free/google-node.js');
      const { GoogleInternalNode } = await import('../../infrastructure/nodes/free/google-internal-node.js');
      const { MyMemoryNode } = await import('../../infrastructure/nodes/free/mymemory-node.js');
      const { BingNode } = await import('../../infrastructure/nodes/free/bing-node.js');
      const { AlibabaNode } = await import('../../infrastructure/nodes/free/alibaba-node.js');
      const { LaraNode } = await import('../../infrastructure/nodes/free/lara-node.js');
      const { LingvanexNode } = await import('../../infrastructure/nodes/free/lingvanex-node.js');
      const { BilibiliNode } = await import('../../infrastructure/nodes/free/bilibili-node.js');
      adapters.set('google-free', new GoogleFreeNode()); adapters.set('google-internal', new GoogleInternalNode());
      adapters.set('mymemory', new MyMemoryNode()); adapters.set('bing', new BingNode());
      adapters.set('alibaba', new AlibabaNode()); adapters.set('lara', new LaraNode());
      adapters.set('lingvanex', new LingvanexNode()); adapters.set('bilibili', new BilibiliNode());
    } catch {}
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
      applyLedgerTranslation(storage.db, taskId, Number(idx), String(isOriginal ? (row.source ?? '') : text), isOriginal ? 'no-translation' : (nodeId ?? 'manual'));
      try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch {}
        try { deleteEntryVersion(storage.db, taskId, Number(idx)); } catch {}
      if (!isOriginal) {
        try { insertEntryVersion(storage.db, { taskId, idx: Number(idx), target: text, nodeId: nodeId ?? 'manual', selected: 1, createdAt: Date.now() }); } catch {}
      }
      return { ok: true };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });
}
