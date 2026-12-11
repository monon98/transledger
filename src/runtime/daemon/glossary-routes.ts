/**
 * 守护进程路由（术语表域）：术语的批量删除、增删改查、翻译、重译影响标记等。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { FastifyRequest } from 'fastify';
import type { Storage } from '../../infrastructure/storage/storage.js';
import type { TranslationNode } from '../../domain/translation/node-port.js';
import { childLogger } from '../../infrastructure/logging/logger.js';
import { createHash } from 'node:crypto';
import { Scheduler } from '../../application/scheduler/scheduler.js';
import { DEFAULT_SCHEDULER_CONFIG } from '../../application/scheduler/types.js';

type SqlVal = string | number | bigint | null | Uint8Array;
type DbNodeRow = { id: unknown; enabled?: unknown; priority?: unknown; max_chars?: unknown; batch?: unknown; adult?: unknown; failure_count?: unknown; max_concurrent?: unknown };
type GlossaryUpsertBody = { kind?: unknown; target?: unknown; taskId?: unknown; task_id?: unknown; source?: unknown; retranslate?: unknown; count?: unknown };
type GlossaryListRow = { term: string; kind?: unknown; target?: unknown; task_id?: unknown; count?: number; [k: string]: unknown };
type RetranslateAffectedRow = { task_id: unknown; idx: unknown; source?: unknown; target?: unknown; channel?: unknown };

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

export function registerGlossaryRoutes({ app, storage, broadcast, runInTransaction, yieldToLoop }: GlossaryRouteDeps): void {
  // 批量删除低频候选术语：仅 kind=candidate 且 count<=maxCount，按 scope（global/任务id/all）限定。
  // 注册在 /glossary/:term 之前，避免参数路由捕获 batch-delete。
  app.post('/glossary/batch-delete', async (req) => {
    const body = req.body as { maxCount?: unknown; max_count?: unknown; scope?: unknown; taskId?: unknown; task_id?: unknown } | null;
    const maxCount = Number(body?.maxCount ?? body?.max_count);
    if (!Number.isFinite(maxCount) || maxCount < 0) return { ok: false, error: 'maxCount 无效' };
    const scope = body?.scope ?? body?.taskId ?? body?.task_id;
    const where: string[] = ["kind='candidate'", 'COALESCE(count,1)<=?', "(source IS NULL OR source<>'manual')"];
    const params: SqlVal[] = [Math.floor(maxCount)];
    if (scope === 'global' || scope === '') where.push("(task_id IS NULL OR task_id='')");
    else if (scope && scope !== 'all') { where.push('task_id=?'); params.push(String(scope)); }
    const info = storage.db.prepare(`DELETE FROM glossary WHERE ${where.join(' AND ')}`).run(...params) as { changes?: number | bigint };
    const deleted = Number(info?.changes ?? 0);
    if (deleted) log.info({ deleted, maxCount, scope: scope ?? 'all' }, 'glossary batch delete by count');
    return { ok: true, deleted, maxCount };
  });

  app.post('/glossary/:term', async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as GlossaryUpsertBody | null;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const taskIdNorm = taskId ? String(taskId) : '';
    const g = storage.db.prepare('SELECT kind, target FROM glossary WHERE term=? AND task_id=?').get(term, taskIdNorm) as unknown as { kind?: unknown; target?: unknown } | undefined;
    const kind = body?.kind ?? g?.kind ?? 'candidate';
    const target = body?.target !== undefined ? body.target : (g?.target ?? null);
    // 保留原文类型不保存译文（选择保留原文时删除对应译文）
    const finalTarget = kind === 'keep' ? null : target;
    const sourceIn = body?.source === 'manual' ? 'manual' : 'extracted';
    storage.db.prepare(`INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, source) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(term, task_id) DO UPDATE SET kind=excluded.kind, target=excluded.target, retranslate=excluded.retranslate, count=excluded.count, source=CASE WHEN excluded.source='manual' THEN 'manual' ELSE glossary.source END`).run(term, String(kind), finalTarget != null ? String(finalTarget) : null, taskIdNorm, body?.retranslate ? 1 : 0, Number(body?.count ?? 1), Date.now(), sourceIn);
    return { ok: true };
  });
  app.post('/glossary/:term/translate', async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as { taskId?: unknown; task_id?: unknown; nodeId?: unknown; node_id?: unknown } | null;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const nodeIdRaw = body?.nodeId ?? body?.node_id ?? null;
    const nodeId = nodeIdRaw != null ? String(nodeIdRaw) : null;
    const taskIdNormTr = taskId ? String(taskId) : '';
    const g = storage.db.prepare('SELECT kind, target FROM glossary WHERE term=? AND task_id=?').get(term, taskIdNormTr) as unknown as { kind?: unknown; target?: unknown } | undefined;
    const kind = g?.kind ?? 'candidate';
    const target = g?.target ?? term;
    // 找出包含该术语的词条
    const tasks: string[] = taskId ? [String(taskId)] : (storage.db.prepare('SELECT id FROM tasks').all() as unknown as { id: unknown }[]).map((x) => String(x.id));
    let count = 0;
    for (const tid of tasks) {
      const rows = storage.db.prepare('SELECT idx, source, target, ok FROM ledger WHERE task_id=?').all(tid) as unknown as { idx: unknown; source?: unknown }[];
      for (const r of rows) {
        if (r.source == null || !String(r.source).includes(term)) continue;
        // 标记需重译
        storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?').run(tid, Number(r.idx));
        // 重新入队（若未在队列）
        try { storage.db.prepare('INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority) VALUES (?,?,?,?,?,?)').run(tid, Number(r.idx), createHash('sha256').update(String(r.source)).digest('hex'), 'pending', nodeId, 1); } catch {}
        // 若已存在队列行，重置为 pending 并提升优先级、更新节点
        try { storage.db.prepare("UPDATE queue SET status='pending', preferred_node=?, priority=1 WHERE task_id=? AND idx=?").run(nodeId, tid, Number(r.idx)); } catch {}
        count++;
      }
      // 将任务状态置为 pending，便于重新运行
      try { storage.db.prepare("UPDATE tasks SET status='pending', updated_at=? WHERE id=? AND status IN ('done','running','pending_delete')").run(Date.now(), tid); } catch {}
    }
    broadcast({ type: 'glossary-translated', term, kind, target, count });
    return { ok: true, term, kind, target, affected: count };
  });

  app.post('/glossary/:term/translate-single', async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as { nodeId?: unknown; node_id?: unknown } | null;
    const nodeId = body?.nodeId ?? body?.node_id ?? null;
    const adapterMap = new Map<string, TranslationNode>([
      ['google-free', new (await import('../../infrastructure/nodes/free/google-node.js')).GoogleFreeNode()],
    ]);
    // lazy import all adapters like run loop
    try {
      const { GoogleFreeNode } = await import('../../infrastructure/nodes/free/google-node.js');
      const { GoogleInternalNode } = await import('../../infrastructure/nodes/free/google-internal-node.js');
      const { MyMemoryNode } = await import('../../infrastructure/nodes/free/mymemory-node.js');
      const { BingNode } = await import('../../infrastructure/nodes/free/bing-node.js');
      const { AlibabaNode } = await import('../../infrastructure/nodes/free/alibaba-node.js');
      const { LaraNode } = await import('../../infrastructure/nodes/free/lara-node.js');
      const { LingvanexNode } = await import('../../infrastructure/nodes/free/lingvanex-node.js');
      const { BilibiliNode } = await import('../../infrastructure/nodes/free/bilibili-node.js');
      const { LocalLlamaNode } = await import('../../infrastructure/nodes/local/llama-node.js');
      adapterMap.set('google-free', new GoogleFreeNode());
      adapterMap.set('google-internal', new GoogleInternalNode());
      adapterMap.set('mymemory', new MyMemoryNode());
      adapterMap.set('bing', new BingNode());
      adapterMap.set('alibaba', new AlibabaNode());
      adapterMap.set('lara', new LaraNode());
      adapterMap.set('lingvanex', new LingvanexNode());
      adapterMap.set('bilibili', new BilibiliNode());
      adapterMap.set('local-llama', new LocalLlamaNode());
    } catch {}
    const wanted = nodeId ? String(nodeId) : '';
    if (!wanted) {
      // 未指定节点：用全部已启用节点各译一次，收集候选供用户选择（不落库）
      let enabledIds: string[] = [];
      try {
        enabledIds = (storage.db.prepare('SELECT id FROM nodes WHERE enabled=1').all() as unknown as { id: unknown }[]).map((x) => String(x.id));
      } catch {}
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
        } catch {}
      }
      if (!candidates.length) return { ok: false, error: 'no enabled node' };
      return { ok: true, needsSelection: true, candidates };
    }
    const adapter = adapterMap.get(wanted) ?? adapterMap.get('google-free');
    if (!adapter) return { ok: false, error: 'no adapter' };
    try {
      const r = await adapter.translate({ text: term, targetLang: 'zh-CN' });
      if (!r.ok) return { ok: false, error: r.error ?? 'translate failed' };
      const translated = (r.text ?? '').trim() || term;
      // 回填译文到所有范围（全局 + 各任务）的该术语行，不修改类型
      storage.db.prepare(`UPDATE glossary SET target=?, retranslate=0 WHERE term=?`).run(translated, term);
      // 若不存在任何行，则插入全局行
      const exists = storage.db.prepare('SELECT 1 FROM glossary WHERE term=? LIMIT 1').get(term);
      if (!exists) {
        storage.db.prepare(`INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, source) VALUES (?,?,?,?,?,?,?,?)`)
          .run(term, 'fixed', translated, '', 0, 1, Date.now(), 'extracted');
      }
      return { ok: true, translated, nodeId: wanted };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }
  });

  app.post('/glossary/translate-all', async (req) => {
    const body = req.body as { nodeId?: unknown; node_id?: unknown; taskId?: unknown; task_id?: unknown } | null;
    const nodeId = body?.nodeId ?? body?.node_id ?? null;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const scopeNorm = taskId ? String(taskId) : '';
    const rows = taskId
      ? storage.db.prepare('SELECT term, kind FROM glossary WHERE task_id=?').all(scopeNorm) as unknown as { term: string; kind?: unknown }[]
      : storage.db.prepare('SELECT term, kind FROM glossary').all() as unknown as { term: string; kind?: unknown }[];
    const adapterMap = new Map<string, TranslationNode>();
    try {
      const { GoogleFreeNode } = await import('../../infrastructure/nodes/free/google-node.js');
      const { GoogleInternalNode } = await import('../../infrastructure/nodes/free/google-internal-node.js');
      const { MyMemoryNode } = await import('../../infrastructure/nodes/free/mymemory-node.js');
      const { BingNode } = await import('../../infrastructure/nodes/free/bing-node.js');
      const { AlibabaNode } = await import('../../infrastructure/nodes/free/alibaba-node.js');
      const { LaraNode } = await import('../../infrastructure/nodes/free/lara-node.js');
      const { LingvanexNode } = await import('../../infrastructure/nodes/free/lingvanex-node.js');
      const { BilibiliNode } = await import('../../infrastructure/nodes/free/bilibili-node.js');
      const { LocalLlamaNode } = await import('../../infrastructure/nodes/local/llama-node.js');
      adapterMap.set('google-free', new GoogleFreeNode());
      adapterMap.set('google-internal', new GoogleInternalNode());
      adapterMap.set('mymemory', new MyMemoryNode());
      adapterMap.set('bing', new BingNode());
      adapterMap.set('alibaba', new AlibabaNode());
      adapterMap.set('lara', new LaraNode());
      adapterMap.set('lingvanex', new LingvanexNode());
      adapterMap.set('bilibili', new BilibiliNode());
      adapterMap.set('local-llama', new LocalLlamaNode());
    } catch {}
    // 一键翻译使用默认调度策略（优先级/失败率轮换选节点，失败换下一个节点），不使用专属节点
    const sched = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    try {
      const dbNodes = storage.db.prepare('SELECT id, enabled, priority, max_chars, batch, adult, failure_count, max_concurrent FROM nodes').all() as unknown as DbNodeRow[];
      const schedNodes = dbNodes
        .filter((n) => !!n.enabled)
        .map((n) => ({ id: String(n.id), enabled: true as const, maxChars: Number(n.max_chars ?? 0) || 0, maxConcurrent: 5, batch: !!n.batch, adult: !!n.adult, failureRate: (Number(n.failure_count ?? 0) || 0) / 10, priority: Number(n.priority ?? 0) || 0 }));
      sched.setNodes(schedNodes);
    } catch {}
    let okCount = 0, failCount = 0;
    const results: { term: string; ok: boolean; translated?: string; error?: string | undefined }[] = [];
    for (const r of rows) {
      try {
        let tr: { ok: boolean; text?: string; error?: string } | null = null;
        const failedSet = new Set<string>();
        const maxAttempts = Math.max(1, adapterMap.size);
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          let pickedId = '';
          try { pickedId = sched.pickNode({ idx: 0, kind: 'plain', text: r.term }, failedSet)?.id ?? ''; } catch {}
          const ad = adapterMap.get(pickedId) ?? adapterMap.get('google-free');
          if (!ad) break;
          tr = await ad.translate({ text: r.term, targetLang: 'zh-CN' });
          if (tr && tr.ok) break;
          if (pickedId) failedSet.add(pickedId);
          if (!pickedId) break;
        }
        if (!tr) tr = { ok: false, error: 'no adapter' };
        if (tr.ok) {
          const translated = (tr.text ?? '').trim() || r.term;
          storage.db.prepare(`UPDATE glossary SET target=?, retranslate=0 WHERE term=? AND task_id=?`).run(translated, r.term, scopeNorm);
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
    return { ok: true, total: rows.length, okCount, failCount, results };
  });

  app.delete('/glossary/:term', async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string; retranslateAffected?: string }; Body: { taskId?: unknown; retranslateAffected?: unknown } | null }>) => {
    const { term } = req.params;
    const taskId = String(req.query?.taskId ?? req.body?.taskId ?? '');
    const retranslateAffected = req.query?.retranslateAffected === '1' || req.body?.retranslateAffected === true;
    try {
      if (taskId) storage.db.prepare('DELETE FROM glossary WHERE term=? AND task_id=?').run(term, taskId);
      else storage.db.prepare('DELETE FROM glossary WHERE term=? AND (task_id IS NULL OR task_id=\'\')').run(term);
      if (retranslateAffected) {
        // 异步标记受影响词条：SQL 侧 LIKE 过滤 + 分片让出事件循环，避免大 ledger 全表同步扫描阻塞删除响应（此前删除卡顿主因）
        void (async () => {
          try {
            const like = '%' + String(term).replace(/([%_\\])/g, '\\$1') + '%';
            const targets = taskId
              ? storage.db.prepare("SELECT task_id, idx FROM ledger WHERE task_id=? AND source LIKE ? ESCAPE '\\'").all(taskId, like) as unknown as { task_id: unknown; idx: unknown }[]
              : storage.db.prepare("SELECT task_id, idx FROM ledger WHERE source LIKE ? ESCAPE '\\'").all(like) as unknown as { task_id: unknown; idx: unknown }[];
            let marked = 0;
            const upd = storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?');
            for (let i = 0; i < targets.length; i += 500) {
              const batch = targets.slice(i, i + 500);
              runInTransaction(() => { for (const r of batch) { upd.run(String(r.task_id), Number(r.idx)); marked++; } });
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
  app.post('/glossary/:term/retranslate-affected', async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string }; Body: { taskId?: unknown } | null }>) => {
    const { term } = req.params;
    const taskId = String(req.query?.taskId ?? req.body?.taskId ?? '');
    try {
      const rows = taskId
        ? storage.db.prepare('SELECT task_id, idx, source, target, channel FROM ledger WHERE task_id=?').all(taskId) as unknown as RetranslateAffectedRow[]
        : storage.db.prepare('SELECT task_id, idx, source, target, channel FROM ledger').all() as unknown as RetranslateAffectedRow[];
      let n = 0;
      for (const r of rows) {
        if (r.channel === 'no-translation') continue;
        if (r.target && String(r.target).includes(term)) continue;
        if (r.source && String(r.source).includes(term)) {
          storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?').run(String(r.task_id), Number(r.idx));
          n++;
        }
      }
      return { ok: true, affected: n };
    } catch (e) { return { ok: false, error: errMsg(e) }; }
  });

  app.get('/glossary', async (req: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
    try {
      const q = (req?.query ?? {}) as Record<string, unknown>;
      const scope = q.scope === undefined ? 'all' : String(q.scope);
      const kind = q.kind === undefined ? 'all' : String(q.kind);
      const pageSize = Math.min(200, Math.max(1, Number.parseInt(String(q.pageSize ?? '10'), 10) || 10));
      const page = Math.max(1, Number.parseInt(String(q.page), 10) || 1);
      const where: string[] = [];
      const params: SqlVal[] = [];
      if (scope === 'global') where.push("(task_id IS NULL OR task_id='')");
      else if (scope !== 'all' && scope !== '') { where.push('task_id=?'); params.push(scope); }
      if (kind !== 'all' && kind !== '') { where.push('kind=?'); params.push(kind); }
      const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      // 全部范围按术语去重：同一术语在多个任务各有一行时只展示一行（全局行优先，其次频次最高任务行，count 求和）；
      // 同时过滤已删除任务残留的孤儿术语行（task_id 指向不存在任务）
      if (scope === 'all' || scope === '') {
        const orphanCond = "(task_id IS NULL OR task_id='' OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = glossary.task_id))";
        const effWhere = whereSql ? `${whereSql} AND ${orphanCond}` : ` WHERE ${orphanCond}`;
        const allRows = storage.db.prepare(`SELECT * FROM glossary${effWhere}`).all(...params) as unknown as GlossaryListRow[];
        const byTerm = new Map<string, GlossaryListRow>();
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
      const total = (rowCount((storage.db.prepare(`SELECT COUNT(*) c FROM glossary${whereSql}`).get(...params) as unknown as { c?: unknown } | undefined)?.c));
      const rows = storage.db.prepare(`SELECT * FROM glossary${whereSql} ORDER BY COALESCE(count,1) DESC, term ASC, task_id ASC LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
      return { rows, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
    } catch { return { rows: [], total: 0, page: 1, pageSize: 10, totalPages: 1 }; }
  });
}
