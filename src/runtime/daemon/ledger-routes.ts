/**
 * 守护进程路由（词条管理域）：ledger 批量重译、单条重译/手动翻译、候选译文与应用译文。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../infrastructure/storage/storage.js';

export interface LedgerRouteDeps {
  app: FastifyInstance;
  storage: Storage;
}

export function registerLedgerRoutes({ app, storage }: LedgerRouteDeps): void {
  app.post('/ledger/batch-retranslate', async (req: any) => {
    const body = req.body as any;
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    let affected = 0;
    try {
      const del = storage.db.prepare('DELETE FROM entry_versions WHERE task_id=? AND idx=?');
      const upd = storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?');
      for (const e of entries) {
        const taskId = e?.taskId !== undefined ? String(e.taskId) : '';
        const idx = Number(e?.idx);
        if (!taskId || !Number.isFinite(idx)) continue;
        try { del.run(taskId, idx); } catch {}
        const info = upd.run(taskId, idx);
        affected += info && typeof (info as any).changes === 'number' ? (info as any).changes : 1;
      }
      return { ok: true, affected };
    } catch (e: any) { return { error: String(e?.message ?? e) }; }
  });

  app.get('/ledger', async (req: any) => {
    const taskId = req.query?.taskId ?? req.query?.task_id;
    try {
      if (taskId) return storage.db.prepare('SELECT * FROM ledger WHERE task_id=? ORDER BY idx').all(taskId);
      return storage.db.prepare('SELECT * FROM ledger ORDER BY task_id, idx LIMIT 500').all();
    } catch { return []; }
  });
  app.post('/ledger/:taskId/:idx/retranslate', async (req: any) => {
    const { taskId, idx } = req.params;
    const body = req.body as any;
    try {
      if (body?.keepOriginal) {
        // 保持原文：target=原文、通道 no-translation、ok=1，清重译标记并删除队列行（不再送翻译节点）
        const row = storage.db.prepare('SELECT source FROM ledger WHERE task_id=? AND idx=?').get(taskId, Number(idx)) as any;
        if (!row) return { error: 'entry not found' };
        storage.db.prepare("UPDATE ledger SET target=source, channel='no-translation', ok=1, retranslate=0, retranslated=0 WHERE task_id=? AND idx=?").run(taskId, Number(idx));
        try { storage.db.prepare('DELETE FROM queue WHERE task_id=? AND idx=?').run(taskId, Number(idx)); } catch {}
        try { storage.db.prepare('DELETE FROM entry_versions WHERE task_id=? AND idx=?').run(taskId, Number(idx)); } catch {}
        return { ok: true, keepOriginal: true };
      }
      if (body?.retranslate) {
        // 置为需重译：删除全部译文版本，仅置状态（不改译文本身）
        try { storage.db.prepare('DELETE FROM entry_versions WHERE task_id=? AND idx=?').run(taskId, Number(idx)); } catch {}
        storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?').run(taskId, Number(idx));
      } else {
        storage.db.prepare('UPDATE ledger SET retranslate=0 WHERE task_id=? AND idx=?').run(taskId, Number(idx));
      }
      return { ok: true };
    } catch (e: any) { return { error: String(e?.message ?? e) }; }
  });

  app.post('/ledger/:taskId/:idx/translate-candidates', async (req: any) => {
    const { taskId, idx } = req.params;
    const row = storage.db.prepare('SELECT source FROM ledger WHERE task_id=? AND idx=?').get(taskId, Number(idx)) as any;
    if (!row) return { error: 'entry not found' };
    const adapters: Map<string, any> = new Map();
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
    try { enabledIds = (storage.db.prepare('SELECT id FROM nodes WHERE enabled=1').all() as any[]).map((x: any) => String(x.id)); } catch {}
    const ordered = enabledIds.filter((id) => adapters.has(id));
    const idsToTry = ordered.length ? ordered : [...adapters.keys()];
    const candidates: any[] = [];
    const missingNodes: string[] = [];
    for (const nid of idsToTry) {
      const node = adapters.get(nid);
      if (!node) { missingNodes.push(nid); continue; }
      try {
        const tr = await node.translate({ text: String(row.source ?? ''), targetLang: 'zh-CN' });
        const ok = tr && tr.ok !== false;
        const text = (tr && tr.text !== undefined ? tr.text : tr) as string;
        if (ok && text && String(text).trim()) candidates.push({ nodeId: nid, text: String(text).trim() });
        else missingNodes.push(nid);
      } catch { missingNodes.push(nid); }
    }
    return { ok: true, source: row.source, candidates, missingNodes };
  });

  app.post('/ledger/:taskId/:idx/apply-translation', async (req: any) => {
    const { taskId, idx } = req.params;
    const body = req.body as any;
    const text = body?.text !== undefined ? String(body.text) : '';
    const nodeId = body?.nodeId ? String(body.nodeId) : null;
    try {
      const row = storage.db.prepare('SELECT source FROM ledger WHERE task_id=? AND idx=?').get(taskId, Number(idx)) as any;
      if (!row) return { error: 'entry not found' };
      if (!text.trim()) return { error: 'text required' };
      const isOriginal = text === String(row.source ?? '');
      storage.db.prepare("UPDATE ledger SET target=?, channel=?, ok=1, retranslate=0, retranslated=0 WHERE task_id=? AND idx=?")
        .run(isOriginal ? row.source : text, isOriginal ? 'no-translation' : (nodeId ?? 'manual'), taskId, Number(idx));
      try { storage.db.prepare('DELETE FROM queue WHERE task_id=? AND idx=?').run(taskId, Number(idx)); } catch {}
        try { storage.db.prepare('DELETE FROM entry_versions WHERE task_id=? AND idx=?').run(taskId, Number(idx)); } catch {}
      if (!isOriginal) {
        try { storage.db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)').run(taskId, Number(idx), text, nodeId ?? 'manual', 1, Date.now()); } catch {}
      }
      return { ok: true };
    } catch (e: any) { return { error: String(e?.message ?? e) }; }
  });
}
